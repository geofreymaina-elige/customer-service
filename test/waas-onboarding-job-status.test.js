'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WaasOnboardingJobService } = require('../dist/src/modules/onboarding/services/waas-onboarding-job.service.js');

function createService() {
  const queries = [];
  const customerDetailsLookups = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.db = {
    queryOne: async () => ({
      phone_number: '713726384',
      country_code: '254',
      sasapay_account_number: '2130019',
    }),
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  service.sasapayWaas = {
    uploadKycDocuments: async () => ({ status: true }),
    getCustomerDetails: async (...args) => {
      customerDetailsLookups.push(args);
      return {
        status: true,
        data: { profile: { account_status: 'AWAITING_APPROVAL' } },
      };
    },
  };
  service.writeAuditLog = async () => {};
  service.logger = { log: () => {}, warn: () => {} };

  return { queries, customerDetailsLookups, service };
}

function makeState(submissionId) {
  return {
    step: 'fetch_images',
    images: {
      front: 'front.jpg',
      back: 'back.jpg',
      selfie: 'selfie.jpg',
      requiredDocuments: ['document_front', 'document_back', 'selfie'],
      submissionId,
    },
  };
}

test('legacy KYC upload moves the SasaPay account to awaiting approval', async () => {
  const { queries, customerDetailsLookups, service } = createService();

  await service.step3_UploadKycToSasaPay(
    { customerId: 916 },
    makeState(undefined),
  );

  const applicationUpdate = queries.find(({ sql }) => sql.includes('UPDATE customer_applications'));
  assert.ok(applicationUpdate);
  assert.match(applicationUpdate.sql, /sasapay_account_status = \$1/);
  assert.deepEqual(applicationUpdate.params, ['AWAITING_APPROVAL', 916, '2130019']);
  assert.deepEqual(customerDetailsLookups, [['2130019', '254']]);
  const kycStatusUpdate = queries.find(({ sql }) => sql.includes('kyc_status = CASE'));
  assert.ok(kycStatusUpdate);
});

test('submission KYC upload moves the parent SasaPay account to awaiting approval', async () => {
  const { queries, customerDetailsLookups, service } = createService();

  await service.step3_UploadKycToSasaPay(
    { customerId: 916 },
    makeState('submission-1'),
  );

  const accountUpdate = queries.find(({ sql }) =>
    sql.includes('UPDATE customer_applications') && sql.includes('sasapay_account_status = $1'),
  );
  assert.ok(accountUpdate);
  assert.deepEqual(accountUpdate.params, ['AWAITING_APPROVAL', 916, '2130019']);
  assert.deepEqual(customerDetailsLookups, [['2130019', '254']]);
});
