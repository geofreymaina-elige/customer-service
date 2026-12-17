import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { DatabaseService } from '../../../core/database/database.service';
import { SasaPayLogger } from '../../../core/logging/sasapay-logger.service';
import { EventType } from '../../../core/events/event-type.enum';
import {
  IDENTITY_DOCUMENT_TYPE_BY_SASAPAY_TYPE,
  KYC_IMAGE_TYPES as DOCUMENT_TYPES,
  REQUIRED_DOCUMENTS_BY_TYPE,
  SASAPAY_DOCUMENT_TYPES as SASAPAY_ACCEPTED_DOCUMENT_TYPES,
} from './kyc-readiness.service';
import type {
  KycImageType as KycDocumentType,
  SasaPayDocumentType,
} from './kyc-readiness.service';
export type UploadedKycFile = {
  fieldname: string;
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
};

type StoredKycImage = {
  type: string;
  filename: string;
  url: string;
  mime_type: string;
  file_size: number;
  uploaded_at: string;
};

@Injectable()
export class SasaPayKycService {
  private readonly imageRoot = path.resolve(process.cwd(), 'uploads', 'images');
  private readonly maxUploadBytes = 20 * 1024 * 1024;

  private describeSubmissionState(
    customerId: number,
    status: string | null | undefined,
    applicationStatus?: string | null,
  ): string {
    if (applicationStatus === 'approved') {
      return 'Your KYC application is already approved. New document images cannot be submitted.';
    }
    if (status === 'psp_approved') {
      return 'Your KYC has already been approved. New document images cannot be submitted.';
    }
    if (status === 'approved_for_psp') {
      return 'Your KYC is approved and processing. Document changes are not allowed.';
    }
    if (status === 'processing_psp_upload') {
      return 'Your KYC documents are currently being processed. Document changes are not allowed.';
    }
    if (status === 'awaiting_psp_result') {
      return 'Your KYC is awaiting verification. Document changes are not allowed.';
    }
    if (status === 'submitted_for_review') {
      return 'Your KYC is already submitted for review. Document changes are not allowed.';
    }
    return 'Your KYC is currently being processed and cannot be updated.';
  }

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly sasaPayLogger: SasaPayLogger,
  ) {
    this.imageRoot = path.resolve(process.cwd(), 'uploads', 'images');
    this.maxUploadBytes = 20 * 1024 * 1024;
  }

  /**
   * Get all available document policies (for mobile app to show all types)
   */
  async getAllDocumentRequirements() {
    const policies = await this.db.query(
      `SELECT document_type, version, required_documents, accepted_mime_types, max_file_size_bytes
       FROM document_policies
       WHERE is_active = TRUE
       ORDER BY document_type`,
    );

    return policies.rows.map(policy => ({
      documentType: policy.document_type,
      policyVersion: policy.version,
      requiredDocuments: this.requiredDocumentsFor(policy.document_type, policy.required_documents),
      acceptedMimeTypes: policy.accepted_mime_types,
      maxFileSizeBytes: policy.max_file_size_bytes,
    }));
  }

  /**
   * Get policy requirements for specific customer's document type
   */
  async getActiveRequirements(customerId: number) {
    const source = await this.getCustomerApplicationAndDocument(customerId);
    if (!source) {
      throw new NotFoundException('Customer application was not found.');
    }

    const policy = await this.db.queryOne(
      `SELECT document_type, version, required_documents, accepted_mime_types, max_file_size_bytes
       FROM document_policies
       WHERE LOWER(document_type) = LOWER($1) AND is_active = TRUE`,
      [source.identity_document_type],
    );
    
    if (!policy) {
      throw new ConflictException('Document requirements have not been configured for this document type.');
    }

    return {
      documentType: policy.document_type,
      policyVersion: policy.version,
      requiredDocuments: this.requiredDocumentsFor(policy.document_type, policy.required_documents),
      acceptedMimeTypes: policy.accepted_mime_types,
      maxFileSizeBytes: policy.max_file_size_bytes,
    };
  }

  /**
   * Get prioritized KYC status (sasapay > wallet > primary) with full image URLs
   */
  async getAllKycStatus(customerId: number) {
    // Get the customer application with prioritized KYC data (sasapay > wallet > primary)
    const application = await this.db.queryOne(
      `SELECT ca.id, ca.customer_id, ca.astpp_id, ca.kyc_status,
              -- Determine which KYC source is being used (priority: sasapay > wallet > primary)
              CASE 
                WHEN sasapay.id IS NOT NULL THEN 'sasapay_kyc'
                WHEN wallet.id IS NOT NULL THEN 'wallet_kyc'
                WHEN primary_kyc.id IS NOT NULL THEN 'primary_kyc'
                ELSE NULL
              END AS kyc_source,
              -- Get data from highest priority source available
              COALESCE(sasapay.identity_document_type, wallet.identity_document_type, primary_kyc.identity_document_type) AS identity_document_type,
              COALESCE(sasapay.name, wallet.name, primary_kyc.name) AS name,
              COALESCE(sasapay.identity_document_number, wallet.identity_document_number, primary_kyc.identity_document_number) AS identity_document_number,
              COALESCE(sasapay.created_at, wallet.created_at, primary_kyc.created_at) AS submitted_at,
              -- SasaPay-specific columns
              sasapay.id AS sasapay_detail_id,
              sasapay.sasapay_submission_status,
              sasapay.sasapay_request_id,
              sasapay.sasapay_submitted_at,
              sasapay.sasapay_result_at,
              sasapay.sasapay_psp_status,
              sasapay.sasapay_psp_reason,
              sasapay.review_status,
              sasapay.required_documents AS sasapay_required_documents,
              sasapay.images AS sasapay_images,
              -- Other KYC sources
              wallet.doc_front_url AS wallet_doc_front,
              wallet.doc_back_url AS wallet_doc_back,
              wallet.passport_photo_url AS wallet_selfie,
              primary_kyc.doc_front_url AS primary_doc_front,
              primary_kyc.doc_back_url AS primary_doc_back,
              primary_kyc.passport_photo_url AS primary_selfie
       FROM customer_applications ca
       LEFT JOIN customer_applicant_details sasapay
         ON sasapay.customer_application_id = ca.id AND sasapay.application_type = 'sasapay_kyc'
       LEFT JOIN customer_applicant_details wallet
         ON wallet.customer_application_id = ca.id AND wallet.application_type = 'wallet_kyc'
       LEFT JOIN customer_applicant_details primary_kyc
         ON primary_kyc.customer_application_id = ca.id AND primary_kyc.application_type = 'primary_kyc'
       WHERE ca.customer_id = $1
       LIMIT 1`,
      [customerId],
    );
    
    if (!application) {
      return null;
    }

    // Build image URLs based on KYC source
    const astppBaseUrl = this.config.getOrThrow<string>('astpp.baseUrl');
    const publicUrl = this.config.getOrThrow<string>('publicUrl');
    
    let documents = [];
    
    if (application.kyc_source === 'sasapay_kyc' && application.sasapay_images) {
      // SasaPay KYC: images stored in JSONB field
      const images = Array.isArray(application.sasapay_images) ? application.sasapay_images : [];
      const docFront = images.find(img => img.type === 'document_front');
      const docBack = images.find(img => img.type === 'document_back');
      const selfie = images.find(img => img.type === 'selfie');
      
      if (docFront) {
        documents.push({
          type: 'document_front',
          url: `${publicUrl}/uploads/images/${application.id}/${docFront.filename}`,
        });
      }
      if (docBack) {
        documents.push({
          type: 'document_back',
          url: `${publicUrl}/uploads/images/${application.id}/${docBack.filename}`,
        });
      }
      if (selfie) {
        documents.push({
          type: 'selfie',
          url: `${publicUrl}/uploads/images/${application.id}/${selfie.filename}`,
        });
      }
    } else if (application.kyc_source === 'wallet_kyc') {
      // Wallet KYC: images from ASTPP
      if (application.wallet_doc_front) {
        documents.push({
          type: 'document_front',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.wallet_doc_front}`,
        });
      }
      if (application.wallet_doc_back) {
        documents.push({
          type: 'document_back',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.wallet_doc_back}`,
        });
      }
      if (application.wallet_selfie) {
        documents.push({
          type: 'selfie',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.wallet_selfie}`,
        });
      }
    } else if (application.kyc_source === 'primary_kyc') {
      // Primary KYC: images from ASTPP
      if (application.primary_doc_front) {
        documents.push({
          type: 'document_front',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.primary_doc_front}`,
        });
      }
      if (application.primary_doc_back) {
        documents.push({
          type: 'document_back',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.primary_doc_back}`,
        });
      }
      if (application.primary_selfie) {
        documents.push({
          type: 'selfie',
          url: `${astppBaseUrl}/application_images/${application.astpp_id}/${application.primary_selfie}`,
        });
      }
    }

    return {
      kycSource: application.kyc_source,
      customer: {
        id: application.customer_id,
        astppId: application.astpp_id,
      },
      application: {
        id: application.id,
        kycStatus: application.kyc_status,
      },
      status: application.sasapay_submission_status || null,
      documentType: application.identity_document_type,
      documents,
      submittedAt: application.sasapay_submitted_at || application.submitted_at || null,
      reviewedAt: application.sasapay_result_at || null,
    };
  }

  /**
   * Get current submission status for customer
   */
  async getCurrentStatus(customerId: number) {
    const application = await this.db.queryOne(
      `SELECT ca.id, ca.customer_id,
              sasapay.id AS detail_id,
              sasapay.sasapay_submission_status AS status,
              sasapay.required_documents,
              CASE
                WHEN sasapay.sasapay_submission_status IN ('psp_upload_failed', 'psp_rejected')
                  THEN sasapay.sasapay_psp_reason
                ELSE NULL
              END AS psp_reason,
              sasapay.sasapay_submitted_at AS customer_submitted_at,
              sasapay.reviewed_at AS internal_reviewed_at,
              (
                SELECT MIN(log.event_timestamp)
                FROM sasapay_kyc_submission_log log
                WHERE log.customer_applicant_detail_id = sasapay.id
                  AND log.event_type = 'psp_upload_succeeded'
              ) AS psp_submitted_at,
              sasapay.sasapay_result_at AS psp_result_at,
              sasapay.policy_version,
              sasapay.images,
              sasapay.created_at,
              sasapay.updated_at
       FROM customer_applications ca
       LEFT JOIN customer_applicant_details sasapay
         ON sasapay.customer_application_id = ca.id AND sasapay.application_type = 'sasapay_kyc'
       WHERE ca.customer_id = $1
       LIMIT 1`,
      [customerId],
    );
    
    if (!application || !application.detail_id) {
      return null;
    }

    // Count uploaded documents from images JSONB array
    const images = Array.isArray(application.images) ? application.images : [];
    const uploadedTypes = new Set(images.map(img => img.type));
    const requiredDocuments = this.withRequiredSelfie(application.required_documents)
      .filter((documentType) => !uploadedTypes.has(documentType));

    return {
      submissionId: application.detail_id,
      status: application.status,
      policyVersion: application.policy_version,
      requiredDocuments,
      reason: application.psp_reason || null,
      customerSubmittedAt: application.customer_submitted_at,
      internalReviewedAt: application.internal_reviewed_at,
      pspSubmittedAt: application.psp_submitted_at,
      pspResultAt: application.psp_result_at,
      createdAt: application.created_at,
      updatedAt: application.updated_at,
    };
  }

  /**
   * Create or configure a SasaPay applicant-details record for document review.
   */
  async ensureSystemCase(
    customerId: number,
    reason: string,
    requireAllPolicyDocuments = false,
    customerUploadFlow = false,
    documentType?: SasaPayDocumentType,
  ) {
    if (!this.config.get<boolean>('sasapay.kycEnabled')) return null;

    const application = await this.getCustomerApplicationAndDocument(customerId);
    if (!application) return null;

    const submissionIdentityDocumentType = documentType
      ? IDENTITY_DOCUMENT_TYPE_BY_SASAPAY_TYPE[documentType]
      : application.identity_document_type;
    const policyDocumentType = documentType || application.identity_document_type;
    const policy = await this.db.queryOne(
      `SELECT id, version, required_documents
       FROM document_policies
       WHERE LOWER(document_type) = LOWER($1) AND is_active = TRUE`,
      [policyDocumentType],
    );
    if (!policy) return null;

    const policyDocuments = documentType
      ? [...REQUIRED_DOCUMENTS_BY_TYPE[documentType]]
      : this.requiredDocumentsFor(policyDocumentType, policy.required_documents);

    if (customerUploadFlow) {
      return this.db.transaction(async (client) => {
        const lockedApplication = await client.query(
          `SELECT id, kyc_status, sasapay_account_status
           FROM customer_applications
           WHERE id = $1
           FOR UPDATE`,
          [application.id],
        );
        const lockedApp = lockedApplication.rows[0];
        if (!lockedApp) {
          throw new ConflictException({
            code: 'KYC_APPLICATION_NOT_FOUND',
            message: `The KYC application for customer ${customerId} was not found.`,
          });
        }
        if (
          lockedApp.kyc_status === 'approved'
          && lockedApp.sasapay_account_status !== 'AWAITING_KYC_UPLOAD'
        ) {
          throw new ConflictException({
            code: 'KYC_ALREADY_APPROVED',
            message: this.describeSubmissionState(customerId, null, 'approved'),
            errors: ['No new KYC document images can be submitted after approval.'],
          });
        }
        if (lockedApp.kyc_status === 'processing') {
          throw new ConflictException({
            code: 'KYC_APPLICATION_PROCESSING',
            message: 'Your KYC application is already being processed. New document images cannot be submitted.',
            errors: ['Wait for the current KYC review to finish before submitting more images.'],
          });
        }

        const detailResult = await client.query(
          `SELECT id, sasapay_submission_status, identity_document_type, images
           FROM customer_applicant_details
           WHERE customer_application_id = $1
             AND application_type = 'sasapay_kyc'
           FOR UPDATE`,
          [application.id],
        );
        const existingSubmission = detailResult.rows[0];

        if (existingSubmission) {
          const status = existingSubmission.sasapay_submission_status;
          if (status !== 'awaiting_documents'
            && status !== 'psp_rejected'
            && status !== 'rejected'
            && status !== 'awaiting_requirements'
            && status !== 'psp_upload_failed') {
            throw new ConflictException({
              code: 'KYC_SUBMISSION_STATE_LOCKED',
              message: this.describeSubmissionState(customerId, status, lockedApp.kyc_status),
              errors: [`Current KYC submission status: ${status}`],
            });
          }

          const existingImages = Array.isArray(existingSubmission.images)
            ? existingSubmission.images
            : [];
          if (
            status === 'awaiting_documents'
            && existingImages.length > 0
            && existingSubmission.identity_document_type?.toUpperCase() !== submissionIdentityDocumentType
          ) {
            throw new ConflictException({
              code: 'KYC_DOCUMENT_TYPE_ALREADY_PARTIAL',
              message: 'Images have already been submitted. The document type cannot be changed.',
              errors: [],
            });
          }

          const typeChanged = existingSubmission.identity_document_type?.toUpperCase()
            !== submissionIdentityDocumentType;
          if (customerUploadFlow && status === 'awaiting_documents' && !typeChanged) {
            return existingSubmission.id;
          }

          const resetForReplacement = status !== 'awaiting_documents' || typeChanged;
          const updatedSubmission = await client.query(
            `UPDATE customer_applicant_details
             SET identity_document_type = $1,
                 policy_id = $2,
                 policy_version = $3,
                 required_documents = $4,
                 sasapay_submission_status = 'awaiting_documents',
                 images = CASE WHEN $6 THEN '[]'::jsonb ELSE images END,
                 review_status = CASE WHEN $6 THEN NULL ELSE review_status END,
                 review_decision = CASE WHEN $6 THEN NULL ELSE review_decision END,
                 reviewed_by = CASE WHEN $6 THEN NULL ELSE reviewed_by END,
                 reviewed_at = CASE WHEN $6 THEN NULL ELSE reviewed_at END,
                 review_reason = CASE WHEN $6 THEN NULL ELSE review_reason END,
                 updated_at = NOW()
             WHERE id = $5
               AND application_type = 'sasapay_kyc'
             RETURNING id`,
            [
              submissionIdentityDocumentType,
              policy.id,
              policy.version,
              policyDocuments,
              existingSubmission.id,
              resetForReplacement,
            ],
          );
          if (!updatedSubmission.rows[0]) return null;

          void this.logSubmissionEvent(
            'documents_updated',
            application.id,
            updatedSubmission.rows[0].id,
            `customer_${customerId}`,
            {
              submissionStatus: 'awaiting_documents',
              metadata: {
                reason,
                previousStatus: status,
                documentType: submissionIdentityDocumentType,
                requiredDocuments: policyDocuments,
                reusedExistingSubmission: true,
                customerSelectedDocumentType: documentType,
                documentNumberPreserved: true,
              },
            },
          );
          return updatedSubmission.rows[0].id;
        }

        const createdSubmission = await client.query(
          `INSERT INTO customer_applicant_details (
             customer_application_id, customer_id, astpp_id, application_type,
             name, identity_document_type, identity_document_number, issuing_country,
             date_of_birth, gender, nationality, physical_address,
             policy_id, policy_version, sasapay_submission_status, required_documents,
             created_at, updated_at
           )
           VALUES ($1, $2, $3, 'sasapay_kyc', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'awaiting_documents', $14, NOW(), NOW())
           RETURNING id`,
          [
            application.id,
            application.customer_id,
            application.astpp_id,
            application.name,
            submissionIdentityDocumentType,
            application.identity_document_number,
            application.issuing_country,
            application.date_of_birth,
            application.gender,
            application.nationality,
            application.physical_address,
            policy.id,
            policy.version,
            policyDocuments,
          ],
        );
        const createdId = createdSubmission.rows[0]?.id;
        if (createdId) {
          void this.logSubmissionEvent(
            'submission_created',
            application.id,
            createdId,
            `customer_${customerId}`,
            {
              submissionStatus: 'awaiting_documents',
              metadata: {
                reason,
                documentType: submissionIdentityDocumentType,
                requiredDocuments: policyDocuments,
                documentNumberPreserved: true,
              },
            },
          );
        }
        return createdId || null;
      });
    }

    // Check if there's already a completed submission
    const completedSubmission = await this.db.queryOne(
      `SELECT id
       FROM customer_applicant_details
       WHERE customer_application_id = $1
         AND application_type = 'sasapay_kyc'
         AND sasapay_submission_status = 'psp_approved'
         AND policy_id = $2
       LIMIT 1`,
      [application.id, policy.id],
    );
    if (completedSubmission && !requireAllPolicyDocuments) return null;

    const existingDocuments = new Set<KycDocumentType>();
    const images = Array.isArray(application.images) ? application.images : [];
    if (application.doc_front_url || images.some((image) => ['identity_document', 'document_front'].includes(image.image_type))) {
      existingDocuments.add('document_front');
    }
    if (application.doc_back_url || images.some((image) => ['identity_document_back', 'document_back'].includes(image.image_type))) {
      existingDocuments.add('document_back');
    }
    if (application.passport_photo_url || images.some((image) => ['passport_photo', 'selfie'].includes(image.image_type))) {
      existingDocuments.add('selfie');
    }
    const requiredDocuments = requireAllPolicyDocuments
      ? policyDocuments
      : policyDocuments.filter((documentType) => !existingDocuments.has(documentType));
    if (!requiredDocuments.length) return null;

    // Check for open submission
    const openSubmission = await this.db.queryOne(
      `SELECT id, sasapay_submission_status
       FROM customer_applicant_details
       WHERE customer_application_id = $1
         AND application_type = 'sasapay_kyc'
         AND sasapay_submission_status IN ('awaiting_documents', 'submitted_for_review', 'approved_for_psp', 'awaiting_psp_result')
       ORDER BY created_at DESC
       LIMIT 1`,
      [application.id],
    );
    if (openSubmission) {
      if (customerUploadFlow) {
        return openSubmission.sasapay_submission_status === 'awaiting_documents'
          ? openSubmission.id
          : null;
      }
      if (requireAllPolicyDocuments) {
        await this.db.query(
          `UPDATE customer_applicant_details
           SET sasapay_submission_status = 'awaiting_documents',
               required_documents = $1,
               images = '[]'::jsonb,
               updated_at = NOW()
           WHERE id = $2 AND application_type = 'sasapay_kyc'`,
          [policyDocuments, openSubmission.id],
        );
      }
      return openSubmission.id;
    }

    const conflictAction = customerUploadFlow
      ? 'DO NOTHING'
      : `DO UPDATE SET
           identity_document_type = EXCLUDED.identity_document_type,
           identity_document_number = EXCLUDED.identity_document_number,
           policy_id = EXCLUDED.policy_id,
           policy_version = EXCLUDED.policy_version,
           sasapay_submission_status = 'awaiting_documents',
           required_documents = EXCLUDED.required_documents,
           images = '[]'::jsonb,
           updated_at = NOW()`;

    // Create or update sasapay_kyc applicant details
    const detail = await this.db.queryOne(
      `INSERT INTO customer_applicant_details (
         customer_application_id, customer_id, astpp_id, application_type,
         name, identity_document_type, identity_document_number, issuing_country,
         date_of_birth, gender, nationality, physical_address,
         policy_id, policy_version, sasapay_submission_status, required_documents,
         created_at, updated_at
       )
       VALUES ($1, $2, $3, 'sasapay_kyc', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'awaiting_documents', $14, NOW(), NOW())
       ON CONFLICT (customer_application_id, application_type) ${conflictAction}
       RETURNING id`,
      [
        application.id,
        application.customer_id,
        application.astpp_id,
        application.name,
        submissionIdentityDocumentType,
        application.identity_document_number,
        application.issuing_country,
        application.date_of_birth,
        application.gender,
        application.nationality,
        application.physical_address,
        policy.id,
        policy.version,
        requiredDocuments,
      ],
    );
    if (!detail && customerUploadFlow) {
      const concurrentSubmission = await this.db.queryOne(
        `SELECT id, sasapay_submission_status
         FROM customer_applicant_details
         WHERE customer_application_id = $1
           AND application_type = 'sasapay_kyc'
         LIMIT 1`,
        [application.id],
      );
      return concurrentSubmission?.sasapay_submission_status === 'awaiting_documents'
        ? concurrentSubmission.id
        : null;
    }

    // Log submission creation
    await this.logSubmissionEvent(
      'submission_created',
      application.id,
      detail.id,
      'system',
      {
        submissionStatus: 'awaiting_documents',
        metadata: {
          reason,
          replacementDocumentsRequested: requireAllPolicyDocuments && !customerUploadFlow,
        },
      },
    );

    return detail.id;
  }

  async requestReplacementDocuments(customerId: number, reviewerId: string, reason: string) {
    const application = await this.db.queryOne(
      `SELECT sasapay_account_number
       FROM customer_applications
       WHERE customer_id = $1`,
      [customerId],
    );
    if (!application?.sasapay_account_number) {
      throw new BadRequestException('A confirmed SasaPay account is required before requesting replacement documents.');
    }

    const submissionId = await this.ensureSystemCase(
      customerId,
      reason,
      true,
    );
    if (!submissionId) {
      throw new ConflictException('Active SasaPay document requirements are not configured for this customer.');
    }

    await this.db.query(
      `UPDATE customer_applicant_details
       SET review_status = 'rejected',
           review_decision = 'rejected',
           reviewed_by = $1,
           reviewed_at = NOW(),
           review_reason = $2,
           updated_at = NOW()
       WHERE id = $3 AND application_type = 'sasapay_kyc'`,
      [reviewerId, reason, submissionId],
    );

    const status = await this.getCurrentStatus(customerId);
    if (!status || status.status !== 'awaiting_documents' || !status.requiredDocuments.length) {
      throw new ConflictException('The replacement-document request could not be activated.');
    }

    return status;
  }

  /**
   * Record SasaPay callback event
   */
  async recordCallbackEvent(
    customerId: number,
    callbackStatus: string,
    reason: string | undefined,
    callbackPayload: Record<string, unknown>,
    signedPaymentReference?: string,
  ) {
    const application = await this.db.queryOne(
      `SELECT id FROM customer_applications WHERE customer_id = $1`,
      [customerId],
    );
    if (!application) return { processed: false, submissionId: null };

    // Log the callback using dedicated SasaPay logger
    this.sasaPayLogger.logCallback(callbackPayload, customerId, application.id, {
      callbackStatus,
      reason,
      signedPaymentReference,
    });

    const relevantFields = [
      'sasapay_transaction_code', 'transactionCode', 'merchantCode', 'merchant_code',
      'accountNumber', 'account_number', 'accountStatus', 'account_status',
      'payment_reference', 'paymentReference', 'amount', 'description',
    ];
    const payload = Object.fromEntries(
      relevantFields
        .filter((key) => callbackPayload[key] !== undefined && callbackPayload[key] !== null)
        .map((key) => [key, callbackPayload[key]]),
    );

    // Correlate with existing submission if request ID provided
    const correlatedSubmission = signedPaymentReference
      ? await this.db.queryOne(
        `SELECT cad.id
         FROM customer_applicant_details cad
         JOIN customer_applications ca ON ca.id = cad.customer_application_id
         WHERE ca.id = $1 
           AND cad.application_type = 'sasapay_kyc'
           AND cad.sasapay_request_id = $2
         LIMIT 1`,
        [application.id, signedPaymentReference],
      )
      : null;

    let submissionId = correlatedSubmission?.id || null;

    // Update submission status if correlated
    if (correlatedSubmission) {
      await this.db.query(
        `UPDATE customer_applicant_details
         SET sasapay_submission_status = $1,
             sasapay_psp_status = $2,
             sasapay_psp_reason = $3,
             sasapay_result_at = NOW(),
             sasapay_callback_payload = $4::jsonb,
             review_status = CASE WHEN $1 = 'psp_rejected' THEN 'pending' ELSE review_status END,
             review_decision = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE review_decision END,
             reviewed_by = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE reviewed_by END,
             reviewed_at = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE reviewed_at END,
             review_reason = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE review_reason END,
             updated_at = NOW()
         WHERE id = $5 AND application_type = 'sasapay_kyc'`,
        [
          callbackStatus === 'APPROVED' ? 'psp_approved' : 'psp_rejected',
          callbackStatus,
          reason || null,
          JSON.stringify(payload),
          correlatedSubmission.id,
        ],
      );

      // Log the callback event
      await this.logSubmissionEvent(
        callbackStatus === 'APPROVED' ? 'psp_approved' : 'psp_rejected',
        application.id,
        correlatedSubmission.id,
        'sasapay_callback',
        {
          submissionStatus: callbackStatus === 'APPROVED' ? 'psp_approved' : 'psp_rejected',
          sasapayRequestId: signedPaymentReference,
          sasapayCallbackPayload: payload,
          sasapayPspStatus: callbackStatus,
          sasapayPspReason: reason || null,
        },
      );
    }

    return { processed: true, submissionId };
  }

  async recordKycJobSubmission(
    customerId: number,
    jobUuid: string,
    submissionId?: string,
    jobContext: Record<string, unknown> = {},
  ): Promise<void> {
    await this.recordKycJobEvent(
      customerId,
      'queued_for_psp',
      jobUuid,
      submissionId,
      { metadata: jobContext },
    );
  }

  async recordKycJobEvent(
    customerId: number,
    eventType: string,
    jobUuid: string | undefined,
    submissionId: string | undefined,
    data: {
      submissionStatus?: string;
      sasapayRequestId?: string;
      uploadedDocuments?: unknown[];
      metadata?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    const applicationLookupSql = `SELECT ca.id,
              ca.sasapay_request_id,
              ca.sasapay_account_number,
              ca.sasapay_account_status,
              sasapay.id AS applicant_detail_id
       FROM customer_applications ca
       LEFT JOIN customer_applicant_details sasapay
         ON sasapay.customer_application_id = ca.id
        AND sasapay.application_type = 'sasapay_kyc'
        AND ($2::text IS NULL OR sasapay.id::text = $2)
       WHERE ca.customer_id = $1
       LIMIT 1`;
    const application = await this.db.queryOne<{
      id: number;
      applicant_detail_id: number | null;
      sasapay_request_id: string | null;
      sasapay_account_number: string | null;
      sasapay_account_status: string | null;
    }>(applicationLookupSql, [customerId, submissionId || null]).catch((error: unknown) => {
      this.sasaPayLogger.logError('KYC_JOB_EVENT_APPLICATION_LOOKUP', error, {
        jobUuid,
        submissionId: submissionId || null,
        sql: applicationLookupSql,
      });
      throw error;
    });
    if (!application) {
      throw new Error(`Customer application was not found for SasaPay KYC job customer ${customerId}.`);
    }

    await this.logSubmissionEvent(
      eventType,
      application.id,
      application.applicant_detail_id,
      'job_worker',
      {
        submissionStatus: data.submissionStatus,
        sasapayRequestId: data.sasapayRequestId || application.sasapay_request_id || undefined,
        uploadedDocuments: data.uploadedDocuments,
        metadata: {
          ...data.metadata,
          jobType: typeof data.metadata?.jobType === 'string'
            ? data.metadata.jobType
            : 'sasapay_waas_kyc_upload',
          jobUuid: jobUuid || null,
          submissionId: submissionId || null,
          accountNumber: application.sasapay_account_number,
          accountStatus: application.sasapay_account_status,
        },
      },
      true,
    );
  }

  /**
   * Queue approved submissions for PSP upload
   */
  async enqueueApprovedSubmission(): Promise<void> {
    if (!this.config.get<boolean>('sasapay.kycEnabled')) return;

    await this.db.transaction(async (client) => {
      const result = await client.query(
        `SELECT cad.id, cad.customer_application_id, ca.customer_id, ca.astpp_id, cad.images
         FROM customer_applicant_details cad
         JOIN customer_applications ca ON ca.id = cad.customer_application_id
         WHERE cad.application_type = 'sasapay_kyc'
           AND cad.sasapay_submission_status = 'approved_for_psp'
           AND cad.required_documents IS NOT NULL
           AND CARDINALITY(cad.required_documents) > 0
           AND ca.sasapay_account_number IS NOT NULL
           AND EXISTS (
             SELECT 1
             FROM customer_wallets cw
             WHERE cw.customer_id = ca.customer_id
               AND cw.account_number = ca.sasapay_account_number
           )
         ORDER BY cad.updated_at ASC
         FOR UPDATE OF cad SKIP LOCKED
         LIMIT 1`,
      );
      const submission = result.rows[0];
      if (!submission) return;

      // Verify all required documents are uploaded
      const images = Array.isArray(submission.images) ? submission.images : [];
      const uploadedTypes = new Set(images.map(img => img.type));
      const requiredDocs = submission.required_documents || [];
      const allUploaded = requiredDocs.every(docType => uploadedTypes.has(docType));
      
      if (!allUploaded) return;

      await client.query(
        `UPDATE customer_applicant_details
         SET sasapay_submission_status = 'processing_psp_upload', updated_at = NOW()
         WHERE id = $1 AND sasapay_submission_status = 'approved_for_psp'`,
        [submission.id],
      );
      
      await client.query(
        `INSERT INTO jobs (job_type, payload, status, attempts, available_at, created_at, updated_at)
         VALUES ('sasapay_kyc_submission_upload', $1::jsonb, 'PENDING', 0, NOW(), NOW(), NOW())`,
        [JSON.stringify({
          customerId: submission.customer_id,
          astppId: submission.astpp_id,
          applicationId: submission.customer_application_id,
          submissionId: submission.id,
        })],
      );
    });
  }

  /**
   * Mark PSP upload as failed
   */
  async markPspUploadFailed(submissionId: string, reason: string): Promise<void> {
    await this.db.transaction(async (client) => {
      await client.query(
        `UPDATE customer_applicant_details
         SET sasapay_submission_status = 'psp_upload_failed', 
             sasapay_psp_reason = $2, 
             updated_at = NOW()
         WHERE id = $1 
           AND application_type = 'sasapay_kyc'
           AND sasapay_submission_status = 'processing_psp_upload'`,
        [submissionId, reason.slice(0, 2000)],
      );
      
      await client.query(
        `INSERT INTO events (event_type, aggregate_type, aggregate_id, payload, created_at)
         VALUES ($1, 'SasaPayKycSubmission', $2, $3::jsonb, NOW())`,
        [EventType.SasaPayKycPspUploadFailed, submissionId, JSON.stringify({ submissionId })],
      );
    });
  }

  /**
   * Upload KYC images and store in images JSONB field
   */
  async uploadImages(customerId: number, documentType: string | undefined, files: UploadedKycFile[]) {
    try {
      return await this.uploadImagesInternal(customerId, documentType, files);
    } catch (error) {
      await this.logUploadFailure(customerId, documentType, error);
      throw error;
    }
  }

  private async uploadImagesInternal(
    customerId: number,
    documentType: string | undefined,
    files: UploadedKycFile[],
  ) {
    this.ensureEnabled();
    this.sasaPayLogger.logIncomingImageUpload(
      customerId,
      documentType,
      (files || []).map(({ fieldname, mimetype, size }) => ({ fieldname, mimetype, size })),
    );

    const selectedDocumentType = this.normalizeSasaPayDocumentType(documentType);
    if (!files.length) throw new BadRequestException('At least one required image must be provided.');

    const requiredDocumentTypes = REQUIRED_DOCUMENTS_BY_TYPE[selectedDocumentType];
    const seenDocumentTypes = new Set<KycDocumentType>();
    for (const file of files) {
      if (!DOCUMENT_TYPES.includes(file.fieldname as KycDocumentType)) {
        throw new BadRequestException(`Unsupported KYC image field: ${file.fieldname}`);
      }
      const fileDocumentType = file.fieldname as KycDocumentType;
      if (!requiredDocumentTypes.includes(fileDocumentType)) {
        throw new BadRequestException(`${fileDocumentType} is not required for ${selectedDocumentType}.`);
      }
      if (seenDocumentTypes.has(fileDocumentType)) {
        throw new BadRequestException(`Only one ${fileDocumentType} image is allowed.`);
      }
      seenDocumentTypes.add(fileDocumentType);
    }

    const uploadPolicy = await this.db.queryOne(
      `SELECT accepted_mime_types, max_file_size_bytes
       FROM document_policies
       WHERE LOWER(document_type) = LOWER($1) AND is_active = TRUE`,
      [selectedDocumentType],
    );
    if (!uploadPolicy) {
      throw new ConflictException(
        `Document requirements are not configured for ${selectedDocumentType}.`,
      );
    }
    const uploadMimeTypes = new Set<string>(uploadPolicy.accepted_mime_types);
    for (const file of files) {
      if (file.size <= 0 || file.size > Math.min(uploadPolicy.max_file_size_bytes, this.maxUploadBytes)) {
        throw new BadRequestException(`Image size exceeds the allowed limit for ${file.fieldname}.`);
      }
      if (!uploadMimeTypes.has(file.mimetype) || this.detectMimeType(file.buffer) !== file.mimetype) {
        throw new BadRequestException(`Unsupported or invalid image type for ${file.fieldname}.`);
      }
    }

    const submittedDocumentTypes = new Set(files.map((file) => file.fieldname));
    const missingDocumentTypes = requiredDocumentTypes.filter(
      (documentType) => !submittedDocumentTypes.has(documentType),
    );
    if (missingDocumentTypes.length) {
      throw new BadRequestException(`Missing required images: ${missingDocumentTypes.join(', ')}`);
    }

    const existingSubmission = await this.db.queryOne(
      `SELECT ca.kyc_status, cad.sasapay_submission_status, cad.images, cad.identity_document_type
       FROM customer_applicant_details cad
       JOIN customer_applications ca ON ca.id = cad.customer_application_id
       WHERE ca.customer_id = $1
         AND cad.application_type = 'sasapay_kyc'
       LIMIT 1`,
      [customerId],
    );
    const isSameDocumentType =
      existingSubmission?.kyc_status !== 'approved'
      && existingSubmission?.identity_document_type?.trim().toUpperCase()
        === IDENTITY_DOCUMENT_TYPE_BY_SASAPAY_TYPE[selectedDocumentType];
    const existingImageTypes = new Set(
      isSameDocumentType && Array.isArray(existingSubmission?.images)
        ? existingSubmission.images.map((image) => image.type)
        : [],
    );
    if (
      isSameDocumentType
      && existingSubmission?.sasapay_submission_status === 'submitted_for_review'
      && files.every((file) => existingImageTypes.has(file.fieldname))
    ) {
      return {
        code: 'KYC_IMAGE_ALREADY_UPLOADED',
        message: 'This image has already been uploaded.',
        errors: [],
      };
    }

    const submissionId = await this.ensureSystemCase(
      customerId,
      'Customer initiated SasaPay KYC document upload.',
      true,
      true,
      selectedDocumentType,
    );
    if (!submissionId) {
      throw new ConflictException(
        `A SasaPay KYC submission cannot be prepared for documentType ${selectedDocumentType}.`,
      );
    }

    const findSubmission = () => this.db.queryOne(
      `SELECT cad.id, cad.customer_application_id, cad.required_documents, cad.sasapay_submission_status,
              cad.images, p.id AS matched_policy_id, p.accepted_mime_types, p.max_file_size_bytes
       FROM customer_applicant_details cad
       JOIN customer_applications ca ON ca.id = cad.customer_application_id
       LEFT JOIN document_policies p ON p.id = cad.policy_id
       WHERE ca.customer_id = $1
         AND cad.application_type = 'sasapay_kyc'
         AND cad.sasapay_submission_status = 'awaiting_documents'
       ORDER BY cad.created_at DESC
       LIMIT 1`,
      [customerId],
    );
    const submission = await findSubmission();
    if (!submission) throw new NotFoundException('No active KYC submission awaiting documents was found.');
    if (!submission.matched_policy_id) {
      throw new ConflictException('Document requirements are not configured for this KYC submission.');
    }

    const acceptedMimeTypes = new Set<string>(submission.accepted_mime_types);
    const existingImages = Array.isArray(submission.images) ? submission.images : [];
    
    for (const file of files) {
      const documentType = file.fieldname as KycDocumentType;
      if (file.size <= 0 || file.size > Math.min(submission.max_file_size_bytes, this.maxUploadBytes)) {
        throw new BadRequestException(`Image size exceeds the allowed limit for ${documentType}.`);
      }
      if (!acceptedMimeTypes.has(file.mimetype) || this.detectMimeType(file.buffer) !== file.mimetype) {
        throw new BadRequestException(`Unsupported or invalid image type for ${documentType}.`);
      }
    }

    const applicationId = String(submission.customer_application_id);
    const applicationDirectory = path.resolve(this.imageRoot, applicationId);
    if (!applicationDirectory.startsWith(`${this.imageRoot}${path.sep}`)) {
      throw new BadRequestException('Invalid application image directory.');
    }
    await fs.mkdir(applicationDirectory, { recursive: true, mode: 0o700 });

    let duplicateImage = false;
    let transactionCompleted = false;
    let imagesToPersist: StoredKycImage[] = [];
    const savedFiles: Array<{ file: UploadedKycFile; filePath: string; filename: string }> = [];
    let persistedFiles: typeof savedFiles = [];
    try {
      for (const file of files) {
        const extension = this.extensionForMimeType(file.mimetype);
        const fileName = `${randomUUID()}${extension}`;
        const filePath = path.join(applicationDirectory, fileName);
        await fs.writeFile(filePath, file.buffer, { flag: 'wx', mode: 0o600 });
        savedFiles.push({
          file,
          filePath,
          filename: fileName,
        });
      }

      // Build new images array
      const newImages: StoredKycImage[] = savedFiles.map(saved => ({
        type: saved.file.fieldname,
        filename: saved.filename,
        url: `uploads/images/${applicationId}/${saved.filename}`,
        mime_type: saved.file.mimetype,
        file_size: saved.file.size,
        uploaded_at: new Date().toISOString(),
      }));

      await this.db.transaction(async (client) => {
        const locked = await client.query(
          `SELECT ca.kyc_status, cad.sasapay_submission_status, cad.images
           FROM customer_applications ca
           JOIN customer_applicant_details cad
             ON cad.customer_application_id = ca.id
            AND cad.application_type = 'sasapay_kyc'
           WHERE ca.customer_id = $1
             AND cad.id = $2
           FOR UPDATE`,
          [customerId, submission.id],
        );
        const lockedSubmission = locked.rows[0];
        if (!lockedSubmission) {
          throw new ConflictException({
            code: 'KYC_SUBMISSION_NOT_FOUND',
            message: `The KYC submission for customer ${customerId} could not be found while saving images.`,
          });
        }
        if (lockedSubmission.kyc_status === 'approved') {
          throw new ConflictException({
            code: 'KYC_ALREADY_APPROVED',
            message: this.describeSubmissionState(customerId, lockedSubmission.sasapay_submission_status, 'approved'),
            errors: ['No new KYC document images can be submitted after approval.'],
          });
        }
        if (['psp_approved', 'approved_for_psp', 'processing_psp_upload', 'awaiting_psp_result'].includes(
          lockedSubmission.sasapay_submission_status,
        )) {
          throw new ConflictException({
            code: 'KYC_SUBMISSION_STATE_LOCKED',
            message: this.describeSubmissionState(customerId, lockedSubmission.sasapay_submission_status),
            errors: [`Current KYC submission status: ${lockedSubmission.sasapay_submission_status}`],
          });
        }

        if (lockedSubmission.sasapay_submission_status === 'submitted_for_review') {
          duplicateImage = true;
          return;
        }

        imagesToPersist = newImages;
        await client.query(
          `UPDATE customer_applicant_details
           SET images = $1::jsonb,
               updated_at = NOW()
           WHERE id = $2
             AND application_type = 'sasapay_kyc'
             AND sasapay_submission_status = 'awaiting_documents'`,
          [JSON.stringify(imagesToPersist), submission.id],
        );
      });
      transactionCompleted = true;

      const persistedTypes = new Set(imagesToPersist.map((image) => image.type));
      persistedFiles = savedFiles.filter(({ file }) => persistedTypes.has(file.fieldname));
      await Promise.all(
        savedFiles
          .filter(({ file }) => !persistedTypes.has(file.fieldname))
          .map(({ filePath }) => fs.rm(filePath, { force: true })),
      );

      if (duplicateImage) {
        return {
          code: 'KYC_IMAGE_ALREADY_UPLOADED',
          message: 'This image has already been uploaded.',
          errors: [],
        };
      }

      const newFilenames = new Set(persistedFiles.map(({ filename }) => filename));
      const oldImagePaths = existingImages
        .map((image) => image.filename)
        .filter((filename): filename is string => typeof filename === 'string' && filename.length > 0)
        .map((filename) => path.resolve(applicationDirectory, filename))
        .filter((filePath) =>
          filePath.startsWith(`${applicationDirectory}${path.sep}`)
          && !newFilenames.has(path.basename(filePath)),
        );
      await Promise.all(oldImagePaths.map((filePath) => fs.rm(filePath, { force: true })));

      // Log successful image upload
      this.sasaPayLogger.logImageUpload(
        customerId,
        submission.customer_application_id,
        submission.id,
        persistedFiles.map(({ file }) => file.fieldname),
        200,
        { uploadedDocuments: persistedFiles.map(({ file }) => file.fieldname), submissionId: submission.id },
      );

      // Log to submission log table
      void this.logSubmissionEvent(
        'documents_uploaded',
        submission.customer_application_id,
        submission.id,
        `customer_${customerId}`,
        {
          submissionStatus: submission.sasapay_submission_status || 'awaiting_documents',
          uploadedDocuments: imagesToPersist,
          metadata: {
            document_types: persistedFiles.map(({ file }) => file.fieldname),
            file_count: persistedFiles.length,
          },
        },
      );
    } catch (error) {
      // Log failed image upload
      this.sasaPayLogger.logImageUpload(
        customerId,
        submission.customer_application_id,
        submission.id,
        files.map((f) => f.fieldname),
        undefined,
        undefined,
        error,
      );

      const persistedTypes = new Set(
        transactionCompleted ? imagesToPersist.map((image) => image.type) : [],
      );
      await Promise.all(
        savedFiles
          .filter(({ file }) => !persistedTypes.has(file.fieldname))
          .map(({ filePath }) => fs.rm(filePath, { force: true })),
      );
      throw error;
    }

    // Auto-submit when all required documents have been uploaded
    const status = await this.getCurrentStatus(customerId);
    if (status && status.requiredDocuments.length === 0) {
      await this.submitForReview(customerId, status.submissionId);
      return {
        uploadedDocuments: persistedFiles.map(({ file }) => file.fieldname),
        submission: await this.getCurrentStatus(customerId),
      };
    }

    return { uploadedDocuments: persistedFiles.map(({ file }) => file.fieldname), submission: status };
  }

  /**
   * Submit KYC for internal review (auto-called when all docs uploaded)
   */
  private async submitForReview(customerId: number, submissionId: string) {
    this.ensureEnabled();
    const submission = await this.db.queryOne(
      `SELECT cad.id, cad.required_documents, cad.sasapay_submission_status, cad.policy_version, cad.images
       FROM customer_applicant_details cad
       JOIN customer_applications ca ON ca.id = cad.customer_application_id
       WHERE cad.id = $1 
         AND ca.customer_id = $2
         AND cad.application_type = 'sasapay_kyc'`,
      [submissionId, customerId],
    );
    if (!submission) throw new NotFoundException('KYC submission was not found.');
    if (submission.sasapay_submission_status !== 'awaiting_documents') {
      throw new ConflictException('This KYC submission is not awaiting documents.');
    }

    const requiredDocuments = this.withRequiredSelfie(submission.required_documents);
    const images = Array.isArray(submission.images) ? submission.images : [];
    const uploadedTypes = new Set(images.map(img => img.type));
    const missing = requiredDocuments.filter((documentType) => !uploadedTypes.has(documentType));
    if (missing.length) {
      throw new BadRequestException(`Missing required images: ${missing.join(', ')}`);
    }

    await this.db.transaction(async (client) => {
      const lockedSubmissionResult = await client.query(
        `SELECT ca.kyc_status, cad.id, cad.sasapay_submission_status
         FROM customer_applications ca
         JOIN customer_applicant_details cad
           ON cad.customer_application_id = ca.id
          AND cad.application_type = 'sasapay_kyc'
         WHERE ca.customer_id = $1
           AND cad.id = $2
         FOR UPDATE`,
        [customerId, submissionId],
      );
      const lockedSubmission = lockedSubmissionResult.rows[0];
      if (!lockedSubmission) {
        throw new ConflictException({
          code: 'KYC_SUBMISSION_NOT_FOUND',
          message: `The KYC submission for customer ${customerId} could not be found.`,
        });
      }
      if (lockedSubmission.kyc_status === 'approved') {
        throw new ConflictException({
          code: 'KYC_ALREADY_APPROVED',
          message: this.describeSubmissionState(customerId, lockedSubmission.sasapay_submission_status, 'approved'),
          errors: ['No new KYC document images can be submitted after approval.'],
        });
      }
      if (lockedSubmission.sasapay_submission_status !== 'awaiting_documents') {
        throw new ConflictException({
          code: 'KYC_SUBMISSION_STATE_LOCKED',
          message: this.describeSubmissionState(customerId, lockedSubmission.sasapay_submission_status),
          errors: [`Current KYC submission status: ${lockedSubmission.sasapay_submission_status}`],
        });
      }

      await client.query(
        `UPDATE customer_applicant_details
         SET sasapay_submission_status = 'submitted_for_review', 
             sasapay_submitted_at = NOW(), 
             sasapay_psp_status = NULL,
             sasapay_psp_reason = NULL,
             sasapay_result_at = NULL,
             sasapay_callback_payload = NULL,
             review_status = 'pending',
             review_decision = NULL,
             reviewed_by = NULL,
             reviewed_at = NULL,
             review_reason = NULL,
             updated_at = NOW()
         WHERE id = $1 
           AND application_type = 'sasapay_kyc'
           AND sasapay_submission_status = 'awaiting_documents'`,
        [submissionId],
      );

      await client.query(
        `UPDATE customer_applications
         SET kyc_status = 'pending',
             reviewed_by = NULL,
             reviewed_at = NULL,
             updated_at = NOW()
         WHERE customer_id = $1`,
        [customerId],
      );
      
      await client.query(
        `INSERT INTO events (event_type, aggregate_type, aggregate_id, payload, created_at)
         VALUES ($1, 'SasaPayKycSubmission', $2, $3::jsonb, NOW())`,
        [
          EventType.SasaPayKycSubmittedForReview,
          submissionId,
          JSON.stringify({ submissionId, policyVersion: submission.policy_version }),
        ],
      );
    });

    return this.getCurrentStatus(customerId);
  }

  /**
   * Get customer application with prioritized KYC document data
   */
  private async getCustomerApplicationAndDocument(customerId: number) {
    return this.db.queryOne(
      `SELECT ca.id, ca.customer_id, ca.astpp_id, ca.kyc_status,
              COALESCE(sasapay.identity_document_type, wallet.identity_document_type, primary_kyc.identity_document_type) AS identity_document_type,
              COALESCE(sasapay.name, wallet.name, primary_kyc.name) AS name,
              COALESCE(sasapay.identity_document_number, wallet.identity_document_number, primary_kyc.identity_document_number) AS identity_document_number,
              COALESCE(sasapay.issuing_country, wallet.issuing_country, primary_kyc.issuing_country) AS issuing_country,
              COALESCE(sasapay.date_of_birth, wallet.date_of_birth, primary_kyc.date_of_birth) AS date_of_birth,
              COALESCE(sasapay.gender, wallet.gender, primary_kyc.gender) AS gender,
              COALESCE(sasapay.nationality, wallet.nationality, primary_kyc.nationality) AS nationality,
              COALESCE(sasapay.physical_address, wallet.physical_address, primary_kyc.physical_address) AS physical_address,
              COALESCE(sasapay.doc_front_url, wallet.doc_front_url, primary_kyc.doc_front_url) AS doc_front_url,
              COALESCE(sasapay.doc_back_url, wallet.doc_back_url, primary_kyc.doc_back_url) AS doc_back_url,
              COALESCE(sasapay.passport_photo_url, wallet.passport_photo_url, primary_kyc.passport_photo_url) AS passport_photo_url,
              COALESCE(sasapay.images, '[]'::jsonb) || COALESCE(wallet.images, '[]'::jsonb) ||
                COALESCE(primary_kyc.images, '[]'::jsonb) AS images
       FROM customer_applications ca
       LEFT JOIN customer_applicant_details sasapay
         ON sasapay.customer_application_id = ca.id AND sasapay.application_type = 'sasapay_kyc'
       LEFT JOIN customer_applicant_details wallet
         ON wallet.customer_application_id = ca.id AND wallet.application_type = 'wallet_kyc'
       LEFT JOIN customer_applicant_details primary_kyc
         ON primary_kyc.customer_application_id = ca.id AND primary_kyc.application_type = 'primary_kyc'
       WHERE ca.customer_id = $1
       LIMIT 1`,
      [customerId],
    );
  }

  private withRequiredSelfie(value: string[] | null | undefined): KycDocumentType[] {
    const documents = (value || []).filter((document): document is KycDocumentType =>
      DOCUMENT_TYPES.includes(document as KycDocumentType),
    );
    if (documents.length && !documents.includes('selfie')) documents.push('selfie');
    return [...new Set(documents)];
  }

  private requiredDocumentsFor(
    documentType: string,
    fallback: string[] | null | undefined,
  ): KycDocumentType[] {
    const supportedType = SASAPAY_ACCEPTED_DOCUMENT_TYPES.find(
      (type) => type === documentType.toLowerCase(),
    );
    return supportedType
      ? [...REQUIRED_DOCUMENTS_BY_TYPE[supportedType]]
      : this.withRequiredSelfie(fallback);
  }

  private normalizeSasaPayDocumentType(documentType?: string): SasaPayDocumentType {
    const normalized = documentType
      ?.trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    const supportedType = SASAPAY_ACCEPTED_DOCUMENT_TYPES.find((type) => type === normalized);
    if (!supportedType) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_DOCUMENT_TYPE',
        message: 'A valid SasaPay documentType is required.',
        acceptedDocumentTypes: [...SASAPAY_ACCEPTED_DOCUMENT_TYPES],
      });
    }
    return supportedType;
  }

  private detectMimeType(buffer: Buffer): string | null {
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return 'image/jpeg';
    }
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      return 'image/png';
    }
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      return 'image/webp';
    }
    return null;
  }

  private extensionForMimeType(mimeType: string): string {
    const extensions: Record<string, string> = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
    };
    return extensions[mimeType] || '.img';
  }

  private safeOriginalName(fileName: string): string {
    return path.basename(fileName.replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').slice(0, 255);
  }

  private async logUploadFailure(
    customerId: number,
    documentType: string | undefined,
    error: unknown,
  ): Promise<void> {
    try {
      const application = await this.db.queryOne<{
        id: number;
        applicant_detail_id: number | null;
        sasapay_submission_status: string | null;
      }>(
        `SELECT ca.id,
                sasapay.id AS applicant_detail_id,
                sasapay.sasapay_submission_status
         FROM customer_applications ca
         LEFT JOIN customer_applicant_details sasapay
           ON sasapay.customer_application_id = ca.id
          AND sasapay.application_type = 'sasapay_kyc'
         WHERE ca.customer_id = $1
         ORDER BY (sasapay.id IS NOT NULL) DESC, ca.created_at DESC
         LIMIT 1`,
        [customerId],
      );
      if (!application) return;

      const response = error instanceof HttpException ? error.getResponse() : null;
      const responseBody = response && typeof response === 'object'
        ? response as Record<string, unknown>
        : {};
      const responseMessage = responseBody.message;
      const errorMessage = (
        typeof response === 'string'
          ? response
          : typeof responseMessage === 'string'
            ? responseMessage
            : Array.isArray(responseMessage)
              ? responseMessage.join(', ')
              : error instanceof Error
                ? error.message
                : String(error)
      ).slice(0, 2000);
      const errorCode = typeof responseBody.code === 'string' ? responseBody.code : undefined;

      await this.logSubmissionEvent(
        'submission_failed',
        application.id,
        application.applicant_detail_id,
        `customer_${customerId}`,
        {
          submissionStatus: application.sasapay_submission_status || undefined,
          metadata: {
            documentType: documentType || null,
            errorMessage,
            ...(errorCode ? { errorCode } : {}),
            ...(error instanceof HttpException ? { httpStatus: error.getStatus() } : {}),
          },
        },
      );
    } catch (loggingError) {
      console.error('[SASAPAY-KYC] Failed to log rejected image upload:', loggingError);
    }
  }

  private ensureEnabled(): void {
    if (!this.config.get<boolean>('sasapay.kycEnabled')) {
      throw new ForbiddenException('SasaPay KYC submissions are not enabled.');
    }
  }

  /**
   * Log SasaPay KYC submission event to audit log table
   */
  private async logSubmissionEvent(
    eventType: string,
    applicationId: number,
    applicantDetailId: number | null,
    triggeredBy: string,
    data: {
      submissionStatus?: string;
      sasapayRequestId?: string;
      sasapayCallbackPayload?: any;
      sasapayPspStatus?: string;
      sasapayPspReason?: string;
      reviewDecision?: string;
      reviewedBy?: string;
      reviewReason?: string;
      uploadedDocuments?: any[];
      metadata?: any;
    } = {},
    required = false,
  ) {
    const insertSql = `INSERT INTO sasapay_kyc_submission_log (
          customer_application_id,
          customer_applicant_detail_id,
          event_type,
          triggered_by,
          submission_status,
          sasapay_request_id,
          sasapay_callback_payload,
          sasapay_psp_status,
          sasapay_psp_reason,
          review_decision,
          reviewed_by,
          review_reason,
          uploaded_documents,
          metadata,
          event_timestamp,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, NOW(), NOW())`;
    try {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.db.query(
            insertSql,
            [
              applicationId,
              applicantDetailId,
              eventType,
              triggeredBy,
              data.submissionStatus || null,
              data.sasapayRequestId || null,
              data.sasapayCallbackPayload ? JSON.stringify(data.sasapayCallbackPayload) : null,
              data.sasapayPspStatus || null,
              data.sasapayPspReason || null,
              data.reviewDecision || null,
              data.reviewedBy || null,
              data.reviewReason || null,
              data.uploadedDocuments ? JSON.stringify(data.uploadedDocuments) : null,
              data.metadata ? JSON.stringify(data.metadata) : '{}',
            ],
          ),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('SasaPay KYC submission audit log timed out.')),
              3000,
            );
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    } catch (error) {
      this.sasaPayLogger.logError('KYC_SUBMISSION_EVENT_INSERT', error, {
        eventType,
        sql: insertSql,
      });
      if (required) throw error;
      // Don't fail the operation if logging fails, but log the error
      console.error('[SASAPAY-KYC] Failed to log submission event:', error);
    }
  }
}
