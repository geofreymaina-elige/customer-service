import type { DatabaseService } from '../../../core/database/database.service';
import type { PoolClient } from 'pg';

export const KYC_IMAGE_TYPES = ['document_front', 'document_back', 'selfie'] as const;
export type KycImageType = typeof KYC_IMAGE_TYPES[number];

export const SASAPAY_DOCUMENT_TYPES = ['national_id', 'passport', 'alien_id'] as const;
export type SasaPayDocumentType = typeof SASAPAY_DOCUMENT_TYPES[number];

export const REQUIRED_DOCUMENTS_BY_TYPE: Record<SasaPayDocumentType, KycImageType[]> = {
  national_id: ['document_front', 'document_back', 'selfie'],
  passport: ['document_front', 'selfie'],
  alien_id: ['document_front', 'selfie'],
};

export const IDENTITY_DOCUMENT_TYPE_BY_SASAPAY_TYPE: Record<SasaPayDocumentType, string> = {
  national_id: 'NATIONAL_ID',
  passport: 'PASSPORT',
  alien_id: 'ALIEN_CARD',
};

type KycRecord = {
  application_type?: string;
  kyc_source?: string | null;
  identity_document_type?: string | null;
  identity_document_number?: string | null;
  sasapay_submission_status?: string | null;
  sasapay_required_documents?: string[] | null;
  sasapay_images?: Array<{ type?: string }> | null;
  configured_document_types?: string[] | null;
  initial_onboarding_identity_document_type?: string | null;
  has_customer_wallet?: boolean;
  has_sasapay_kyc?: boolean;
  wallet_doc_front?: string | null;
  wallet_doc_back?: string | null;
  wallet_selfie?: string | null;
  wallet_images?: Array<{ image_type?: string; filename?: string }> | null;
  primary_doc_front?: string | null;
  primary_doc_back?: string | null;
  primary_selfie?: string | null;
};

export type LegacyKycImageSources = Record<KycImageType, string | null>;
type LegacyImageRow = {
  wallet_doc_front?: string | null;
  wallet_doc_back?: string | null;
  wallet_selfie?: string | null;
  wallet_images?: Array<{ image_type?: string; filename?: string }> | null;
  primary_doc_front?: string | null;
  primary_doc_back?: string | null;
  primary_selfie?: string | null;
  doc_front_url?: string | null;
  doc_back_url?: string | null;
  passport_photo_url?: string | null;
  images?: Array<{ image_type?: string; filename?: string }> | null;
};

export type CustomerKycReadiness = {
  source: string | null;
  identityDocumentType: string | null;
  identityDocumentNumber: string | null;
  supportedDocumentType: SasaPayDocumentType | null;
  requiredDocuments: KycImageType[];
  missingDocuments: KycImageType[];
  sasapaySubmissionStatus: string | null;
  allowedDocuments: SasaPayDocumentType[];
  canStartOnboarding: boolean;
  reason: 'ready' | 'missing_kyc' | 'missing_identity' | 'unsupported_document_type'
    | 'sasapay_submission_not_approved' | 'missing_images';
  legacyImageSources: LegacyKycImageSources;
  hasCustomerWallet: boolean;
  hasSasapayKyc: boolean;
};

