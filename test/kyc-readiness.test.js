'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  KycReadinessService,
} = require('../dist/src/modules/onboarding/services/kyc-readiness.service.js');

test('National ID onboarding is not ready when the selfie is missing', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'primary_kyc',
      identity_document_type: 'NATIONAL_ID',
      identity_document_number: '24560529',
      primary_doc_front: 'front.jpg',
      primary_doc_back: 'back.jpg',
      primary_selfie: null,
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 836);

  assert.equal(readiness.canStartOnboarding, false);
  assert.equal(readiness.reason, 'missing_images');
  assert.deepEqual(readiness.requiredDocuments, ['document_front', 'document_back', 'selfie']);
  assert.deepEqual(readiness.missingDocuments, ['selfie']);
});

test('passport onboarding is ready with front and selfie and does not require a back image', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'wallet_kyc',
      identity_document_type: 'PASSPORT',
      identity_document_number: 'P123456',
      wallet_doc_front: 'passport-front.jpg',
      wallet_selfie: 'selfie.jpg',
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 7);

  assert.equal(readiness.canStartOnboarding, true);
  assert.deepEqual(readiness.requiredDocuments, ['document_front', 'selfie']);
  assert.deepEqual(readiness.missingDocuments, []);
});

test('KYC readiness reads document type and number from the same preferred KYC source', async () => {
  let readinessQuery;
  const service = {
    queryOne: async (sql) => {
      readinessQuery = sql;
      return {
        kyc_source: 'sasapay_kyc',
        identity_document_type: 'NATIONAL_ID',
        identity_document_number: null,
        sasapay_submission_status: 'approved_for_psp',
        sasapay_required_documents: ['document_front', 'document_back', 'selfie'],
        sasapay_images: [
          { type: 'document_front' },
          { type: 'document_back' },
          { type: 'selfie' },
        ],
        configured_document_types: ['national_id'],
      };
    },
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 836);

  assert.match(
    readinessQuery,
    /CASE\s+WHEN sasapay\.id IS NOT NULL THEN sasapay\.identity_document_number\s+WHEN wallet\.id IS NOT NULL THEN wallet\.identity_document_number\s+ELSE primary_kyc\.identity_document_number\s+END AS identity_document_number/s,
  );
  assert.equal(readiness.identityDocumentType, 'NATIONAL_ID');
  assert.equal(readiness.identityDocumentNumber, null);
  assert.equal(readiness.reason, 'missing_identity');
});

test('wallet customers use the KYC type used for initial SasaPay onboarding', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'sasapay_kyc',
      identity_document_type: 'NATIONAL_ID',
      identity_document_number: '24560529',
      initial_onboarding_identity_document_type: 'PASSPORT',
      sasapay_submission_status: 'awaiting_documents',
      sasapay_required_documents: ['document_front', 'document_back', 'selfie'],
      sasapay_images: [{ type: 'document_front' }],
      configured_document_types: ['national_id', 'passport', 'alien_id'],
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 836);

  assert.deepEqual(readiness.allowedDocuments, ['passport']);
});

test('customers without a wallet use primary KYC even when SasaPay KYC differs', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'sasapay_kyc',
      identity_document_type: 'PASSPORT',
      identity_document_number: 'P123456',
      initial_onboarding_identity_document_type: 'NATIONAL_ID',
      sasapay_submission_status: 'awaiting_documents',
      sasapay_images: [],
      configured_document_types: ['national_id', 'passport', 'alien_id'],
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 7);

  assert.deepEqual(readiness.allowedDocuments, ['national_id']);
});

test('uses primary KYC type when wallet KYC type is absent', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'primary_kyc',
      identity_document_type: 'NATIONAL_ID',
      identity_document_number: '24560529',
      initial_onboarding_identity_document_type: 'NATIONAL_ID',
      configured_document_types: ['national_id', 'passport', 'alien_id'],
      primary_doc_front: 'front.jpg',
      primary_doc_back: 'back.jpg',
      primary_selfie: 'selfie.jpg',
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 836);

  assert.deepEqual(readiness.allowedDocuments, ['national_id']);
});

test('customers without wallet KYC are restricted to their primary KYC type', async () => {
  const service = {
    queryOne: async () => ({
      kyc_source: 'primary_kyc',
      identity_document_type: 'NATIONAL_ID',
      identity_document_number: '24560529',
      initial_onboarding_identity_document_type: 'NATIONAL_ID',
      configured_document_types: ['national_id', 'passport', 'alien_id'],
      primary_doc_front: 'front.jpg',
      primary_doc_back: 'back.jpg',
      primary_selfie: 'selfie.jpg',
    }),
  };

  const readiness = await KycReadinessService.getCustomerReadiness(service, 7);

  assert.deepEqual(readiness.allowedDocuments, ['national_id']);
});

test('ASTPP approval requires supported KYC with all document images', async () => {
  const ready = {
    hasCustomerWallet: false,
    hasSasapayKyc: false,
    canStartOnboarding: true,
    reason: 'ready',
  };
  const missingImages = {
    ...ready,
    canStartOnboarding: false,
    reason: 'missing_images',
  };
  const unsupportedDocument = {
    ...ready,
    canStartOnboarding: false,
    reason: 'unsupported_document_type',
  };

  assert.equal(KycReadinessService.resolveAstppKycStatus('approved', ready), 'approved');
  assert.equal(
    KycReadinessService.resolveAstppKycStatus('approved', missingImages),
    'requires_kyc_upload',
  );
  assert.equal(
    KycReadinessService.resolveAstppKycStatus('approved', unsupportedDocument),
    'manual_kyc_required',
  );
  assert.equal(KycReadinessService.resolveAstppKycStatus('rejected', ready), 'rejected');
});

test('ASTPP sync leaves status unchanged for customers with a wallet or SasaPay KYC', async () => {
  const readiness = {
    hasCustomerWallet: true,
    hasSasapayKyc: false,
    canStartOnboarding: true,
    reason: 'ready',
  };
  const sasapayReadiness = { ...readiness, hasCustomerWallet: false, hasSasapayKyc: true };

  assert.equal(KycReadinessService.resolveAstppKycStatus('approved', readiness), null);
  assert.equal(KycReadinessService.resolveAstppKycStatus('rejected', sasapayReadiness), null);
});

test('legacy image resolution never mixes wallet and primary KYC images', () => {
  const images = KycReadinessService.resolveLegacyImageSources(
    {
      doc_front_url: 'wallet-front.jpg',
      doc_back_url: 'wallet-back.jpg',
      passport_photo_url: null,
      images: [],
    },
    {
      doc_front_url: 'primary-front.jpg',
      passport_photo_url: 'primary-selfie.jpg',
    },
  );

  assert.deepEqual(images, {
    document_front: 'wallet-front.jpg',
    document_back: 'wallet-back.jpg',
    selfie: null,
  });

  assert.deepEqual(
    KycReadinessService.resolveLegacyImageSources(
      null,
      {
        doc_front_url: 'primary-front.jpg',
        passport_photo_url: 'primary-selfie.jpg',
      },
    ),
    {
      document_front: 'primary-front.jpg',
      document_back: null,
      selfie: 'primary-selfie.jpg',
    },
  );
});
