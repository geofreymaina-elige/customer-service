import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../core/database/database.service';
import { MessageService } from '../../../core/messages/message.service';
import { SasaPayKycService } from './sasapay-kyc.service';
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
  ) {}

  async getStatus(customerId: number) {
    const wallet = await this.db.queryOne(
      `SELECT id, uuid, account_number, currency, status, created_at
       FROM customer_wallets WHERE customer_id = $1`,
      [customerId]
    );

    const application = await this.db.queryOne(
      `SELECT id, kyc_status, sasapay_request_id, sasapay_account_number, sasapay_account_status, submitted_at, approved_at, rejected_at
       FROM customer_applications
       WHERE customer_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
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
