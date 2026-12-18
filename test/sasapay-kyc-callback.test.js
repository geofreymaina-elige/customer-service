'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BadRequestException, ConflictException } = require('@nestjs/common');
const { PATH_METADATA } = require('@nestjs/common/constants');
const { test } = require('node:test');
const { GlobalExceptionFilter } = require('../dist/src/core/errors/global-exception.filter.js');
const { SasaPayKycService } = require('../dist/src/modules/onboarding/services/sasapay-kyc.service.js');
const { SasaPayKycController } = require('../dist/src/modules/onboarding/controllers/sasapay-kyc.controller.js');
const { WaasOnboardingJobService } = require('../dist/src/modules/onboarding/services/waas-onboarding-job.service.js');
const { OnboardingController } = require('../dist/src/modules/onboarding/controllers/onboarding.controller.js');

test('current KYC submission route is available at current and legacy status paths', () => {
  assert.deepEqual(
    Reflect.getMetadata(PATH_METADATA, SasaPayKycController.prototype.getCurrentSubmission),
    ['submissions/status', 'submissions/current'],
  );
});

test('KYC upload accepts document_type and both compatibility aliases', async () => {
  const received = [];
  const controller = Object.create(SasaPayKycController.prototype);
  controller.sasaPayKyc = {
    uploadImages: async (...args) => {
      received.push(args);
      return { uploadedDocuments: ['document_front'] };
    },
  };

  await controller.uploadImages(
    { id: 8 },
    { body: { document_type: 'passport', documentType: 'national_id', type: 'alien_id' } },
    [{ fieldname: 'document_front' }],
  );
  await controller.uploadImages(
    { id: 8 },
    { body: { documentType: 'national_id', type: 'alien_id' } },
    [{ fieldname: 'document_front' }],
  );
  await controller.uploadImages(
    { id: 8 },
    { body: { type: 'alien_id' } },
    [{ fieldname: 'document_front' }],
  );

  assert.deepEqual(received.map(([customerId, documentType]) => [customerId, documentType]), [
    [8, 'passport'],
    [8, 'national_id'],
    [8, 'alien_id'],
  ]);
});

test('KYC job event lookup logs its SQL and PostgreSQL error context', async () => {
  const databaseError = Object.assign(new Error('inconsistent types deduced for parameter $1'), {
    code: '42P08',
    position: '123',
  });
  const loggedErrors = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.db = {
    queryOne: async () => { throw databaseError; },
  };
  service.sasaPayLogger = {
    logError: (...args) => loggedErrors.push(args),
  };

  await assert.rejects(
    service.recordKycJobSubmission(10, 'job-uuid', '26749'),
    (error) => error === databaseError,
  );

  assert.equal(loggedErrors.length, 1);
  assert.equal(loggedErrors[0][0], 'KYC_JOB_EVENT_APPLICATION_LOOKUP');
  assert.equal(loggedErrors[0][1], databaseError);
  assert.equal(loggedErrors[0][2].jobUuid, 'job-uuid');
  assert.match(loggedErrors[0][2].sql, /WHERE ca\.customer_id = \$1/);
  assert.equal(loggedErrors[0][2].sql.includes('26749'), false);
});

test('duplicate KYC image upload returns the standard success data shape', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.detectMimeType = () => 'image/jpeg';
  let ensureSystemCaseCalls = 0;
  service.ensureSystemCase = async () => {
    ensureSystemCaseCalls += 1;
    return 'submission-1';
  };
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM document_policies')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 20971520 };
      }
      if (sql.includes('FROM customer_applicant_details')) {
        return {
          kyc_status: 'pending',
          sasapay_submission_status: 'submitted_for_review',
          identity_document_type: 'NATIONAL_ID',
          id: 'submission-1',
          customer_application_id: 21,
          images: [
            { type: 'document_front' },
            { type: 'document_back' },
            { type: 'selfie' },
          ],
          matched_policy_id: 5,
          accepted_mime_types: ['image/jpeg'],
          max_file_size_bytes: 20971520,
        };
      }
      throw new Error('Unexpected query');
    },
  };

  const result = await service.uploadImages(8, 'national_id', [{
    fieldname: 'document_front',
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  }, {
    fieldname: 'document_back',
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  }, {
    fieldname: 'selfie',
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  }]);

  assert.equal(result.code, 'KYC_IMAGE_ALREADY_UPLOADED');
  assert.equal(result.message, 'This image has already been uploaded.');
  assert.deepEqual(result.errors, []);
  assert.equal('uploadedDocuments' in result, false);
  assert.equal('submission' in result, false);
  assert.equal(ensureSystemCaseCalls, 0);
});

