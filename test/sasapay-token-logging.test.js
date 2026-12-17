'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SasaPayLogger } = require('../dist/src/core/logging/sasapay-logger.service.js');
const { SasaPayWaasService } = require('../dist/src/modules/onboarding/services/sasapay-waas.service.js');

test('SasaPay provider response logs redact nested access tokens', () => {
  const sanitizer = new SasaPayLogger();
  const capturedResponses = [];
  const consoleLogs = [];
  const service = Object.create(SasaPayWaasService.prototype);
  service.sasaPayLogger = {
    sanitizePayload: sanitizer.sanitizePayload.bind(sanitizer),
    logResponse: (_operation, _url, _status, response) => capturedResponses.push(response),
  };
  service.logger = { log: (message) => consoleLogs.push(message) };

  service.logProviderResponse(
    'https://sasapay.example.test/api/v2/waas/auth/token/',
    200,
    { data: { access_token: 'sensitive-access-token' } },
  );

  assert.deepEqual(capturedResponses, [{ data: { access_token: '[REDACTED]' } }]);
  assert.equal(consoleLogs.some((message) => message.includes('sensitive-access-token')), false);
  assert.equal(consoleLogs.some((message) => message.includes('[REDACTED]')), true);
});

test('SasaPay KYC request, response, and errors retain correlation metadata', () => {
  const entries = [];
  const service = Object.create(SasaPayWaasService.prototype);
  service.sasaPayLogger = {
    sanitizePayload: (payload) => payload,
    logRequest: (...args) => entries.push({ type: 'request', args }),
    logResponse: (...args) => entries.push({ type: 'response', args }),
    logError: (...args) => entries.push({ type: 'error', args }),
  };
  const errorLogs = [];
  service.logger = { log: () => {}, error: (message) => errorLogs.push(message) };
  const metadata = { jobUuid: 'job-uuid-1', submissionId: '26749' };
  const url = 'https://sasapay.example.test/api/v2/waas/personal-onboarding/kyc/';

  service.logProviderRequest('POST', url, { documents: '[FILE]' }, metadata, 300000);
  service.logProviderResponse(url, 200, { status: true }, metadata);
  service.logProviderError(Object.assign(new Error('timeout of 30000ms exceeded'), {
    code: 'ECONNABORTED',
    config: { url, method: 'post', timeout: 30000 },
  }), url, metadata);

  assert.deepEqual(
    entries.map(({ args }) => args[args.length - 1]),
    [{ ...metadata, timeoutMs: 300000 }, metadata, metadata],
  );
  assert.match(errorLogs[0], /code=ECONNABORTED, timeout=30000ms/);
});

test('SasaPay error logs redact access tokens in provider response data', () => {
  const logger = new SasaPayLogger();
  const entries = [];
  const consoleErrors = [];
  logger.writeLog = (entry) => entries.push(entry);
  const originalConsoleError = console.error;
  console.error = (...args) => consoleErrors.push(args);

  try {
    const error = Object.assign(new Error('Provider request failed'), {
      code: 'ECONNABORTED',
      config: {
        url: 'https://sasapay.example.test/api/v2/waas/personal-onboarding/kyc/',
        method: 'post',
        timeout: 30000,
      },
      response: {
        status: 500,
        data: { details: { access_token: 'sensitive-access-token' } },
      },
    });
    logger.logError('AUTH_TOKEN', error);
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(JSON.stringify(entries).includes('sensitive-access-token'), false);
  assert.equal(JSON.stringify(consoleErrors).includes('sensitive-access-token'), false);
  assert.equal(JSON.stringify(entries).includes('[REDACTED]'), true);
  assert.equal(JSON.stringify(entries).includes('"timeoutMs":30000'), true);
});

test('incoming KYC upload logs document type and file metadata without filenames or image contents', () => {
  const logger = new SasaPayLogger();
  const entries = [];
  const consoleLogs = [];
  logger.writeLog = (entry) => entries.push(entry);
  const originalConsoleLog = console.log;
  console.log = (...args) => consoleLogs.push(args);

  try {
    logger.logIncomingImageUpload(8, 'passport', [{
      fieldname: 'document_front',
      originalname: 'customer-id-123.jpg',
      mimetype: 'image/jpeg',
      size: 3,
      buffer: Buffer.from('private-image-content'),
    }]);
  } finally {
    console.log = originalConsoleLog;
  }

  assert.equal(entries.length, 1);
  assert.equal(entries[0].operation, 'KYC_IMAGE_UPLOAD_RECEIVED');
  assert.deepEqual(entries[0].requestPayload, {
    documentType: 'passport',
    fileCount: 1,
    files: [{ fieldname: 'document_front', mimetype: 'image/jpeg', size: 3 }],
  });
  assert.equal(JSON.stringify(entries).includes('customer-id-123.jpg'), false);
  assert.equal(JSON.stringify(entries).includes('private-image-content'), false);
  assert.equal(JSON.stringify(consoleLogs).includes('private-image-content'), false);
});
