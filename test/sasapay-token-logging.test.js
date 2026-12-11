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

test('SasaPay error logs redact access tokens in provider response data', () => {
  const logger = new SasaPayLogger();
  const entries = [];
  const consoleErrors = [];
  logger.writeLog = (entry) => entries.push(entry);
  const originalConsoleError = console.error;
  console.error = (...args) => consoleErrors.push(args);

  try {
    const error = Object.assign(new Error('Provider request failed'), {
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
