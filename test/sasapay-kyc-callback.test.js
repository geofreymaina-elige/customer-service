'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { SasaPayKycService } = require('../dist/src/modules/onboarding/services/sasapay-kyc.service.js');
const { OnboardingController } = require('../dist/src/modules/onboarding/controllers/onboarding.controller.js');

test('SasaPay rejection callback moves the customer application to pending admin review', async () => {
  const updates = [];
  const controller = Object.create(OnboardingController.prototype);
  controller.verifySasaPayCallback = () => {};
  controller.logger = { log: () => {} };
  controller.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customer_applications')) return { id: 21, customer_id: 8 };
      if (sql.includes('FROM customers')) return null;
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      updates.push({ sql, params });
      return sql.includes('INSERT INTO sasapay_kyc_callback_receipts')
        ? { rows: [{ id: 45 }] }
        : { rows: [] };
    },
  };
  controller.sasaPayKyc = {
    recordCallbackEvent: async () => ({ processed: true, submissionId: null }),
  };

  await controller.handleSasaPayCallback(
    {
      account_number: '1881181',
      account_status: 'REJECTED',
      payment_reference: 'request-1',
    },
    { socket: {}, ip: '127.0.0.1' },
  );

  const applicationUpdate = updates.find(({ sql }) => sql.includes('UPDATE customer_applications'));
  assert.ok(applicationUpdate.sql.includes("kyc_status = CASE WHEN $1 = 'REJECTED' THEN 'pending'"));
  assert.deepEqual(applicationUpdate.params, ['REJECTED', 21, null]);
  assert.ok(updates.some(({ sql }) => sql.includes('INSERT INTO sasapay_kyc_callback_receipts')));
});

test('SasaPay rejection callback does not notify the customer before admin review', async () => {
  let customerNotifications = 0;
  const controller = Object.create(OnboardingController.prototype);
  controller.verifySasaPayCallback = () => {};
  controller.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customer_applications')) return { id: 21, customer_id: 8 };
      if (sql.includes('FROM customers')) {
        return { astpp_id: 31553, phone_number: '254700000000', email: 'customer@example.com' };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async () => ({ rows: [] }),
  };
  controller.sasaPayKyc = {
    recordCallbackEvent: async () => ({ processed: true, submissionId: 34 }),
  };
  controller.notifications = {
    sendNotification: async () => { customerNotifications += 1; },
    sendWalletOnboardingNotification: async () => { customerNotifications += 1; },
  };
  controller.logger = { log: () => {} };

  await controller.handleSasaPayCallback(
    { account_number: '1881181', account_status: 'REJECTED' },
    { socket: {}, ip: '127.0.0.1' },
  );

  assert.equal(customerNotifications, 0);
});

test('SasaPay rejection is recorded for admin review without requesting customer documents', async () => {
  const events = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customer_applications')) return { id: 21 };
      if (sql.includes('FROM customer_applicant_details')) return { id: 34 };
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql) => {
      events.push(sql);
      return { rows: [] };
    },
  };
  service.sasaPayLogger = { logCallback: () => {} };
  service.logSubmissionEvent = async (eventName) => events.push(eventName);
  service.ensureSystemCase = async () => {
    throw new Error('SasaPay rejection must wait for an admin document decision');
  };

  const result = await service.recordCallbackEvent(
    8,
    'REJECTED',
    'Image is unclear',
    {},
    'request-1',
  );

  assert.equal(result.submissionId, 34);
  assert.ok(events[0].includes("sasapay_submission_status = $1"));
  assert.ok(events[0].includes("review_status = CASE WHEN $1 = 'psp_rejected' THEN 'pending'"));
  assert.ok(events.includes('psp_rejected'));
});

