'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { WaasOnboardingJobService } = require('../dist/src/modules/onboarding/services/waas-onboarding-job.service.js');

function createService(accountStatus = 'AWAITING_APPROVAL') {
  const queries = [];
  const customerDetailsLookups = [];
  const kycUploadCalls = [];
  const kycAuditEvents = [];
  const auditLogs = [];
  const logMessages = [];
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
    uploadKycDocuments: async (...args) => {
      kycUploadCalls.push(args);
      return { status: true };
    },
    getCustomerDetails: async (...args) => {
      customerDetailsLookups.push(args);
      return {
        status: true,
        data: { profile: { account_status: accountStatus } },
      };
    },
  };
  service.sasaPayKyc = {
    recordKycJobEvent: async (...args) => { kycAuditEvents.push(args); },
  };
  service.writeAuditLog = async (...args) => { auditLogs.push(args); };
  service.logger = { log: (...args) => logMessages.push(args), warn: () => {} };

  return { queries, customerDetailsLookups, kycUploadCalls, kycAuditEvents, auditLogs, logMessages, service };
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

function createOtpConfirmationService(sasaPaySubmission) {
  const enqueuedJobs = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT sasapay_account_number FROM customer_applications')) {
        return { sasapay_account_number: null };
      }
      if (sql.includes("application_type = 'sasapay_kyc'")) {
        return sasaPaySubmission;
      }
      throw new Error(`Unexpected queryOne SQL: ${sql}`);
    },
    query: async () => ({ rows: [] }),
  };
  service.jobService = {
    enqueue: async (...args) => {
      enqueuedJobs.push(args);
      return 'legacy-kyc-job-uuid';
    },
  };
  service.writeAuditLog = async () => {};
  service.logger = { log: () => {}, warn: () => {} };

  return { enqueuedJobs, service };
}

test('legacy passport KYC image transfer requires front and selfie but not back', async () => {
  const downloads = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.config = { get: () => false };
  service.astppImagesBaseUrl = 'https://images.example.test';
  service.logger = { log: () => {}, warn: () => {} };
  service.db = {
    query: async (sql) => {
      if (sql.includes('SELECT cad.id::text AS submission_id')) return { rows: [] };
      if (sql.includes('SELECT cad.id::text AS submission_id, cad.sasapay_submission_status')) {
        return { rows: [] };
      }
      return {
        rows: [{
          pg_application_id: 7,
          astpp_application_id: 710001,
          application_type: 'wallet_kyc',
          identity_document_type: 'PASSPORT',
          doc_front_url: 'passport-front.jpg',
          doc_back_url: null,
          passport_photo_url: 'selfie.jpg',
          images: [],
        }],
      };
    },
  };
  service.downloadIfMissing = async (url) => { downloads.push(url); };

  const temporaryDirectory = path.join(os.tmpdir(), 'kyc_987654321_710001');
  try {
    const result = await service.step2_FetchKycImagesViaHttp(
      { customerId: 987654321, astppId: 103995, applicationId: null },
      { step: 'fetch_images' },
    );

    assert.deepEqual(result.images.requiredDocuments, ['document_front', 'selfie']);
    assert.ok(result.images.front);
    assert.equal(result.images.back, undefined);
    assert.ok(result.images.selfie);
    assert.equal(downloads.length, 2);
    assert.ok(downloads.every((url) => !url.includes('passport-back')));
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('OTP confirmation defers SasaPay images to the dedicated submission upload job', async () => {
  const { enqueuedJobs, service } = createOtpConfirmationService({ id: 26749 });

  await service.confirmOtpAndCreateWallet({
    customerId: 10,
    astppId: 836,
    applicationId: 1,
    requestId: 'request-1',
    providerConfirmation: {
      status: true,
      message: 'Confirmed',
      data: {
        accountNumber: 'account-1',
        accountStatus: 'AWAITING_KYC_UPLOAD',
      },
    },
  });

  assert.deepEqual(enqueuedJobs, []);
});

test('OTP confirmation keeps the legacy KYC upload job when no SasaPay submission exists', async () => {
  const { enqueuedJobs, service } = createOtpConfirmationService(null);

  await service.confirmOtpAndCreateWallet({
    customerId: 10,
    astppId: 836,
    applicationId: 1,
    requestId: 'request-1',
    providerConfirmation: {
      status: true,
      message: 'Confirmed',
      data: {
        accountNumber: 'account-1',
        accountStatus: 'AWAITING_KYC_UPLOAD',
      },
    },
  });

  assert.equal(enqueuedJobs.length, 1);
  assert.equal(enqueuedJobs[0][0], 'sasapay_waas_kyc_upload');
});

test('does not fall back to ASTPP images when a SasaPay KYC submission exists', async () => {
  const queries = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.config = { get: () => true };
  service.logger = { log: () => {}, warn: () => {} };
  service.db = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('AND $2::boolean')) return { rows: [] };
      if (sql.includes('SELECT cad.id::text AS submission_id, cad.sasapay_submission_status')) {
        return {
          rows: [{
            submission_id: '26749',
            sasapay_submission_status: 'awaiting_documents',
          }],
        };
      }
      return { rows: [] };
    },
  };

  await assert.rejects(
    service.step2_FetchKycImagesViaHttp(
      { customerId: 10, astppId: 836, applicationId: null },
      { step: 'fetch_images' },
    ),
    /ASTPP KYC image fallback is not allowed when a SasaPay submission exists/,
  );

  assert.equal(queries.some(({ sql }) =>
    sql.includes("cad.application_type IN ('wallet_kyc', 'primary_kyc')"),
  ), false);
});