test('replaces every image when a complete KYC document set is resubmitted', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'kyc-mixed-duplicate-upload-test-'));
  const updates = [];
  const submittedForReview = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.detectMimeType = () => 'image/jpeg';
  service.imageRoot = tempDirectory;
  service.ensureSystemCase = async () => 'submission-1';
  service.getCurrentStatus = async () => ({
    submissionId: 'submission-1',
    requiredDocuments: [],
  });
  service.submitForReview = async (customerId, submissionId) => {
    submittedForReview.push({ customerId, submissionId });
  };
  service.logSubmissionEvent = async () => {};
  service.sasaPayLogger = {
    logIncomingImageUpload: () => {},
    logImageUpload: () => {},
  };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT accepted_mime_types, max_file_size_bytes')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 20971520 };
      }
      if (sql.includes('SELECT ca.kyc_status, cad.sasapay_submission_status, cad.images')) {
        return {
          kyc_status: 'rejected',
          sasapay_submission_status: 'awaiting_documents',
          identity_document_type: 'NATIONAL_ID',
          images: [{ type: 'document_front' }, { type: 'selfie' }],
        };
      }
      if (sql.includes('SELECT cad.id, cad.customer_application_id')) {
        return {
          id: 'submission-1',
          customer_application_id: 21,
          required_documents: ['document_front', 'document_back', 'selfie'],
          sasapay_submission_status: 'awaiting_documents',
          images: [{ type: 'document_front' }, { type: 'selfie' }],
          matched_policy_id: 5,
          accepted_mime_types: ['image/jpeg'],
          max_file_size_bytes: 20971520,
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    transaction: async (callback) => callback({
      query: async (sql, params) => {
        if (sql.includes('FOR UPDATE')) {
          return {
            rows: [{
              kyc_status: 'rejected',
              sasapay_submission_status: 'awaiting_documents',
              images: [{ type: 'document_front' }, { type: 'selfie' }],
            }],
          };
        }
        updates.push({ sql, params });
        return { rows: [] };
      },
    }),
  };

  const image = (fieldname) => ({
    fieldname,
    originalname: `${fieldname}.jpg`,
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  });

  try {
    const result = await service.uploadImages(10, 'national_id', [
      image('document_front'),
      image('document_back'),
      image('selfie'),
    ]);

    const imageUpdate = updates.find(({ sql }) => sql.includes('SET images ='));
    assert.ok(imageUpdate);
    assert.deepEqual(
      JSON.parse(imageUpdate.params[0]).map(({ type }) => type),
      ['document_front', 'document_back', 'selfie'],
    );
    assert.deepEqual(result.uploadedDocuments, ['document_front', 'document_back', 'selfie']);
    assert.deepEqual(submittedForReview, [{ customerId: 10, submissionId: 'submission-1' }]);
  } finally {
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('customer upload preparation does not reopen a submission already in review', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  const updates = [];
  service.config = { get: () => true };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    astpp_id: 836,
    identity_document_type: 'NATIONAL_ID',
  });
  service.db = {
    queryOne: async () => ({
      id: 5,
      version: 1,
      required_documents: ['document_front', 'selfie'],
    }),
    transaction: async (callback) => callback({
      query: async (sql) => {
        if (sql.includes('FROM customer_applications')) {
          return { rows: [{ id: 21, kyc_status: 'pending' }] };
        }
        if (sql.includes('FROM customer_applicant_details')) {
          return {
            rows: [{
              id: 34,
              sasapay_submission_status: 'submitted_for_review',
              identity_document_type: 'NATIONAL_ID',
              images: [{ type: 'document_front' }, { type: 'selfie' }],
            }],
          };
        }
        updates.push(sql);
        return { rows: [] };
      },
    }),
  };

  await assert.rejects(
    service.ensureSystemCase(
      8,
      'Customer initiated SasaPay KYC document upload.',
      true,
      true,
      'national_id',
    ),
    /already submitted for review/,
  );
  assert.deepEqual(updates, []);
});

test('KYC controller returns 201 for an already-uploaded image', async () => {
  const controller = Object.create(SasaPayKycController.prototype);
  controller.sasaPayKyc = {
    uploadImages: async () => ({
      code: 'KYC_IMAGE_ALREADY_UPLOADED',
      message: 'This image has already been uploaded.',
      errors: [],
    }),
  };
  let responseStatus;
  const response = { status: (status) => { responseStatus = status; } };

  const result = await controller.uploadImages(
    { id: 8 },
    { body: { document_type: 'national_id' } },
    [{ fieldname: 'document_front' }],
    response,
  );

  assert.equal(responseStatus, 201);
  assert.equal(result.success, true);
  assert.equal(result.code, 'KYC_IMAGE_ALREADY_UPLOADED');
  assert.equal(result.message, 'This image has already been uploaded.');
  assert.equal(result.data, null);
});

