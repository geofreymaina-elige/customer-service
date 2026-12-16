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

test('legacy image resolution keeps wallet priority and falls back to primary selfie', () => {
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
    selfie: 'primary-selfie.jpg',
  });
});