test('logs the SasaPay image lookup SQL and PostgreSQL error location without parameters', async () => {
  const databaseError = Object.assign(new Error('inconsistent types deduced for parameter $1'), {
    code: '42P08',
    position: '456',
  });
  const errorLogs = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.config = { get: () => true };
  service.logger = {
    log: () => {},
    error: (message) => errorLogs.push(message),
  };
  service.db = {
    query: async () => { throw databaseError; },
  };

  await assert.rejects(
    service.step2_FetchKycImagesViaHttp(
      { customerId: 10, astppId: 836, applicationId: 1, submissionId: '26749' },
      { step: 'fetch_images' },
    ),
    (error) => error === databaseError,
  );

  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /STEP 2 SasaPay image lookup/);
  assert.match(errorLogs[0], /"code":"42P08"/);
  assert.match(errorLogs[0], /"position":"456"/);
  assert.match(errorLogs[0], /"sql":"SELECT cad\.id::text AS submission_id/);
  assert.equal(errorLogs[0].includes('26749'), false);
});

test('logs the exact SasaPay image files the worker cannot access', async () => {
  const filenames = {
    document_front: `${randomUUID()}.jpg`,
    document_back: `${randomUUID()}.jpg`,
    selfie: `${randomUUID()}.jpg`,
  };
  const errorLogs = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.config = { get: () => true };
  service.logger = {
    log: () => {},
    error: (message) => errorLogs.push(message),
  };
  service.db = {
    query: async () => ({
      rows: [{
        submission_id: '26749',
        customer_application_id: 1,
        required_documents: ['document_front', 'document_back', 'selfie'],
        images: Object.entries(filenames).map(([type, filename]) => ({ type, filename })),
      }],
    }),
  };

  await assert.rejects(
    service.step2_FetchKycImagesViaHttp(
      { customerId: 10, astppId: 836, applicationId: 1, submissionId: '26749' },
      { step: 'fetch_images' },
    ),
    /Required images for SasaPay submission 26749 are unavailable/,
  );

  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /ENOENT/);
  for (const filename of Object.values(filenames)) {
    assert.ok(errorLogs[0].includes(filename));
  }
});

test('does not combine wallet images with primary KYC images for SasaPay transfer', async () => {
  const downloads = [];
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.config = { get: () => false };
  service.astppImagesBaseUrl = 'https://images.example.test';
  service.logger = { log: () => {}, warn: () => {} };
  service.db = {
    query: async (sql) => {
      if (sql.includes('AND $2::boolean')) return { rows: [] };
      if (sql.includes("cad.application_type = 'sasapay_kyc'")) return { rows: [] };
      return {
        rows: [
          {
            pg_application_id: 7,
            astpp_application_id: 710001,
            application_type: 'wallet_kyc',
            identity_document_type: 'NATIONAL_ID',
            doc_front_url: 'wallet-front.jpg',
            doc_back_url: 'wallet-back.jpg',
            passport_photo_url: null,
            images: [],
          },
          {
            pg_application_id: 7,
            astpp_application_id: 710001,
            application_type: 'primary_kyc',
            identity_document_type: 'NATIONAL_ID',
            doc_front_url: 'primary-front.jpg',
            doc_back_url: 'primary-back.jpg',
            passport_photo_url: 'primary-selfie.jpg',
            images: [],
          },
        ],
      };
    },
  };
  service.downloadIfMissing = async (url) => { downloads.push(url); };

  await assert.rejects(
    service.step2_FetchKycImagesViaHttp(
      { customerId: 10, astppId: 836, applicationId: null },
      { step: 'fetch_images' },
    ),
    /Missing required KYC images for customer 10: selfie/,
  );
  assert.equal(downloads.length, 0);
});