test('SasaPay rejection callback moves the customer application to pending admin review', async () => {
  const updates = [];
  const callbackOrder = [];
  const controller = Object.create(OnboardingController.prototype);
  controller.verifySasaPayCallback = () => { callbackOrder.push('verify'); };
  controller.logger = { log: () => {} };
  controller.sasaPayLogger = { logCallback: () => { callbackOrder.push('file-log'); } };
  controller.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customer_applications')) return { id: 21, customer_id: 8 };
      if (sql.includes('FROM customers')) return null;
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      callbackOrder.push('database');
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
  assert.equal(callbackOrder[0], 'file-log');
  assert.ok(callbackOrder.indexOf('verify') < callbackOrder.indexOf('database'));
});

test('SasaPay callback is file-logged before verification rejects it', async () => {
  const callbackOrder = [];
  const controller = Object.create(OnboardingController.prototype);
  controller.sasaPayLogger = { logCallback: () => { callbackOrder.push('file-log'); } };
  controller.verifySasaPayCallback = () => {
    callbackOrder.push('verify');
    throw new Error('Invalid callback signature.');
  };

  await assert.rejects(
    controller.handleSasaPayCallback(
      { account_number: '1881181', account_status: 'APPROVED' },
      { socket: {}, ip: '127.0.0.1' },
    ),
    /Invalid callback signature/,
  );

  assert.deepEqual(callbackOrder, ['file-log', 'verify']);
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
  controller.sasaPayLogger = { logCallback: () => {} };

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

test('approved SasaPay upload queue waits for a wallet matching the SasaPay account', async () => {
  const statements = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql) => {
        statements.push(sql);
        return { rows: [] };
      },
    }),
  };

  await service.enqueueApprovedSubmission();

  assert.equal(statements.length, 1);
  assert.match(statements[0], /ca\.sasapay_account_number IS NOT NULL/);
  assert.match(statements[0], /FROM customer_wallets cw/);
  assert.match(statements[0], /cw\.account_number = ca\.sasapay_account_number/);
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
  const loggedEvents = [];
  const submittedForReview = [];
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
  service.logSubmissionEvent = async (eventName, ...args) => {
    loggedEvents.push({ eventName, args });
  };
  service.sasaPayLogger = {
    logIncomingImageUpload: () => {},
    logImageUpload: () => {},
  };
  service.getCurrentStatus = async () => ({
    submissionId: 34,
    status: 'submitted_for_review',
    requiredDocuments: [],
  });
  service.submitForReview = async (customerId, submissionId) => {
    submittedForReview.push({ customerId, submissionId });
  };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT id, kyc_status')) {
          return { rows: [{ id: 21, kyc_status: 'manual_kyc_required' }] };
        }
        if (sql.includes('SELECT ca.kyc_status')) {
          return {
            rows: [{
              kyc_status: 'manual_kyc_required',
              sasapay_submission_status: 'awaiting_documents',
              images: [],
            }],
          };
        }
        if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO customer_applicant_details')) {
          return { rows: [{ id: 34 }] };
        }
        return { rows: [] };
      },
    }),
    queryOne: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('SELECT accepted_mime_types, max_file_size_bytes')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 1024 };
      }
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back'] };
      }
      if (sql.includes('SELECT ca.kyc_status, cad.sasapay_submission_status')) {
        return null;
      }
      if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
        return null;
      }
      if (sql.includes("sasapay_submission_status = 'psp_approved'")) return null;
      if (sql.includes('sasapay_submission_status IN')) return null;
      if (sql.includes('INSERT INTO customer_applicant_details')) return { id: 34 };
      if (sql.includes('SELECT cad.id, cad.customer_application_id')) {
        return {
          id: 34,
          customer_application_id: 21,
          required_documents: ['document_front', 'document_back', 'selfie'],
          sasapay_submission_status: 'awaiting_documents',
          images: [],
          matched_policy_id: 5,
          accepted_mime_types: ['image/jpeg'],
          max_file_size_bytes: 1024,
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };

  try {
    const result = await service.uploadImages(8, 'passport', [
      {
        fieldname: 'document_front',
        originalname: 'front.jpg',
        mimetype: 'image/jpeg',
        size: 3,
        buffer: Buffer.from([0xff, 0xd8, 0xff]),
      },
      {
        fieldname: 'selfie',
        originalname: 'selfie.jpg',
        mimetype: 'image/jpeg',
        size: 3,
        buffer: Buffer.from([0xff, 0xd8, 0xff]),
      },
    ]);

    const insert = queries.find(({ sql }) => sql.includes('INSERT INTO customer_applicant_details'));
    assert.ok(insert);
    assert.match(insert.sql, /INSERT INTO customer_applicant_details/);
    assert.equal(insert.params[0], 21);
    assert.equal(insert.params[1], 8);
    assert.equal(insert.params[2], 31553);
    assert.equal(insert.params[4], 'PASSPORT');
    assert.deepEqual(insert.params[13], ['document_front', 'selfie']);
    assert.deepEqual(result.uploadedDocuments, ['document_front', 'selfie']);
    assert.equal(result.submission.submissionId, 34);
    assert.deepEqual(submittedForReview, [{ customerId: 8, submissionId: 34 }]);
    assert.ok(loggedEvents.some(({ eventName }) => eventName === 'documents_uploaded'));
    assert.equal(loggedEvents.some(({ eventName }) => eventName === 'submitted_for_review'), false);
    assert.equal(queries.some(({ sql }) => sql.includes('INSERT INTO jobs')), false);
  } finally {
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('logs KYC upload errors with their message instead of logging successful review submission', async () => {
  const inserts = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.ensureEnabled = () => {};
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.detectMimeType = () => 'image/jpeg';
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.ensureSystemCase = async () => {
    throw new ConflictException({
      code: 'KYC_ALREADY_APPROVED',
      message: 'Your KYC application is already approved.',
      errors: ['No new KYC document images can be submitted after approval.'],
    });
  };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT accepted_mime_types, max_file_size_bytes')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 20971520 };
      }
      if (sql.includes('SELECT ca.kyc_status, cad.sasapay_submission_status')) {
        return {
          kyc_status: 'approved',
          sasapay_submission_status: 'awaiting_documents',
          images: [],
          identity_document_type: 'NATIONAL_ID',
        };
      }
      if (sql.includes('FROM customer_applications ca')) {
        return {
          id: 21,
          applicant_detail_id: 34,
          sasapay_submission_status: 'awaiting_documents',
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      inserts.push({ sql, params });
      return { rows: [] };
    },
  };

  const image = (fieldname) => ({
    fieldname,
    originalname: `${fieldname}.jpg`,
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  });

  await assert.rejects(
    service.uploadImages(8, 'national_id', [
      image('document_front'),
      image('document_back'),
      image('selfie'),
    ]),
    (error) => {
      const response = error.response || error.getResponse?.();
      assert.equal(response.code, 'KYC_ALREADY_APPROVED');
      return true;
    },
  );

  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].params[2], 'submission_failed');
  assert.deepEqual(JSON.parse(inserts[0].params[13]), {
    documentType: 'national_id',
    errorMessage: 'Your KYC application is already approved.',
    errorCode: 'KYC_ALREADY_APPROVED',
    httpStatus: 409,
  });
});