export class KycReadinessService {
  static async getCustomerReadiness(
    db: Pick<DatabaseService, 'queryOne'> | Pick<PoolClient, 'query'>,
    customerId: number,
  ): Promise<CustomerKycReadiness> {
    const query = `SELECT
         CASE
           WHEN sasapay.id IS NOT NULL THEN 'sasapay_kyc'
           WHEN wallet.id IS NOT NULL THEN 'wallet_kyc'
           WHEN primary_kyc.id IS NOT NULL THEN 'primary_kyc'
           ELSE NULL
         END AS kyc_source,
         CASE
           WHEN sasapay.id IS NOT NULL THEN sasapay.identity_document_type
           WHEN wallet.id IS NOT NULL THEN wallet.identity_document_type
           ELSE primary_kyc.identity_document_type
         END AS identity_document_type,
         CASE
           WHEN sasapay.id IS NOT NULL THEN sasapay.identity_document_number
           WHEN wallet.id IS NOT NULL THEN wallet.identity_document_number
           ELSE primary_kyc.identity_document_number
         END AS identity_document_number,
         CASE
           WHEN EXISTS (
             SELECT 1
             FROM customer_wallets customer_wallet
             WHERE customer_wallet.customer_id = ca.customer_id
           )
           THEN COALESCE(wallet.identity_document_type, primary_kyc.identity_document_type)
           ELSE primary_kyc.identity_document_type
         END AS initial_onboarding_identity_document_type,
         sasapay.sasapay_submission_status,
         sasapay.required_documents AS sasapay_required_documents,
         sasapay.images AS sasapay_images,
         COALESCE(
           (
             SELECT ARRAY_AGG(DISTINCT LOWER(policy.document_type))
             FROM document_policies policy
             WHERE policy.is_active = TRUE
           ),
           ARRAY[]::text[]
         ) AS configured_document_types,
         EXISTS (
         SELECT 1
         FROM customer_wallets customer_wallet
         WHERE customer_wallet.customer_id = ca.customer_id
         ) AS has_customer_wallet,
         sasapay.id IS NOT NULL AS has_sasapay_kyc,
         wallet.doc_front_url AS wallet_doc_front,
         wallet.doc_back_url AS wallet_doc_back,
         wallet.passport_photo_url AS wallet_selfie,
         wallet.images AS wallet_images,
         primary_kyc.doc_front_url AS primary_doc_front,
         primary_kyc.doc_back_url AS primary_doc_back,
         primary_kyc.passport_photo_url AS primary_selfie
       FROM customer_applications ca
       LEFT JOIN customer_applicant_details sasapay
         ON sasapay.customer_application_id = ca.id
        AND sasapay.application_type = 'sasapay_kyc'
       LEFT JOIN customer_applicant_details wallet
         ON wallet.customer_application_id = ca.id
        AND wallet.application_type = 'wallet_kyc'
       LEFT JOIN customer_applicant_details primary_kyc
         ON primary_kyc.customer_application_id = ca.id
        AND primary_kyc.application_type = 'primary_kyc'
       WHERE ca.customer_id = $1
       ORDER BY ca.created_at DESC
       LIMIT 1`;
    const params = [customerId];
    const record = 'queryOne' in db
      ? await db.queryOne<KycRecord>(query, params)
      : (await db.query<KycRecord>(query, params)).rows[0] || null;

    return this.evaluate(record);
  }

  static resolveAstppKycStatus(
    astppStatus: string,
    readiness: CustomerKycReadiness,
  ): string | null {
    if (readiness.hasCustomerWallet || readiness.hasSasapayKyc) return null;
    if (astppStatus !== 'approved') return astppStatus;
    if (readiness.canStartOnboarding) return 'approved';
    if (readiness.reason === 'unsupported_document_type') return 'manual_kyc_required';
    return 'requires_kyc_upload';
  }

  static getSupportedDocumentType(documentType: string | null | undefined): SasaPayDocumentType | null {
    const normalized = documentType?.trim().toUpperCase();
    return SASAPAY_DOCUMENT_TYPES.find(
      (type) => IDENTITY_DOCUMENT_TYPE_BY_SASAPAY_TYPE[type] === normalized,
    ) || null;
  }

  static getRequiredDocuments(documentType: string | null | undefined): KycImageType[] {
    const supportedType = this.getSupportedDocumentType(documentType);
    return supportedType ? [...REQUIRED_DOCUMENTS_BY_TYPE[supportedType]] : [];
  }

  static resolveLegacyImageSources(
    wallet: LegacyImageRow | null,
    primary: LegacyImageRow | null,
  ): LegacyKycImageSources {
    const walletImages = Array.isArray(wallet?.wallet_images)
      ? wallet.wallet_images
      : Array.isArray(wallet?.images)
        ? wallet.images
        : [];
    const imageFilename = (imageType: string) =>
      walletImages.find((image) => image.image_type === imageType)?.filename || null;

    return {
      document_front: wallet
        ? this.firstValue(wallet.wallet_doc_front, wallet.doc_front_url, imageFilename('identity_document'))
        : this.firstValue(primary?.primary_doc_front, primary?.doc_front_url),
      document_back: wallet
        ? this.firstValue(wallet.wallet_doc_back, wallet.doc_back_url, imageFilename('identity_document_back'))
        : this.firstValue(primary?.primary_doc_back, primary?.doc_back_url),
      selfie: wallet
        ? this.firstValue(wallet.wallet_selfie, wallet.passport_photo_url, imageFilename('passport_photo'))
        : this.firstValue(primary?.primary_selfie, primary?.passport_photo_url),
    };
  }