test('KYC job submission is recorded in the SasaPay submission history', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  const inserts = [];
  service.db = {
    queryOne: async () => ({
      id: 21,
      applicant_detail_id: 34,
      sasapay_request_id: 'request-1',
      sasapay_account_number: '2130019',
      sasapay_account_status: 'AWAITING_KYC_UPLOAD',
    }),
    query: async (sql, params) => {
      inserts.push({ sql, params });
      return { rows: [] };
    },
  };

  await service.recordKycJobSubmission(8, 'job-uuid', '34', {
    jobType: 'sasapay_waas_kyc_upload',
    attempts: 2,
    maxAttempts: 5,
    astppId: 4352,
  });
  await service.recordKycJobSubmission(8, 'job-retry-uuid', '34', {
    jobType: 'sasapay_waas_kyc_upload',
    attempts: 3,
    maxAttempts: 5,
    astppId: 4352,
  });

  assert.equal(inserts.length, 2);
  assert.ok(inserts.every(({ sql }) => sql.includes('INSERT INTO sasapay_kyc_submission_log')));
  assert.equal(inserts.some(({ sql }) => sql.includes('UPDATE sasapay_kyc_submission_log')), false);
  assert.deepEqual(inserts[0].params.slice(0, 6), [21, 34, 'queued_for_psp', 'job_worker', null, 'request-1']);
  assert.deepEqual(JSON.parse(inserts[0].params[13]), {
    attempts: 2,
    maxAttempts: 5,
    astppId: 4352,
    jobType: 'sasapay_waas_kyc_upload',
    jobUuid: 'job-uuid',
    submissionId: '34',
    accountNumber: '2130019',
    accountStatus: 'AWAITING_KYC_UPLOAD',
  });
  assert.equal(JSON.parse(inserts[1].params[13]).jobUuid, 'job-retry-uuid');
  assert.equal(JSON.parse(inserts[1].params[13]).attempts, 3);
});

test('KYC upload timeline events append separate rows with their actual event types', async () => {
  const inserts = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.db = {
    queryOne: async () => ({
      id: 21,
      applicant_detail_id: 34,
      sasapay_request_id: 'request-1',
      sasapay_account_number: '2130019',
      sasapay_account_status: 'AWAITING_KYC_UPLOAD',
    }),
    query: async (sql, params) => {
      inserts.push({ sql, params });
      return { rows: [] };
    },
  };

  await service.recordKycJobEvent(8, 'psp_upload_started', 'job-uuid', '34');
  await service.recordKycJobEvent(8, 'psp_upload_succeeded', 'job-uuid', '34');

  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts.map(({ params }) => params[2]), [
    'psp_upload_started',
    'psp_upload_succeeded',
  ]);
  assert.ok(inserts.every(({ sql }) => sql.includes('INSERT INTO sasapay_kyc_submission_log')));
});