test('rejects incomplete National ID images before creating or saving a submission', async () => {
  let ensureSystemCaseCalls = 0;
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.detectMimeType = () => 'image/jpeg';
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.ensureSystemCase = async () => {
    ensureSystemCaseCalls += 1;
    return 'submission-1';
  };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT accepted_mime_types, max_file_size_bytes')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 20971520 };
      }
      if (sql.includes('SELECT ca.kyc_status, cad.sasapay_submission_status')) return null;
      if (sql.includes('FROM customer_applications ca')) return null;
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const image = (fieldname) => ({
    fieldname,
    originalname: `${fieldname}.jpg`,
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
  });

  await assert.rejects(
    service.uploadImages(10, 'national_id', [image('document_front'), image('selfie')]),
    /Missing required images: document_back/,
  );
  assert.equal(ensureSystemCaseCalls, 0);
});

test('does not complete an existing partial submission with only the missing image', async () => {
  let ensureSystemCaseCalls = 0;
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.maxUploadBytes = 20 * 1024 * 1024;
  service.detectMimeType = () => 'image/jpeg';
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.ensureSystemCase = async () => {
    ensureSystemCaseCalls += 1;
    return 'submission-1';
  };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT accepted_mime_types, max_file_size_bytes')) {
        return { accepted_mime_types: ['image/jpeg'], max_file_size_bytes: 20971520 };
      }
      if (sql.includes('SELECT ca.kyc_status, cad.sasapay_submission_status')) {
        return {
          kyc_status: 'rejected',
          sasapay_submission_status: 'awaiting_documents',
          identity_document_type: 'NATIONAL_ID',
          images: [{ type: 'document_front' }, { type: 'selfie' }],
        };
      }
      if (sql.includes('FROM customer_applications ca')) return null;
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  await assert.rejects(
    service.uploadImages(10, 'national_id', [{
      fieldname: 'document_back',
      originalname: 'document_back.jpg',
      mimetype: 'image/jpeg',
      size: 3,
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
    }]),
    /Missing required images: document_front, selfie/,
  );
  assert.equal(ensureSystemCaseCalls, 0);
});

