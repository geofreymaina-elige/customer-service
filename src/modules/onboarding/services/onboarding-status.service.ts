import { BadGatewayException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../core/database/database.service';
import { MessageService } from '../../../core/messages/message.service';
import { SasaPayKycService } from './sasapay-kyc.service';
import { SasaPayWaasService } from './sasapay-waas.service';
import { KycReadinessService } from './kyc-readiness.service';

export type OnboardingNextAction =
  | { type: 'wait_for_update' }
  | { type: 'make_transaction' }
  | {
    type: 'upload_kyc_documents';
    method: 'POST';
    endpoint: string;
    allowedDocuments: string[];
  }
  | {
    type: 'start_onboarding' | 'verify_otp' | 'set_pin';
    method: 'POST';
    endpoint: string;
  };

@Injectable()
export class OnboardingStatusService {
  constructor(
    private readonly db: DatabaseService,
    private readonly messages: MessageService,
    private readonly sasaPayKyc: SasaPayKycService,
    private readonly sasaPayWaas: SasaPayWaasService,
  ) {}

  async getStatus(customerId: number) {
    const applicationSql = `SELECT ca.id, ca.kyc_status, ca.sasapay_request_id,
              ca.sasapay_account_number, ca.sasapay_account_status, ca.submitted_at,
              ca.approved_at, ca.rejected_at, c.country_code
       FROM customer_applications ca
       LEFT JOIN customers c ON c.id = ca.customer_id
       WHERE ca.customer_id = $1
       ORDER BY ca.created_at DESC
       LIMIT 1`;
    let application = await this.db.queryOne(applicationSql, [customerId]);

    if (
      application?.sasapay_account_status === 'AWAITING_APPROVAL'
      && application.sasapay_account_number
    ) {
      await this.refreshAwaitingSasaPayApproval(customerId, application);
      application = await this.db.queryOne(applicationSql, [customerId]);
    }

    const wallet = await this.db.queryOne(
      `SELECT id, uuid, account_number, currency, status, created_at
       FROM customer_wallets WHERE customer_id = $1`,
      [customerId]
    );

    const readiness = await KycReadinessService.getCustomerReadiness(this.db, customerId);
    const unsupportedKycRequired =
      !!readiness.identityDocumentType
      && !readiness.supportedDocumentType
      && !wallet;
    const initialKycImagesMissing =
      !wallet
      && (readiness.source === 'wallet_kyc' || readiness.source === 'primary_kyc')
      && !!readiness.identityDocumentNumber?.trim()
      && !!readiness.supportedDocumentType
      && readiness.missingDocuments.length > 0;

    const kycSubmission = await this.sasaPayKyc.getCurrentStatus(customerId);
    let applicationStatus = application?.kyc_status || 'not_started';
    const kycProcessingStatuses = [
      'submitted_for_review',
      'processing_psp_upload',
      'awaiting_psp_result',
    ];
    const kycUnderReview = !!kycSubmission && kycProcessingStatuses.includes(kycSubmission.status);

    if (
      applicationStatus === 'approved'
      && ['REJECTED', 'AWAITING_APPROVAL'].includes(application?.sasapay_account_status)
    ) {
      applicationStatus = 'pending';
    }
    if (unsupportedKycRequired) {
      applicationStatus = 'requires_kyc_upload';
    }
    if (initialKycImagesMissing) {
      applicationStatus = 'requires_kyc_upload';
    }
    if (kycUnderReview) {
      applicationStatus = 'processing';
    }

    const shouldUseDefaultRequirements =
      applicationStatus === 'manual_kyc_required'
      || applicationStatus === 'requires_kyc_upload'
      || unsupportedKycRequired
      || initialKycImagesMissing
      || application?.sasapay_account_status === 'AWAITING_KYC_UPLOAD';
    const hasKycDocumentRequest =
      shouldUseDefaultRequirements
      || (
        ['awaiting_documents', 'awaiting_requirements'].includes(kycSubmission?.status)
        && !!kycSubmission?.requiredDocuments.length
      );
    const requiredDocumentsForAllowedTypes = hasKycDocumentRequest
      ? [...new Set(
        readiness.allowedDocuments.flatMap((documentType) =>
          KycReadinessService.getRequiredDocuments(documentType),
        ),
      )]
      : [];
    const requiredDocuments: string[] = requiredDocumentsForAllowedTypes.length
      ? requiredDocumentsForAllowedTypes
      : readiness.requiredDocuments.length
        ? readiness.requiredDocuments
        : kycSubmission?.requiredDocuments?.length
          ? kycSubmission.requiredDocuments
          : shouldUseDefaultRequirements
            ? ['document_front', 'document_back', 'selfie']
            : [];
    if (
      application?.sasapay_account_status === 'AWAITING_KYC_UPLOAD'
      && applicationStatus !== 'manual_kyc_required'
      && applicationStatus !== 'processing'
    ) {
      applicationStatus = 'requires_kyc_upload';
    } else if (
      ['awaiting_documents', 'awaiting_requirements'].includes(kycSubmission?.status)
      && requiredDocuments.length
    ) {
      applicationStatus = 'requires_kyc_upload';
    }

    const pin = await this.db.queryOne(
      `SELECT id FROM customer_pins WHERE customer_id = $1 AND pin_hash IS NOT NULL`,
      [customerId],
    );
    const device = await this.db.queryOne(
      `SELECT id FROM customer_devices WHERE customer_id = $1 AND status = 'active'`,
      [customerId],
    );

    let nextAction: OnboardingNextAction = { type: 'wait_for_update' };
    
    // If KYC upload required (SERVICE_CARD or other reasons), direct to document upload
    if (kycUnderReview) {
      nextAction = { type: 'wait_for_update' };
    } else if (
      applicationStatus === 'manual_kyc_required'
      || applicationStatus === 'requires_kyc_upload'
      || unsupportedKycRequired
    ) {
      nextAction = {
        type: 'upload_kyc_documents',
        method: 'POST',
        endpoint: '/api/v2/customers/kyc/submissions/images',
        allowedDocuments: readiness.allowedDocuments,
      };
    } else if (
      application?.sasapay_account_number
      && ['awaiting_documents', 'awaiting_requirements'].includes(kycSubmission?.status)
      && requiredDocuments.length
    ) {
      nextAction = {
        type: 'upload_kyc_documents',
        method: 'POST',
        endpoint: '/api/v2/customers/kyc/submissions/images',
        allowedDocuments: readiness.allowedDocuments,
      };
    } else if (
      !wallet
      && applicationStatus !== 'rejected'
      && (!kycSubmission || kycSubmission.status === 'approved_for_psp')
    ) {
      if (application?.sasapay_request_id && !application.sasapay_account_number) {
        const otpJob = await this.db.queryOne(
          `SELECT id
           FROM jobs
           WHERE job_type = 'sasapay_otp_confirmation'
             AND payload->>'customerId' = $1
             AND payload->>'requestId' = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [String(customerId), application.sasapay_request_id],
        );

        if (!otpJob) {
          nextAction = {
            type: 'verify_otp',
            method: 'POST',
            endpoint: '/api/v2/auth/wallet-verifications',
          };
        }
      } else if (!application?.sasapay_account_number) {
        nextAction = {
          type: 'start_onboarding',
          method: 'POST',
          endpoint: '/api/v2/auth/sessions/device',
        };
      }
    } else if (applicationStatus === 'approved' && wallet.status === 'active') {
      if (!device) {
        nextAction = {
          type: 'start_onboarding',
          method: 'POST',
          endpoint: '/api/v2/auth/sessions/device',
        };
      } else if (!pin) {
        nextAction = {
          type: 'set_pin',
          method: 'POST',
          endpoint: '/api/v2/customers/me/pin',
        };
      } else {
        nextAction = { type: 'make_transaction' };
      }
    }

    const message = nextAction.type === 'verify_otp'
      ? this.messages.get('wallets.onboarding.awaitingOtp', {
        phoneNumber: 'your registered phone number',
      })
      : this.getStatusMessage(
        applicationStatus,
        wallet?.status,
        requiredDocuments.length > 0 || unsupportedKycRequired,
      );

    return {
      message,
      applicationStatus,
      wallet: wallet ? {
        walletId: wallet.uuid,
        accountNumber: wallet.account_number,
        currency: wallet.currency,
        status: wallet.status,
        createdAt: wallet.created_at,
      } : null,
      application: application ? {
        sasapayRequestId: application.sasapay_request_id,
        sasapayAccountNumber: application.sasapay_account_number,
        sasapayAccountStatus: application.sasapay_account_status,
        submittedAt: application.submitted_at,
        approvedAt: application.approved_at,
        rejectedAt: application.rejected_at,
      } : null,
      requiredDocuments,
      nextAction,
    };
  }

  private async refreshAwaitingSasaPayApproval(
    customerId: number,
    application: {
      id: number;
      sasapay_account_number: string;
      country_code?: string | null;
    },
  ): Promise<void> {
    const response = await this.sasaPayWaas.getCustomerDetails(
      String(application.sasapay_account_number),
      application.country_code || '',
    );
    const returnedStatus = response.data?.profile?.account_status?.trim().toUpperCase();
    const supportedStatuses = ['ACTIVE', 'AWAITING_APPROVAL', 'AWAITING_KYC_UPLOAD', 'REJECTED'];
    if (!response.status || !returnedStatus || !supportedStatuses.includes(returnedStatus)) {
      throw new BadGatewayException('SasaPay did not return a supported customer account status.');
    }

    if (returnedStatus === 'AWAITING_APPROVAL') return;

    const rejectionReason = null;
    await this.db.transaction(async (client) => {
      const currentApplication = await client.query(
        `SELECT sasapay_account_status
         FROM customer_applications
         WHERE id = $1
         FOR UPDATE`,
        [application.id],
      );
      if (currentApplication.rows[0]?.sasapay_account_status !== 'AWAITING_APPROVAL') {
        return;
      }

      const updatedApplication = await client.query(
        `UPDATE customer_applications
         SET sasapay_account_status = $1,
             kyc_status = CASE $1
               WHEN 'ACTIVE' THEN 'approved'
               WHEN 'AWAITING_KYC_UPLOAD' THEN 'requires_kyc_upload'
               WHEN 'AWAITING_APPROVAL' THEN 'pending'
               WHEN 'REJECTED' THEN 'pending'
               ELSE kyc_status
             END,
             kyc_verified_at = CASE WHEN $1 = 'ACTIVE' THEN NOW() ELSE kyc_verified_at END,
             approved_at = CASE WHEN $1 = 'ACTIVE' THEN COALESCE(approved_at, NOW()) ELSE approved_at END,
             rejection_reason = CASE
               WHEN $1 = 'REJECTED' THEN $2
               WHEN $1 = 'ACTIVE' THEN NULL
               ELSE rejection_reason
             END,
             reviewer_notes = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewer_notes END,
             reviewed_by = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewed_by END,
             reviewed_at = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewed_at END,
             updated_at = NOW()
         WHERE id = $3
           AND sasapay_account_status = 'AWAITING_APPROVAL'
         RETURNING id`,
        [returnedStatus, rejectionReason, application.id],
      );
      if (!updatedApplication.rows.length) return;

      if (returnedStatus === 'ACTIVE' || returnedStatus === 'REJECTED') {
        const submissionStatus = returnedStatus === 'ACTIVE' ? 'psp_approved' : 'psp_rejected';
        await client.query(
          `UPDATE customer_applicant_details
           SET sasapay_submission_status = $1,
               sasapay_psp_status = $2,
               sasapay_psp_reason = $3,
               sasapay_result_at = NOW(),
               review_status = CASE WHEN $1 = 'psp_rejected' THEN 'pending' ELSE review_status END,
               review_decision = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE review_decision END,
               reviewed_by = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE reviewed_by END,
               reviewed_at = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE reviewed_at END,
               review_reason = CASE WHEN $1 = 'psp_rejected' THEN NULL ELSE review_reason END,
               updated_at = NOW()
           WHERE id = (
             SELECT id
             FROM customer_applicant_details
             WHERE customer_application_id = $4
               AND application_type = 'sasapay_kyc'
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           )
             AND application_type = 'sasapay_kyc'`,
          [
            submissionStatus,
            returnedStatus,
            rejectionReason,
            application.id,
          ],
        );
      }

      if (returnedStatus === 'ACTIVE') {
        await client.query(
          `UPDATE customer_wallets
           SET status = 'active',
               is_locked = FALSE,
               lock_reason = NULL,
               locked_by = NULL,
               locked_at = NULL,
               updated_at = NOW()
           WHERE customer_id = $1
             AND account_number = $2`,
          [customerId, application.sasapay_account_number],
        );
      }
    });
  }

  private getStatusMessage(
    applicationStatus: string,
    walletStatus: string | undefined,
    hasRequiredDocuments: boolean,
  ): string {
    if (applicationStatus === 'approved') {
      const status = walletStatus?.replace(/_/g, ' ') || 'pending';
      if (status === 'pending') {
        return this.messages.get('wallets.onboarding.statusMessages.kycDetailsRequired');
      }
      return this.messages.get('wallets.onboarding.statusMessages.walletStatus', { status });
    }

    if (
      applicationStatus === 'manual_kyc_required'
      || applicationStatus === 'requires_kyc_upload'
    ) {
      return this.messages.get('wallets.onboarding.statusMessages.kycDetailsRequired');
    }

    if (applicationStatus === 'processing') {
      return this.messages.get('wallets.onboarding.statusMessages.kycSubmissionProcessing');
    }

    if (hasRequiredDocuments) {
      return this.messages.get('wallets.onboarding.statusMessages.kycDetailsRequired');
    }

    if (applicationStatus === 'rejected') {
      return this.messages.get('wallets.onboarding.statusMessages.applicationRejected');
    }

    if (applicationStatus === 'not_started') {
      return this.messages.get('wallets.onboarding.statusMessages.notStarted');
    }

    return this.messages.get('wallets.onboarding.statusMessages.pendingApproval');
  }
}