  static getAllowedDocuments(
    configuredDocuments: string[] = [...SASAPAY_DOCUMENT_TYPES],
    submission?: {
      status?: string | null;
      documentType?: string | null;
      images?: Array<{ type?: string }> | null;
    } | null,
  ): SasaPayDocumentType[] {
    const configured = SASAPAY_DOCUMENT_TYPES.filter((type) =>
      configuredDocuments.some((document) => document.toLowerCase() === type),
    );
    const hasPartialSubmission =
      submission?.status === 'awaiting_documents'
      && Array.isArray(submission.images)
      && submission.images.length > 0;
    if (!hasPartialSubmission) return [...configured];

    const currentType = this.getSupportedDocumentType(submission.documentType);
    return currentType && configured.includes(currentType) ? [currentType] : [];
  }

  private static evaluate(record: KycRecord | null): CustomerKycReadiness {
    const source = record?.kyc_source || record?.application_type || null;
    const identityDocumentType = record?.identity_document_type || null;
    const identityDocumentNumber = record?.identity_document_number || null;
    const supportedDocumentType = this.getSupportedDocumentType(identityDocumentType);
    const legacyImageSources = this.resolveLegacyImageSources(
      record && source === 'wallet_kyc' ? {
        wallet_doc_front: record.wallet_doc_front,
        wallet_doc_back: record.wallet_doc_back,
        wallet_selfie: record.wallet_selfie,
        wallet_images: record.wallet_images,
      } : null,
      record && source === 'primary_kyc' ? {
        primary_doc_front: record.primary_doc_front,
        primary_doc_back: record.primary_doc_back,
        primary_selfie: record.primary_selfie,
      } : null,
    );
    const requiredDocuments = source === 'sasapay_kyc'
      ? this.getSasaPaySubmissionRequirements(record, supportedDocumentType)
      : supportedDocumentType
        ? [...REQUIRED_DOCUMENTS_BY_TYPE[supportedDocumentType]]
        : [];
    const availableDocuments = source === 'sasapay_kyc'
      ? new Set((Array.isArray(record?.sasapay_images) ? record.sasapay_images : [])
        .map((image) => image.type))
      : new Set(
        (Object.entries(legacyImageSources) as Array<[KycImageType, string | null]>)
          .filter(([, filename]) => !!filename?.trim())
          .map(([documentType]) => documentType),
      );
    const missingDocuments = requiredDocuments.filter((documentType) => !availableDocuments.has(documentType));
    const configuredDocuments = record
      ? record.configured_document_types || []
      : [...SASAPAY_DOCUMENT_TYPES];
    const configuredAllowedDocuments = this.getAllowedDocuments(configuredDocuments);
    const preferredDocumentType = this.getSupportedDocumentType(
      record?.initial_onboarding_identity_document_type,
    );
    const allowedDocuments = preferredDocumentType
      ? configuredAllowedDocuments.filter((documentType) => documentType === preferredDocumentType)
      : record
        ? []
        : configuredAllowedDocuments;

    let reason: CustomerKycReadiness['reason'] = 'ready';
    if (!source || !identityDocumentType) {
      reason = 'missing_kyc';
    } else if (!identityDocumentNumber?.trim()) {
      reason = 'missing_identity';
    } else if (!supportedDocumentType) {
      reason = 'unsupported_document_type';
    } else if (
      source === 'sasapay_kyc'
      && record?.sasapay_submission_status !== 'approved_for_psp'
    ) {
      reason = 'sasapay_submission_not_approved';
    } else if (missingDocuments.length > 0) {
      reason = 'missing_images';
    }

    return {
      source,
      identityDocumentType,
      identityDocumentNumber,
      supportedDocumentType,
      requiredDocuments,
      missingDocuments,
      sasapaySubmissionStatus: record?.sasapay_submission_status || null,
      allowedDocuments,
      canStartOnboarding: reason === 'ready',
      reason,
      legacyImageSources,
      hasCustomerWallet: !!record?.has_customer_wallet,
      hasSasapayKyc: !!record?.has_sasapay_kyc,
    };
  }

  private static getSasaPaySubmissionRequirements(
    record: KycRecord | null,
    supportedDocumentType: SasaPayDocumentType | null,
  ): KycImageType[] {
    const recordedRequirements = Array.isArray(record?.sasapay_required_documents)
      ? record.sasapay_required_documents.filter(
        (document): document is KycImageType => KYC_IMAGE_TYPES.includes(document as KycImageType),
      )
      : [];
    return recordedRequirements.length
      ? [...new Set(recordedRequirements)]
      : supportedDocumentType
        ? [...REQUIRED_DOCUMENTS_BY_TYPE[supportedDocumentType]]
        : [];
  }

  private static firstValue(...values: Array<string | null | undefined>): string | null {
    return values.find((value) => typeof value === 'string' && value.trim().length > 0) || null;
  }
}