test('legacy KYC upload moves the SasaPay account to awaiting approval', async () => {
  const {
    queries,
    customerDetailsLookups,
    kycAuditEvents,
    auditLogs,
    logMessages,
    service,
  } = createService();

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
  assert.match(kycStatusUpdate.sql, /WHEN 'ACTIVE' THEN 'approved'/);
  assert.match(kycStatusUpdate.sql, /WHEN 'AWAITING_KYC_UPLOAD' THEN 'requires_kyc_upload'/);
  assert.match(kycStatusUpdate.sql, /WHEN 'AWAITING_APPROVAL' THEN 'pending'/);
  assert.equal(queries.filter(({ sql }) => sql.includes('UPDATE customer_applications')).length, 1);
  const completionAudit = auditLogs.find(([, eventType]) =>
    eventType === 'SASAPAY_KYC_UPLOAD_COMPLETED',
  );
  assert.equal(completionAudit[2].accountStatus, 'AWAITING_APPROVAL');
  assert.equal(completionAudit[2].localWalletStatus, 'active');
  assert.ok(logMessages.some(([message]) =>
    message.includes('local wallet is active; SasaPay account status is AWAITING_APPROVAL'),
  ));
  assert.deepEqual(kycAuditEvents.map(([, eventType]) => eventType), [
    'psp_upload_started',
    'psp_upload_succeeded',
  ]);
  assert.equal(kycAuditEvents[1][4].metadata.accountStatus, 'AWAITING_APPROVAL');
  assert.deepEqual(kycAuditEvents[1][4].uploadedDocuments, [
    'document_front',
    'document_back',
    'selfie',
  ]);
});

test('legacy KYC upload flags the application when SasaPay still requires KYC documents', async () => {
  const { queries, service } = createService('AWAITING_KYC_UPLOAD');

  await service.step3_UploadKycToSasaPay(
    { customerId: 916 },
    makeState(undefined),
  );

  const applicationUpdate = queries.find(({ sql }) =>
    sql.includes('UPDATE customer_applications') && sql.includes('kyc_status = CASE'),
  );
  assert.ok(applicationUpdate);
  assert.match(applicationUpdate.sql, /WHEN 'AWAITING_KYC_UPLOAD' THEN 'requires_kyc_upload'/);
  assert.deepEqual(applicationUpdate.params, ['AWAITING_KYC_UPLOAD', 916, '2130019']);
});

test('submission KYC upload moves the parent SasaPay account to awaiting approval', async () => {
  const { queries, customerDetailsLookups, kycUploadCalls, kycAuditEvents, service } = createService();

  await service.step3_UploadKycToSasaPay(
    { customerId: 916, applicationId: 42 },
    makeState('submission-1'),
    'job-uuid-1',
    'sasapay_kyc_submission_upload',
  );

  assert.deepEqual(kycUploadCalls[0][4], {
    customerId: 916,
    applicationId: 42,
    submissionId: 'submission-1',
    jobUuid: 'job-uuid-1',
    jobType: 'sasapay_kyc_submission_upload',
    documentTypes: ['document_front', 'document_back', 'selfie'],
  });

  const accountUpdate = queries.find(({ sql }) =>
    sql.includes('UPDATE customer_applications') && sql.includes('sasapay_account_status = $1::varchar'),
  );
  assert.ok(accountUpdate);
  assert.match(accountUpdate.sql, /kyc_status = CASE \$1::varchar/);
  assert.deepEqual(accountUpdate.params, ['AWAITING_APPROVAL', 916, '2130019']);
  assert.deepEqual(customerDetailsLookups, [['2130019', '254']]);
  assert.deepEqual(kycAuditEvents.map(([, eventType]) => eventType), [
    'psp_upload_started',
    'psp_upload_succeeded',
  ]);
});