test('customer upload bootstrap does not reopen an existing non-uploadable submission', async () => {
  const queries = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql) => {
        if (sql.includes('SELECT id, kyc_status')) {
          return { rows: [{ id: 21, kyc_status: 'manual_kyc_required' }] };
        }
        if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
          return { rows: [{ id: 34, sasapay_submission_status: 'approved_for_psp', identity_document_type: 'NATIONAL_ID', images: [] }] };
        }
        if (sql.includes('UPDATE customer_applicant_details')) {
          return { rows: [{ id: 34 }] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
    queryOne: async (sql) => {
      queries.push(sql);
      if (sql.includes('SELECT id, sasapay_submission_status')) {
        return { id: 34, sasapay_submission_status: 'psp_rejected' };
      }
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back'] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({ id: 21, identity_document_type: 'NATIONAL_ID' });

  await assert.rejects(
    service.ensureSystemCase(
      8,
      'Customer initiated SasaPay KYC document upload.',
      true,
      true,
    ),
    (error) => {
      const response = error.response || error.getResponse?.();
      assert.equal(response.code, 'KYC_SUBMISSION_STATE_LOCKED');
      assert.match(response.message, /awaiting PSP processing|not allowed/);
      return true;
    },
  );
});

test('rejects image uploads when the parent KYC application is processing', async () => {
  const queries = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('SELECT id, kyc_status, sasapay_account_status')) {
          return {
            rows: [{
              id: 21,
              kyc_status: 'processing',
              sasapay_account_status: null,
            }],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
    queryOne: async (sql) => {
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    identity_document_type: 'NATIONAL_ID',
  });

  await assert.rejects(
    service.ensureSystemCase(
      8,
      'Customer initiated SasaPay KYC document upload.',
      true,
      true,
      'national_id',
    ),
    (error) => {
      const response = error.response || error.getResponse?.();
      assert.equal(response.code, 'KYC_APPLICATION_PROCESSING');
      assert.match(response.message, /already being processed/);
      return true;
    },
  );
  assert.equal(queries.some((sql) => sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')), false);
});

test('selected passport type updates an awaiting submission without overwriting its document number', async () => {
  const updates = [];
  const loggedEvents = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql, params) => {
        if (sql.includes('SELECT id, kyc_status')) {
          return { rows: [{ id: 21, kyc_status: 'manual_kyc_required' }] };
        }
        if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
          return { rows: [{ id: 34, sasapay_submission_status: 'awaiting_documents', identity_document_type: 'SERVICE_CARD', images: [] }] };
        }
        if (sql.includes('UPDATE customer_applicant_details')) {
          updates.push({ sql, params });
          return { rows: [{ id: 34 }] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
    queryOne: async (sql, params) => {
      if (sql.includes('FROM document_policies')) {
        assert.deepEqual(params, ['passport']);
        return { id: 7, version: 2, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
        return {
          id: 34,
          sasapay_submission_status: 'awaiting_documents',
          identity_document_type: 'SERVICE_CARD',
          images: [],
        };
      }
      if (sql.includes('UPDATE customer_applicant_details')) {
        updates.push({ sql, params });
        return { id: 34 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    identity_document_type: 'SERVICE_CARD',
    images: [],
  });
  service.logSubmissionEvent = async (eventName, applicationId, submissionId, triggeredBy, data) => {
    loggedEvents.push({ eventName, applicationId, submissionId, triggeredBy, data });
  };

  const submissionId = await service.ensureSystemCase(
    8,
    'Customer selected passport for SasaPay KYC.',
    true,
    true,
    'passport',
  );

  assert.equal(submissionId, 34);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[0], 'PASSPORT');
  assert.deepEqual(updates[0].params[3], ['document_front', 'selfie']);
  assert.equal(updates[0].params[4], 34);
  assert.equal(/identity_document_number/.test(updates[0].sql), false);
  assert.equal(loggedEvents.length, 1);
  assert.equal(loggedEvents[0].eventName, 'documents_updated');
});

test('approved KYC application returns an informative early conflict', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    queryOne: async (sql) => {
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    transaction: async (callback) => callback({
      query: async (sql) => {
        if (sql.includes('SELECT id, kyc_status')) {
          return { rows: [{ id: 21, kyc_status: 'approved' }] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    identity_document_type: 'NATIONAL_ID',
  });

  await assert.rejects(
    service.ensureSystemCase(
      8,
      'Customer attempted document upload.',
      true,
      true,
      'national_id',
    ),
    (error) => {
      const response = error.response || error.getResponse?.();
      assert.equal(response.code, 'KYC_ALREADY_APPROVED');
      assert.match(response.message, /already approved/);
      assert.ok(Array.isArray(response.errors) ? response.errors.length > 0 : true);
      return true;
    },
  );
});

test('allows upload when SasaPay awaits KYC despite an approved application flag', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    transaction: async (callback) => callback({
      query: async (sql) => {
        if (sql.includes('SELECT id, kyc_status')) {
          return {
            rows: [{
              id: 21,
              kyc_status: 'approved',
              sasapay_account_status: 'AWAITING_KYC_UPLOAD',
            }],
          };
        }
        if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
          return {
            rows: [{
              id: 34,
              sasapay_submission_status: 'awaiting_documents',
              identity_document_type: 'NATIONAL_ID',
              images: [],
            }],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    identity_document_type: 'NATIONAL_ID',
  });

  const submissionId = await service.ensureSystemCase(
    8,
    'Customer initiated SasaPay KYC document upload.',
    true,
    true,
    'national_id',
  );

  assert.equal(submissionId, 34);
});

test('psp_approved and processing states return informative state conflicts', async () => {
  for (const status of ['psp_approved', 'processing_psp_upload', 'awaiting_psp_result']) {
    const service = Object.create(SasaPayKycService.prototype);
    service.config = { get: () => true };
    service.sasaPayLogger = { logIncomingImageUpload: () => {} };
    service.db = {
      queryOne: async (sql) => {
        if (sql.includes('FROM document_policies')) {
          return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      },
      transaction: async (callback) => callback({
        query: async (sql) => {
          if (sql.includes('SELECT id, kyc_status')) {
            return { rows: [{ id: 21, kyc_status: 'pending' }] };
          }
          if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
            return {
              rows: [{
                id: 34,
                sasapay_submission_status: status,
                identity_document_type: 'NATIONAL_ID',
                images: [{ type: 'document_front' }],
              }],
            };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      }),
    };
    service.getCustomerApplicationAndDocument = async () => ({
      id: 21,
      customer_id: 8,
      identity_document_type: 'NATIONAL_ID',
    });

    await assert.rejects(
      service.ensureSystemCase(
        8,
        'Customer attempted document upload.',
        true,
        true,
        'national_id',
      ),
      (error) => {
        const response = error.response || error.getResponse?.();
        assert.equal(response.code, 'KYC_SUBMISSION_STATE_LOCKED');
        assert.ok(response.message.length > 0);
        assert.ok(response.errors.some((item) => item.includes(status)));
        return true;
      },
    );
  }
});

test('rejected KYC submission is reopened for a newly selected supported document type', async () => {
  const updates = [];
  const loggedEvents = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.config = { get: () => true };
  service.db = {
    transaction: async (callback) => callback({
      query: async (sql, params) => {
        if (sql.includes('SELECT id, kyc_status')) {
          return { rows: [{ id: 21, kyc_status: 'manual_kyc_required' }] };
        }
        if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
          return {
            rows: [{
              id: 34,
              sasapay_submission_status: 'psp_rejected',
              identity_document_type: 'SERVICE_CARD',
              images: [{ type: 'document_front', filename: 'old-front.jpg' }],
            }],
          };
        }
        if (sql.includes('UPDATE customer_applicant_details')) {
          updates.push({ sql, params });
          return { rows: [{ id: 34 }] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    }),
    queryOne: async (sql, params) => {
      if (sql.includes('FROM document_policies')) {
        return { id: 5, version: 1, required_documents: ['document_front', 'document_back', 'selfie'] };
      }
      if (sql.includes('SELECT id, sasapay_submission_status, identity_document_type, images')) {
        return {
          id: 34,
          sasapay_submission_status: 'psp_rejected',
          identity_document_type: 'SERVICE_CARD',
          images: [{
            type: 'document_front',
            filename: 'old-front.jpg',
          }],
        };
      }
      if (sql.includes('UPDATE customer_applicant_details')) {
        updates.push({ sql, params });
        return { id: 34 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  service.getCustomerApplicationAndDocument = async () => ({
    id: 21,
    customer_id: 8,
    astpp_id: 31553,
    identity_document_type: 'SERVICE_CARD',
    identity_document_number: '12345678',
    images: [],
  });
  service.logSubmissionEvent = async (eventName, applicationId, submissionId, triggeredBy, data) => {
    loggedEvents.push({ eventName, applicationId, submissionId, triggeredBy, data });
  };

  const submissionId = await service.ensureSystemCase(
    8,
    'Customer selected a supported replacement document.',
    true,
    true,
    'national_id',
  );

  assert.equal(submissionId, 34);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[0], 'NATIONAL_ID');
  assert.deepEqual(updates[0].params[3], ['document_front', 'document_back', 'selfie']);
  assert.equal(updates[0].params[5], true);
  assert.match(updates[0].sql, /sasapay_submission_status = 'awaiting_documents'/);
  assert.match(updates[0].sql, /images = CASE/);
  assert.equal(/identity_document_number/.test(updates[0].sql), false);
  assert.equal(loggedEvents.length, 1);
  assert.equal(loggedEvents[0].eventName, 'documents_updated');
  assert.equal(loggedEvents[0].submissionId, 34);
  assert.equal(loggedEvents[0].data.metadata.reusedExistingSubmission, true);
  assert.equal(loggedEvents[0].data.metadata.documentNumberPreserved, true);
});

test('requirements expose type-specific SasaPay image fields', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  service.db = {
    query: async () => ({
      rows: [
        { document_type: 'national_id', required_documents: ['document_front', 'document_back', 'selfie'] },
        { document_type: 'passport', required_documents: ['document_front', 'document_back', 'selfie'] },
        { document_type: 'alien_id', required_documents: ['document_front', 'document_back', 'selfie'] },
      ],
    }),
  };

  const requirements = await service.getAllDocumentRequirements();

  assert.deepEqual(
    requirements.map(({ documentType, requiredDocuments }) => [documentType, requiredDocuments]),
    [
      ['national_id', ['document_front', 'document_back', 'selfie']],
      ['passport', ['document_front', 'selfie']],
      ['alien_id', ['document_front', 'selfie']],
    ],
  );
});

test('passport upload rejects a back image because it is not required for passports', async () => {
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.sasaPayLogger = { logIncomingImageUpload: () => {} };
  service.db = { queryOne: async () => null };
  service.ensureSystemCase = async () => {
    throw new Error('Type-incompatible images must be rejected before submission creation');
  };

  await assert.rejects(
    service.uploadImages(8, 'passport', [{
      fieldname: 'document_back',
      originalname: 'back.jpg',
      mimetype: 'image/jpeg',
      size: 3,
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
    }]),
    /document_back is not required for passport/,
  );
});

test('missing or unsupported documentType is rejected before creating a submission', async () => {
  const loggedUploads = [];
  const service = Object.create(SasaPayKycService.prototype);
  service.ensureEnabled = () => {};
  service.sasaPayLogger = {
    logIncomingImageUpload: (customerId, documentType, files) => loggedUploads.push({ customerId, documentType, files }),
  };
  service.db = { queryOne: async () => null };
  service.ensureSystemCase = async () => {
    throw new Error('Invalid document type must be rejected before creating a submission');
  };

  await assert.rejects(
    service.uploadImages(8, 'SERVICE_CARD', [{
      fieldname: 'document_front',
      originalname: 'front.jpg',
      mimetype: 'image/jpeg',
      size: 3,
      buffer: Buffer.from([0xff, 0xd8, 0xff]),
    }]),
    (error) => {
      const response = error.getResponse();
      assert.equal(response.code, 'UNSUPPORTED_DOCUMENT_TYPE');
      assert.match(response.message, /valid SasaPay documentType is required/);
      assert.deepEqual(response.acceptedDocumentTypes, ['national_id', 'passport', 'alien_id']);
      return true;
    },
  );
  assert.deepEqual(loggedUploads, [{
    customerId: 8,
    documentType: 'SERVICE_CARD',
    files: [{ fieldname: 'document_front', mimetype: 'image/jpeg', size: 3 }],
  }]);
});

test('unsupported document type response includes accepted types at top level', () => {
  const filter = Object.create(GlobalExceptionFilter.prototype);
  filter.messages = {};
  const exception = new BadRequestException({
    code: 'UNSUPPORTED_DOCUMENT_TYPE',
    message: 'SERVICE_CARD is not accepted for SasaPay KYC.',
    acceptedDocumentTypes: ['national_id', 'passport', 'alien_id'],
  });
  let responseBody;
  let responseStatus;
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'POST',
        path: '/api/v2/customers/kyc/submissions/images',
        url: '/api/v2/customers/kyc/submissions/images',
        query: {},
        headers: {},
        body: {},
        params: {},
      }),
      getResponse: () => ({
        status(status) {
          responseStatus = status;
          return {
            json(body) {
              responseBody = body;
            },
          };
        },
      }),
    }),
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    filter.catch(exception, host);
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(responseStatus, 400);
  assert.equal(responseBody.code, 'UNSUPPORTED_DOCUMENT_TYPE');
  assert.deepEqual(responseBody.acceptedDocumentTypes, ['national_id', 'passport', 'alien_id']);
});

test('SERVICE_CARD onboarding marks manual KYC and completes instead of retrying', async () => {
  const queries = [];
  let systemCaseCalls = 0;
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.logger = { log: () => {}, warn: () => {} };
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customers WHERE id = $1')) {
        return {
          id: 456194,
          astpp_id: 103995,
          phone_number: '254700000000',
          first_name: 'Test',
          last_name: 'Customer',
          country_code: '254',
        };
      }
      if (sql.includes('AS kyc_source')) {
        return {
          kyc_source: 'primary_kyc',
          identity_document_type: 'SERVICE_CARD',
          identity_document_number: '12345678',
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  service.sasaPayKyc = {
    ensureSystemCase: async () => {
      systemCaseCalls += 1;
    },
  };

  const result = await service.step1_InitiateSasaPayWaaS({
    customerId: 456194,
    astppId: 103995,
    applicationId: null,
  });

  assert.deepEqual(result, {
    step: 'completed',
    outcome: 'skipped',
    outcomeReason: 'unsupported_document_type',
  });
  assert.equal(systemCaseCalls, 0);
  const manualKycUpdate = queries.find(({ sql }) => sql.includes("kyc_status = 'manual_kyc_required'"));
  assert.ok(manualKycUpdate);
  const audit = queries.find(({ sql, params }) =>
    sql.includes('INSERT INTO customer_activity_logs') && params[1] === 'SASAPAY_MANUAL_KYC_REQUIRED');
  assert.equal(audit.params[2].instruction, 'Customer must use a document type supported by SasaPay before uploading.');
});

test('WaaS onboarding does not fall back to primary KYC while SasaPay KYC is under review', async () => {
  let initiationCalls = 0;
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.logger = { log: () => {}, warn: () => {} };
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customers WHERE id = $1')) {
        return {
          id: 456194,
          astpp_id: 103995,
          phone_number: '254700000000',
          first_name: 'Test',
          last_name: 'Customer',
          country_code: '254',
        };
      }
      if (sql.includes('AS kyc_source')) {
        return {
          kyc_source: 'sasapay_kyc',
          identity_document_type: 'PASSPORT',
          identity_document_number: 'P123456',
          sasapay_submission_status: 'submitted_for_review',
          sasapay_required_documents: ['document_front'],
          sasapay_images: [{ type: 'document_front' }],
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async () => ({ rows: [] }),
  };
  service.sasapayWaas = {
    initiatePersonalOnboardingAuto: async () => {
      initiationCalls += 1;
      return { requestId: 'request-1' };
    },
  };

  const result = await service.step1_InitiateSasaPayWaaS({
    customerId: 456194,
    astppId: 103995,
    applicationId: null,
  });

  assert.deepEqual(result, {
    step: 'completed',
    outcome: 'skipped',
    outcomeReason: 'sasapay_submission_not_approved',
  });
  assert.equal(initiationCalls, 0);
});

test('WaaS onboarding skips SasaPay when a required primary KYC image is missing', async () => {
  let initiationCalls = 0;
  const service = Object.create(WaasOnboardingJobService.prototype);
  service.logger = { log: () => {}, warn: () => {} };
  service.config = { get: () => true };
  service.db = {
    queryOne: async (sql) => {
      if (sql.includes('FROM customers WHERE id = $1')) {
        return {
          id: 456194,
          astpp_id: 103995,
          phone_number: '254700000000',
          first_name: 'Test',
          last_name: 'Customer',
          country_code: '254',
        };
      }
      if (sql.includes('AS kyc_source')) {
        return {
          kyc_source: 'primary_kyc',
          identity_document_type: 'NATIONAL_ID',
          identity_document_number: '24560529',
          primary_doc_front: 'front.jpg',
          primary_doc_back: 'back.jpg',
          primary_selfie: null,
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    query: async () => ({ rows: [] }),
  };
  service.sasapayWaas = {
    initiatePersonalOnboardingAuto: async () => {
      initiationCalls += 1;
      return { requestId: 'request-1' };
    },
  };

  const result = await service.step1_InitiateSasaPayWaaS({
    customerId: 456194,
    astppId: 103995,
    applicationId: null,
  });

  assert.deepEqual(result, {
    step: 'completed',
    outcome: 'skipped',
    outcomeReason: 'missing_source_images',
  });
  assert.equal(initiationCalls, 0);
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