test('customer image upload creates a missing SasaPay KYC submission from the active policy', async () => {
  const queries = [];
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'sasapay-kyc-upload-'));
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.imageRoot = tempDirectory;
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.ensureEnabled = () => {};
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    astpp_id: 31553,
    identity_document_type: 'national_id',
    name: 'Test Customer',
    identity_document_number: '12345678',
    issuing_country: 'KEN',
    images: [],
  });
  service.logSubmissionEvent = async () => {};
  service.sasaPayLogger = { logImageUpload: () => {} };
  service.getCurrentStatus = async () => ({
    submissionId: 34,
    status: 'awaiting_documents',
    requiredDocuments: ['document_back', 'selfie'],
  });
  service.db = {
    queryOne: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('accepted_mime_types')) {
        return queries.filter(({ sql: query }) => query.includes('accepted_mime_types')).length === 1
          ? null
          : {
            id: 34,
            customer_application_id: 21,
            required_documents: ['document_front', 'document_back'],
            sasapay_submission_status: 'awaiting_documents',
            images: [],
            matched_policy_id: 5,
            accepted_mime_types: ['image/jpeg'],
            max_file_size_bytes: 1024,
          };
      }
      if (sql.includes('SELECT id, sasapay_submission_status')) return null;
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back'] };
      }
      if (sql.includes("sasapay_submission_status = 'psp_approved'")) return null;
      if (sql.includes('sasapay_submission_status IN')) return null;
      if (sql.includes('INSERT INTO customer_applicant_details')) return { id: 34 };
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };

  try {
    const result = await service.uploadImages(8, [{
      fieldname: 'document_front',
      originalname: 'front.jpg',
      mimetype: 'image/jpeg',
      size: 3,
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
    }]);

    const insert = queries.find(({ sql }) => sql.includes('INSERT INTO customer_applicant_details'));
    assert.ok(insert);
    assert.match(insert.sql, /ON CONFLICT \(customer_application_id, application_type\) DO NOTHING/);
    assert.equal(insert.params[0], 21);
    assert.equal(insert.params[1], 8);
    assert.equal(insert.params[2], 31553);
    assert.deepEqual(insert.params[13], ['document_front', 'document_back', 'selfie']);
    assert.deepEqual(result.uploadedDocuments, ['document_front']);
    assert.equal(result.submission.submissionId, 34);
  } finally {
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('customer upload bootstrap does not reopen an existing non-uploadable submission', async () => {
  const queries = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      queries.push(sql);
      if (sql.includes('SELECT id, sasapay_submission_status')) {
        return { id: 34, sasapay_submission_status: 'psp_rejected' };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({ id: 21 });

  const result = await service.ensureSystemCase(
    8,
    'Customer initiated SasaPay KYC document upload.',
    true,
    true,
  );

  assert.equal(result, null);
  assert.equal(queries.length, 1);
});

test('SasaPay rejection reopens a replacement request even after a prior approved submission', async () => {
  const queries = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      queries.push(sql);
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back'] };
      }
      if (sql.includes("sasapay_submission_status = 'psp_approved'")) return { id: 34 };
      if (sql.includes('sasapay_submission_status IN')) return null;
      if (sql.includes('INSERT INTO customer_applicant_details')) return { id: 34 };
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    astpp_id: 31553,
    identity_document_type: 'national_id',
    images: [],
  });
  service.logSubmissionEvent = async () => {};

  const submissionId = await service.ensureSystemCase(
    8,
    'SasaPay rejected existing KYC images.',
    true,
  );

  assert.equal(submissionId, 34);
  assert.ok(queries.some((sql) => sql.includes('sasapay_submission_status IN')));
  const reopenQuery = queries.find((sql) => sql.includes('INSERT INTO customer_applicant_details'));
  assert.ok(reopenQuery.includes("sasapay_submission_status = 'awaiting_documents'"));
  assert.ok(reopenQuery.includes("images = '[]'::jsonb"));
});

test('admin document decision activates the SasaPay upload request', async () => {
  const updates = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT sasapay_account_number')) return { sasapay_account_number: '1881181' };
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back'] };
      }
      if (sql.includes("sasapay_submission_status = 'psp_approved'")) return null;
      if (sql.includes('sasapay_submission_status IN')) return null;
      if (sql.includes('INSERT INTO customer_applicant_details')) return { id: 34 };
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      updates.push({ sql, params });
      return { rows: [] };
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    astpp_id: 31553,
    identity_document_type: 'national_id',
    images: [],
  });
  service.logSubmissionEvent = async () => {};
  service.getCurrentStatus = async () => ({
    submissionId: 34,
    status: 'awaiting_documents',
    requiredDocuments: ['document_front', 'document_back', 'selfie'],
  });

  const status = await service.requestReplacementDocuments(
    8,
    'admin-1',
    'SasaPay rejected the previous images.',
  );

  assert.equal(status.status, 'awaiting_documents');
  assert.deepEqual(status.requiredDocuments, ['document_front', 'document_back', 'selfie']);
  assert.ok(updates.some(({ sql }) => sql.includes("review_decision = 'rejected'")));
});