test('reconciles account status after the KYC upload request times out', async () => {
  const { queries, customerDetailsLookups, service } = createService();
  const timeoutError = Object.assign(new Error('timeout of 300000ms exceeded'), {
    code: 'ECONNABORTED',
  });
  service.sasapayWaas.uploadKycDocuments = async (...args) => {
    args[5]();
    throw timeoutError;
  };
  service.sasapayWaas.getCustomerDetails = async (...args) => {
    customerDetailsLookups.push(args);
    return {
      status: true,
      responseCode: '0',
      message: 'Client profile',
      data: { profile: { account_status: 'REJECTED' } },
    };
  };

  await assert.rejects(
    service.step3_UploadKycToSasaPay(
      { customerId: 916, applicationId: 42 },
      makeState('submission-1'),
      'job-uuid-1',
      'sasapay_kyc_submission_upload',
    ),
    (error) => error === timeoutError,
  );

  const statusUpdate = queries.find(({ sql }) =>
    sql.includes('UPDATE customer_applications') && sql.includes('sasapay_account_status = $1::varchar'),
  );
  assert.ok(statusUpdate);
  assert.match(statusUpdate.sql, /WHEN 'REJECTED' THEN 'pending'/);
  assert.deepEqual(statusUpdate.params, ['REJECTED', 916, '2130019']);
  assert.deepEqual(customerDetailsLookups, [['2130019', '254']]);
});

test('does not reconcile account status when the KYC upload request never starts', async () => {
  const { queries, customerDetailsLookups, service } = createService();
  service.sasapayWaas.uploadKycDocuments = async () => {
    throw new Error('SasaPay authentication failed before KYC request');
  };

  await assert.rejects(
    service.step3_UploadKycToSasaPay(
      { customerId: 916, applicationId: 42 },
      makeState('submission-1'),
      'job-uuid-1',
      'sasapay_kyc_submission_upload',
    ),
    /SasaPay authentication failed before KYC request/,
  );

  assert.equal(queries.some(({ sql }) => sql.includes('sasapay_account_status = $1::varchar')), false);
  assert.deepEqual(customerDetailsLookups, []);
});

test('does not reconcile legacy KYC uploads without a SasaPay submission ID', async () => {
  const { queries, customerDetailsLookups, service } = createService();
  service.sasapayWaas.uploadKycDocuments = async (...args) => {
    args[5]();
    throw new Error('timeout of 300000ms exceeded');
  };

  await assert.rejects(
    service.step3_UploadKycToSasaPay(
      { customerId: 916 },
      makeState(undefined),
      'job-uuid-1',
    ),
    /timeout of 300000ms exceeded/,
  );

  assert.equal(queries.some(({ sql }) => sql.includes('sasapay_account_status = $1::varchar')), false);
  assert.deepEqual(customerDetailsLookups, []);
});

test('logs the status-update SQL and PostgreSQL position when the KYC upload update fails', async () => {
  const { service } = createService();
  const databaseError = Object.assign(new Error('inconsistent types deduced for parameter $1'), {
    code: '42P08',
    position: '78',
  });
  const errorLogs = [];
  service.logger.error = (message) => errorLogs.push(message);
  const query = service.db.query;
  service.db.query = async (sql, params) => {
    if (sql.includes('SET sasapay_account_status')) throw databaseError;
    return query(sql, params);
  };

  await assert.rejects(
    service.step3_UploadKycToSasaPay(
      { customerId: 916, applicationId: 42 },
      makeState('submission-1'),
      'job-uuid-1',
      'sasapay_kyc_submission_upload',
    ),
    (error) => error === databaseError,
  );

  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /STEP 3 SasaPay account status update/);
  assert.match(errorLogs[0], /"code":"42P08"/);
  assert.match(errorLogs[0], /"position":"78"/);
  assert.match(errorLogs[0], /sasapay_account_status = \$1::varchar/);
});

test('failed SasaPay upload appends a failure event with response details', async () => {
  const { kycAuditEvents, service } = createService();
  service.sasapayWaas.uploadKycDocuments = async () => ({
    status: false,
    responseCode: 'UPLOAD_REJECTED',
    message: 'Document rejected',
  });

  await assert.rejects(
    service.step3_UploadKycToSasaPay(
      { customerId: 916 },
      makeState(undefined),
      'job-uuid',
    ),
    /SasaPay KYC upload failed: Document rejected/,
  );

  assert.deepEqual(kycAuditEvents.map(([, eventType]) => eventType), [
    'psp_upload_started',
    'psp_upload_failed',
  ]);
  assert.equal(kycAuditEvents[1][4].metadata.failureStage, 'upload');
  assert.equal(kycAuditEvents[1][4].metadata.uploadResponseCode, 'UPLOAD_REJECTED');
  assert.equal(kycAuditEvents[1][4].metadata.uploadResponseMessage, 'Document rejected');
});
