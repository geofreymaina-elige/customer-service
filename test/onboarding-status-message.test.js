'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NotFoundException, ServiceUnavailableException } = require('@nestjs/common');
const { WalletService } = require('../dist/src/modules/wallets/services/wallet.service.js');
const { WalletController } = require('../dist/src/modules/wallets/controllers/wallet.controller.js');
const { MessageService } = require('../dist/src/core/messages/message.service.js');
const { OnboardingService } = require('../dist/src/modules/onboarding/services/onboarding.service.js');
const { OnboardingController } = require('../dist/src/modules/onboarding/controllers/onboarding.controller.js');
const { OnboardingStatusService } = require('../dist/src/modules/onboarding/services/onboarding-status.service.js');
const { EventType } = require('../dist/src/core/events/event-type.enum.js');

function createWalletService({
  applicationStatus,
  walletStatus,
  sasapayAccountStatus,
  requiredDocuments = [],
}) {
  const database = {
    queryOne: async (sql) => {
      if (sql.includes('AS kyc_source')) return null;
      if (sql.includes('FROM customer_wallets')) {
        return walletStatus ? { uuid: 'wallet-id', status: walletStatus } : null;
      }
      if (sql.includes('SELECT cad.identity_document_type')) return null;
      if (sql.includes('FROM customer_applications')) {
        return applicationStatus
          ? { kyc_status: applicationStatus, sasapay_account_status: sasapayAccountStatus }
          : null;
      }
      return null;
    },
  };
  const kycService = {
    ensureSystemCase: async () => {},
    getCurrentStatus: async () => requiredDocuments.length
      ? { status: 'awaiting_documents', requiredDocuments }
      : null,
  };

  const statusService = new OnboardingStatusService(database, new MessageService(), kycService, {});
  return new WalletService(database, new MessageService(), {}, {}, statusService);
}

function createNextActionWalletService({
  application = null,
  wallet = null,
  kycDetails = null,
  kycStatus = null,
  requiredDocuments = [],
  pinSet = false,
  activeDevice = true,
  otpJob = null,
  configuredDocumentTypes = ['national_id', 'passport', 'alien_id'],
  ensureSystemCase = async () => {},
}) {
  const database = {
    queryOne: async (sql) => {
      if (sql.includes('AS kyc_source')) {
        if (!kycDetails) return null;
        const walletDocumentType = kycDetails.wallet_identity_document_type
          || (kycDetails.application_type === 'wallet_kyc' ? kycDetails.identity_document_type : null);
        const primaryDocumentType = kycDetails.primary_identity_document_type
          || (kycDetails.application_type === 'primary_kyc' ? kycDetails.identity_document_type : null);
        return {
          ...kycDetails,
          kyc_source: kycDetails.application_type,
          configured_document_types: configuredDocumentTypes,
          initial_onboarding_identity_document_type: wallet
            ? walletDocumentType || primaryDocumentType
            : primaryDocumentType,
        };
      }
      if (sql.includes('FROM customer_wallets')) return wallet;
      if (sql.includes('SELECT cad.identity_document_type')) return kycDetails;
      if (sql.includes('FROM customer_applications')) return application;
      if (sql.includes('FROM customer_pins')) return pinSet ? { id: 1 } : null;
      if (sql.includes('FROM customer_devices')) return activeDevice ? { id: 1 } : null;
      if (sql.includes('FROM jobs')) return otpJob;
      return null;
    },
    transaction: async (callback) => callback({
      query: async (sql) => {
        if (sql.includes('SELECT sasapay_account_status')) {
          return { rows: [{ sasapay_account_status: application?.sasapay_account_status }] };
        }
        return { rows: [{ id: application?.id || 1 }] };
      },
    }),
  };
  const kycService = {
    ensureSystemCase,
    getCurrentStatus: async () => kycStatus ? { status: kycStatus, requiredDocuments } : null,
  };

  const statusService = new OnboardingStatusService(
    database,
    new MessageService(),
    kycService,
    {
      getCustomerDetails: async () => ({
        status: true,
        data: { profile: { account_status: 'AWAITING_APPROVAL' } },
      }),
    },
  );
  return new WalletService(database, new MessageService(), {}, {}, statusService);
}

function createSasaPayStatusReconciliationService(returnedAccountStatus, initialAccountStatus = 'AWAITING_APPROVAL') {
  const state = {
    application: {
      id: 21,
      kyc_status: 'pending',
      sasapay_request_id: 'request-1',
      sasapay_account_number: '2130019',
      sasapay_account_status: initialAccountStatus,
      country_code: '254',
    },
    wallet: {
      uuid: 'wallet-id',
      account_number: '2130019',
      currency: 'KES',
      status: 'locked',
      created_at: '2026-12-18T00:00:00Z',
    },
    submissionStatus: 'awaiting_psp_result',
  };
  const queries = [];
  let customerDetailsCalls = 0;
  const database = {
    queryOne: async (sql) => {
      if (sql.includes('SELECT ca.id, ca.kyc_status')) return { ...state.application };
      if (sql.includes('FROM customer_wallets')) return { ...state.wallet };
      if (sql.includes('AS kyc_source')) return null;
      return null;
    },
    transaction: async (callback) => callback({
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT sasapay_account_status')) {
          return { rows: [{ sasapay_account_status: state.application.sasapay_account_status }] };
        }
        if (sql.includes('UPDATE customer_applications')) {
          state.application.sasapay_account_status = params[0];
          state.application.kyc_status = params[0] === 'ACTIVE' ? 'approved'
            : params[0] === 'AWAITING_KYC_UPLOAD' ? 'requires_kyc_upload'
              : 'pending';
          return { rows: [{ id: state.application.id }] };
        }
        if (sql.includes('UPDATE customer_applicant_details')) {
          state.submissionStatus = params[0];
          return { rows: [] };
        }
        if (sql.includes('UPDATE customer_wallets')) {
          state.wallet.status = 'active';
          return { rows: [] };
        }
        return { rows: [] };
      },
    }),
  };
  const sasaPayWaas = {
    getCustomerDetails: async (...args) => {
      customerDetailsCalls += 1;
      state.customerDetailsArgs = args;
      return {
        status: true,
        message: 'Client profile',
        data: { profile: { account_status: returnedAccountStatus } },
      };
    },
  };
  const statusService = new OnboardingStatusService(
    database,
    new MessageService(),
    { getCurrentStatus: async () => null },
    sasaPayWaas,
  );

  return { statusService, state, queries, get customerDetailsCalls() { return customerDetailsCalls; } };
}

for (const scenario of [
  {
    name: 'pending application',
    applicationStatus: 'pending',
    walletStatus: 'active',
    expectedMessage: 'Pending approval',
  },
  {
    name: 'required KYC documents',
    applicationStatus: 'pending',
    walletStatus: 'locked',
    requiredDocuments: ['identity_document'],
    expectedMessage: 'KYC details required',
  },
  {
    name: 'manual KYC required',
    applicationStatus: 'manual_kyc_required',
    expectedMessage: 'KYC details required',
    expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
  },
  {
    name: 'KYC upload required without submission document details',
    applicationStatus: 'requires_kyc_upload',
    expectedMessage: 'KYC details required',
    expectedApplicationStatus: 'requires_kyc_upload',
    expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
  },
  {
    name: 'approved application with active wallet',
    applicationStatus: 'approved',
    walletStatus: 'active',
    expectedMessage: 'Wallet active',
  },
  {
    name: 'approved application while wallet status is still pending',
    applicationStatus: 'approved',
    expectedMessage: 'KYC details required',
  },
  {
    name: 'approved application with locked wallet',
    applicationStatus: 'approved',
    walletStatus: 'locked',
    expectedMessage: 'Wallet locked',
  },
  {
    name: 'SasaPay awaiting KYC upload with no submission requirements recorded',
    applicationStatus: 'approved',
    walletStatus: 'locked',
    sasapayAccountStatus: 'AWAITING_KYC_UPLOAD',
    expectedMessage: 'KYC details required',
    expectedApplicationStatus: 'requires_kyc_upload',
    expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
  },
  {
    name: 'application not started',
    expectedMessage: 'Registration required',
  },
  {
    name: 'rejected application',
    applicationStatus: 'rejected',
    expectedMessage: 'Application rejected',
  },
  {
    name: 'application whose KYC images are being submitted to SasaPay',
    applicationStatus: 'processing',
    walletStatus: 'locked',
    expectedMessage: 'KYC submission processing',
  },
]) {
  test(`onboarding status message reflects ${scenario.name}`, async () => {
    const service = createWalletService(scenario);

    const result = await service.getWalletOnboardingStatus(7);

    assert.equal(result.message, scenario.expectedMessage);
    if (scenario.expectedApplicationStatus) {
      assert.equal(result.applicationStatus, scenario.expectedApplicationStatus);
    }
    if (scenario.expectedRequiredDocuments) {
      assert.deepEqual(result.requiredDocuments, scenario.expectedRequiredDocuments);
    }
  });
}

test('onboarding status endpoint returns the summary as a top-level message', async () => {
  const controller = new WalletController({
    getWalletOnboardingStatusByAstppId: async () => ({
      message: 'Wallet active',
      applicationStatus: 'approved',
    }),
  });

  const response = await controller.getWalletOnboardingStatus('31553');

  assert.deepEqual(response, {
    success: true,
    message: 'Wallet active',
    data: { applicationStatus: 'approved' },
  });
});

test('onboarding status reconciles an awaiting SasaPay approval to an active wallet', async () => {
  const fixture = createSasaPayStatusReconciliationService('ACTIVE');

  const result = await fixture.statusService.getStatus(8);

  assert.equal(fixture.customerDetailsCalls, 1);
  assert.deepEqual(fixture.state.customerDetailsArgs, ['2130019', '254']);
  assert.equal(fixture.state.application.sasapay_account_status, 'ACTIVE');
  assert.equal(fixture.state.application.kyc_status, 'approved');
  assert.equal(fixture.state.submissionStatus, 'psp_approved');
  assert.equal(fixture.state.wallet.status, 'active');
  assert.equal(result.applicationStatus, 'approved');
  assert.equal(result.wallet.status, 'active');
});

test('onboarding status reconciles a SasaPay rejection without activating the wallet', async () => {
  const fixture = createSasaPayStatusReconciliationService('REJECTED');

  const result = await fixture.statusService.getStatus(8);

  assert.equal(fixture.customerDetailsCalls, 1);
  assert.equal(fixture.state.application.sasapay_account_status, 'REJECTED');
  assert.equal(fixture.state.application.kyc_status, 'pending');
  assert.equal(fixture.state.submissionStatus, 'psp_rejected');
  assert.equal(fixture.state.wallet.status, 'locked');
  assert.equal(result.applicationStatus, 'pending');
});

test('onboarding status does not call SasaPay unless the account is awaiting approval', async () => {
  const fixture = createSasaPayStatusReconciliationService('ACTIVE', 'ACTIVE');

  await fixture.statusService.getStatus(8);

  assert.equal(fixture.customerDetailsCalls, 0);
  assert.equal(fixture.queries.length, 0);
});

test('missing local customer returns registration instructions instead of a not-found error', async () => {
  const database = { queryOne: async () => null };
  const statusService = new OnboardingStatusService(database, new MessageService(), {}, {});
  const service = new WalletService(
    database,
    new MessageService(),
    {},
    {},
    statusService,
  );

  const result = await service.getWalletOnboardingStatusByAstppId('31553');

  assert.deepEqual(result, {
    message: 'Registration required',
    applicationStatus: 'not_started',
    wallet: null,
    application: null,
    requiredDocuments: [],
    nextAction: {
      type: 'start_onboarding',
      method: 'POST',
      endpoint: '/api/v2/auth/sessions/device',
    },
  });
});

test('onboarding next actions use the app workflow actions without returning null', async (t) => {
  const scenarios = [
    {
      name: 'requests OTP verification only after SasaPay issued a request',
      input: {
        application: { kyc_status: 'pending', sasapay_request_id: 'request-1' },
      },
      expected: 'verify_otp',
      expectedMessage: 'Wallet onboarding initiated. Please verify the OTP sent to your registered phone number.',
    },
    {
      name: 'routes manual KYC to document upload instead of a stale OTP request',
      input: {
        application: {
          kyc_status: 'manual_kyc_required',
          sasapay_request_id: 'stale-request',
        },
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'manual_kyc_required',
      expectedMessage: 'KYC details required',
    },
    {
      name: 'reports KYC required for a SERVICE_CARD customer without a wallet',
      input: {
        application: { kyc_status: 'pending' },
        kycDetails: {
          identity_document_type: 'SERVICE_CARD',
          application_type: 'primary_kyc',
        },
      },
      expected: 'upload_kyc_documents',
      expectedMessage: 'KYC details required',
      expectedApplicationStatus: 'requires_kyc_upload',
      expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
    },
    {
      name: 'routes initial onboarding to KYC upload when a National ID selfie is missing',
      input: {
        application: { kyc_status: 'pending' },
        kycDetails: {
          identity_document_type: 'NATIONAL_ID',
          identity_document_number: '24560529',
          application_type: 'primary_kyc',
          primary_doc_front: 'front.jpg',
          primary_doc_back: 'back.jpg',
          primary_selfie: null,
        },
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'requires_kyc_upload',
      expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
      expectedAllowedDocuments: ['national_id'],
    },
    {
      name: 'restricts a rejected wallet KYC replacement to the wallet identity type',
      input: {
        application: {
          kyc_status: 'rejected',
          sasapay_account_number: '2196141',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'awaiting_documents',
        requiredDocuments: ['document_front', 'selfie'],
        kycDetails: {
          application_type: 'sasapay_kyc',
          identity_document_type: 'PASSPORT',
          identity_document_number: '24560529',
          wallet_identity_document_type: 'PASSPORT',
          sasapay_submission_status: 'awaiting_documents',
          sasapay_images: [],
        },
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'requires_kyc_upload',
      expectedAllowedDocuments: ['passport'],
      expectedRequiredDocuments: ['document_front', 'selfie'],
    },
    {
      name: 'keeps the initial onboarding type allowed after a partial SasaPay upload',
      input: {
        application: {
          kyc_status: 'requires_kyc_upload',
          sasapay_account_number: '2196141',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'awaiting_documents',
        requiredDocuments: ['selfie'],
        kycDetails: {
          application_type: 'sasapay_kyc',
          identity_document_type: 'NATIONAL_ID',
          identity_document_number: '24560529',
          wallet_identity_document_type: 'PASSPORT',
          sasapay_submission_status: 'awaiting_documents',
          sasapay_images: [{ type: 'document_front' }],
        },
      },
      expected: 'upload_kyc_documents',
      expectedAllowedDocuments: ['passport'],
      expectedRequiredDocuments: ['document_front', 'selfie'],
    },
    {
      name: 'returns all images required by the allowed National ID type',
      input: {
        application: {
          kyc_status: 'requires_kyc_upload',
          sasapay_account_number: '2196141',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'awaiting_documents',
        requiredDocuments: ['document_front', 'selfie'],
        configuredDocumentTypes: ['national_id'],
        kycDetails: {
          application_type: 'sasapay_kyc',
          identity_document_type: 'NATIONAL_ID',
          identity_document_number: '24560529',
          wallet_identity_document_type: 'NATIONAL_ID',
          sasapay_submission_status: 'awaiting_documents',
          sasapay_required_documents: ['document_front', 'selfie'],
          sasapay_images: [],
        },
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'requires_kyc_upload',
      expectedRequiredDocuments: ['document_front', 'document_back', 'selfie'],
      expectedAllowedDocuments: ['national_id'],
    },
    {
      name: 'does not request OTP again while accepted OTP processing is queued',
      input: {
        application: { kyc_status: 'pending', sasapay_request_id: 'request-1' },
        otpJob: { id: 8 },
      },
      expected: 'wait_for_update',
    },
    {
      name: 'requests only secondary KYC documents that are explicitly awaiting upload',
      input: {
        application: {
          kyc_status: 'requires_kyc_upload',
          sasapay_account_number: '1881181',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'awaiting_documents',
        requiredDocuments: ['document_front'],
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'requires_kyc_upload',
    },
    {
      name: 'does not report backend-to-PSP image transfer as customer-required KYC',
      input: {
        application: {
          kyc_status: 'processing',
          sasapay_account_status: 'AWAITING_KYC_UPLOAD',
          sasapay_account_number: '1881181',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
      },
      expected: 'wait_for_update',
      expectedApplicationStatus: 'processing',
      expectedMessage: 'KYC submission processing',
    },
    {
      name: 'requests replacement documents when SasaPay KYC is rejected',
      input: {
        application: {
          kyc_status: 'rejected',
          sasapay_account_status: 'REJECTED',
          sasapay_account_number: '1881181',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'awaiting_documents',
        requiredDocuments: ['document_front'],
      },
      expected: 'upload_kyc_documents',
      expectedApplicationStatus: 'requires_kyc_upload',
    },
    {
      name: 'does not return a null action for a rejection without a document request',
      input: {
        application: { kyc_status: 'rejected', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'locked' },
      },
      expected: 'wait_for_update',
    },
    {
      name: 'keeps a SasaPay rejection in admin review until documents are requested',
      input: {
        application: {
          kyc_status: 'pending',
          sasapay_account_status: 'REJECTED',
          sasapay_account_number: '1881181',
        },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'psp_rejected',
        ensureSystemCase: async () => {
          throw new Error('Status lookup must not request documents before admin review');
        },
      },
      expected: 'wait_for_update',
      expectedMessage: 'Pending approval',
    },
    {
      name: 'does not treat an admin-approved application as ready while SasaPay remains rejected',
      input: {
        application: {
          kyc_status: 'approved',
          sasapay_account_status: 'REJECTED',
          sasapay_account_number: '1881181',
        },
        wallet: { uuid: 'wallet-id', status: 'active' },
        pinSet: true,
        activeDevice: true,
      },
      expected: 'wait_for_update',
      expectedApplicationStatus: 'pending',
      expectedMessage: 'Pending approval',
    },
    {
      name: 'does not treat a pending application by itself as a secondary KYC upload request',
      input: {
        application: { kyc_status: 'pending', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'active' },
      },
      expected: 'wait_for_update',
    },
    {
      name: 'keeps an approved application pending while SasaPay awaits approval',
      input: {
        application: {
          kyc_status: 'approved',
          sasapay_account_status: 'AWAITING_APPROVAL',
          sasapay_account_number: '2130019',
        },
        wallet: { uuid: 'wallet-id', status: 'active' },
        pinSet: true,
        activeDevice: true,
      },
      expected: 'wait_for_update',
      expectedApplicationStatus: 'pending',
      expectedMessage: 'Pending approval',
    },
    {
      name: 'requests PIN setup only for an approved active wallet without a PIN',
      input: {
        application: { kyc_status: 'approved', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'active' },
        pinSet: false,
      },
      expected: 'set_pin',
    },
    {
      name: 'allows transactions only when approval, active wallet, PIN, and device are ready',
      input: {
        application: { kyc_status: 'approved', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'active' },
        pinSet: true,
        activeDevice: true,
      },
      expected: 'make_transaction',
    },
    {
      name: 'uses device onboarding rather than a new register-device action',
      input: {
        application: { kyc_status: 'approved', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'active' },
        activeDevice: false,
      },
      expected: 'start_onboarding',
    },
    {
      name: 'returns no customer action while secondary KYC is under review',
      input: {
        application: { kyc_status: 'pending', sasapay_account_number: '1881181' },
        wallet: { uuid: 'wallet-id', status: 'locked' },
        kycStatus: 'submitted_for_review',
      },
      expected: 'wait_for_update',
    },
    {
      name: 'keeps an existing OTP request unavailable while KYC is under review',
      input: {
        application: { kyc_status: 'pending', sasapay_request_id: 'request-1' },
        kycStatus: 'submitted_for_review',
      },
      expected: 'wait_for_update',
      expectedApplicationStatus: 'processing',
      expectedMessage: 'KYC submission processing',
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const result = await createNextActionWalletService(scenario.input).getWalletOnboardingStatus(7);
      assert.equal(result.nextAction.type, scenario.expected);
      if (scenario.expectedMessage) {
        assert.equal(result.message, scenario.expectedMessage);
      }
      if (scenario.expectedApplicationStatus) {
        assert.equal(result.applicationStatus, scenario.expectedApplicationStatus);
      }
      if (scenario.expectedRequiredDocuments) {
        assert.deepEqual(result.requiredDocuments, scenario.expectedRequiredDocuments);
      }
      if (scenario.expectedAllowedDocuments) {
        assert.deepEqual(result.nextAction.allowedDocuments, scenario.expectedAllowedDocuments);
      }
      if (scenario.expectedMessage) {
        assert.equal(result.message, scenario.expectedMessage);
      }
      assert.ok(
        [
          'start_onboarding',
          'verify_otp',
          'upload_kyc_documents',
          'set_pin',
          'make_transaction',
          'wait_for_update',
        ].includes(result.nextAction.type),
      );
    });
  }
});

function createOnboardingService({
  astppCustomer,
  astppError,
  hasWallet = true,
  pendingWaasJob = null,
  onboardingKyc = {
    application_type: 'primary_kyc',
    identity_document_type: 'NATIONAL_ID',
    identity_document_number: 'P1234',
  },
  onboardingStatus = {
    applicationStatus: 'pending',
    application: null,
    wallet: null,
    message: 'Pending approval',
    requiredDocuments: ['document_front'],
    nextAction: { type: 'upload_kyc_documents' },
  },
} = {}) {
  const transactionQueries = [];
  const publishedStates = [];
  const notificationCalls = [];
  const enqueuedJobs = [];
  const getReadinessRecord = () => {
    const useDefault = (key, fallback) =>
      Object.prototype.hasOwnProperty.call(onboardingKyc, key)
        ? onboardingKyc[key]
        : fallback;
    const walletDocumentType = useDefault(
      'wallet_identity_document_type',
      onboardingKyc.application_type === 'wallet_kyc'
        ? onboardingKyc.identity_document_type
        : null,
    );
    const primaryDocumentType = useDefault(
      'primary_identity_document_type',
      onboardingKyc.application_type === 'primary_kyc'
        ? onboardingKyc.identity_document_type
        : null,
    );

    return {
      ...onboardingKyc,
      kyc_source: onboardingKyc.application_type,
      initial_onboarding_identity_document_type: hasWallet
        ? walletDocumentType || primaryDocumentType
        : primaryDocumentType,
      sasapay_submission_status: onboardingKyc.sasapay_submission_status,
      sasapay_required_documents: onboardingKyc.required_documents,
      sasapay_images: onboardingKyc.images,
      configured_document_types: ['national_id', 'passport', 'alien_id'],
      has_customer_wallet: hasWallet,
      has_sasapay_kyc: onboardingKyc.application_type === 'sasapay_kyc',
      wallet_doc_front: useDefault(
        'wallet_doc_front',
        onboardingKyc.application_type === 'wallet_kyc' ? 'front.jpg' : null,
      ),
      wallet_doc_back: useDefault(
        'wallet_doc_back',
        onboardingKyc.application_type === 'wallet_kyc' ? 'back.jpg' : null,
      ),
      wallet_selfie: useDefault(
        'wallet_selfie',
        onboardingKyc.application_type === 'wallet_kyc' ? 'selfie.jpg' : null,
      ),
      primary_doc_front: useDefault(
        'primary_doc_front',
        onboardingKyc.application_type === 'primary_kyc' ? 'front.jpg' : null,
      ),
      primary_doc_back: useDefault(
        'primary_doc_back',
        onboardingKyc.application_type === 'primary_kyc' ? 'back.jpg' : null,
      ),
      primary_selfie: useDefault(
        'primary_selfie',
        onboardingKyc.application_type === 'primary_kyc' ? 'selfie.jpg' : null,
      ),
    };
  };
  const database = {
    transaction: async (callback) => callback({
      query: async (sql, params = []) => {
        transactionQueries.push({ sql, params });
        if (sql.includes('AS kyc_source')) return { rows: [getReadinessRecord()] };
        if (sql.includes('UPDATE customers') && sql.includes('RETURNING astpp_id')) {
          return { rows: [{ astpp_id: 20528 }] };
        }
        if (sql.includes('INSERT INTO customers')) {
          return {
            rows: [{
              id: 33,
              uuid: 'customer-uuid',
              astpp_id: astppCustomer.accountId,
              phone_number: astppCustomer.accountNumber,
              first_name: astppCustomer.firstName,
              last_name: astppCustomer.lastName,
              status: 'active',
              deleted_at: null,
            }],
          };
        }
        if (sql.includes('INSERT INTO customer_applications')) {
          return { rows: [{ id: 44 }] };
        }
        return { rows: [] };
      },
    }),
    queryOne: async (sql) => {
      if (sql.includes('AS kyc_source')) {
        return getReadinessRecord();
      }
      if (sql.includes('FROM customer_wallets')) return hasWallet ? { id: 55 } : null;
      if (sql.includes('FROM customer_applications ca') && sql.includes('customer_applicant_details cad')) {
        return onboardingKyc;
      }
      if (sql.includes('FROM jobs')) return pendingWaasJob;
      return null;
    },
    query: async () => ({ rows: [] }),
  };
  const service = new OnboardingService(
    database,
    {
      lookupCustomer: async () => {
        if (astppError) throw astppError;
        return astppCustomer;
      },
    },
    { registerOrVerifyDevice: async () => ({ deviceHash: 'device-hash' }) },
    { generateAppAccessToken: () => 'app-token' },
    new MessageService(),
    {
      enqueue: async (...args) => {
        enqueuedJobs.push(args);
        return 'job-uuid';
      },
    },
    { sendNotification: async (...args) => notificationCalls.push(args) },
    {
      publishStateChange: async (...args) => {
        publishedStates.push(args);
        return 'event-uuid';
      },
    },
    {
      getStatus: async () => onboardingStatus,
    },
  );

  return { service, transactionQueries, publishedStates, notificationCalls, enqueuedJobs };
}

test('device onboarding rejects a missing ASTPP account without creating a placeholder', async () => {
  const { service } = createOnboardingService();

  await assert.rejects(
    service.onboardUserDevice({ astpp_id: '31553' }),
    (error) => error instanceof NotFoundException && error.getStatus() === 404,
  );
});

test('device onboarding reports ASTPP outages as service unavailable', async () => {
  const { service } = createOnboardingService({ astppError: new Error('connection refused') });

  await assert.rejects(
    service.onboardUserDevice({ astpp_id: '31553' }),
    (error) => error instanceof ServiceUnavailableException && error.getStatus() === 503,
  );
});

test('device onboarding synchronizes the active ASTPP record and retires the old same-phone row', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    email: 'ada@example.test',
    phoneNumber: '254700000001',
    voipNumber: '254700000001',
    timezone: 'Africa/Nairobi',
    identityDocumentType: 1,
    identityDocumentNumber: 'P1234',
    applicationStatus: 2,
    applicationId: 91,
    applicantDetails: {
      name: 'Ada Customer',
      identityDocumentType: 1,
      identityDocumentNumber: 'P1234',
    },
  };
  const { service, transactionQueries, publishedStates, notificationCalls } =
    createOnboardingService({ astppCustomer, hasWallet: false });

  const result = await service.onboardUserDevice({ astpp_id: '31553' });

  assert.equal(result.user.astppId, 31553);
  assert.equal(result.user.phoneNumber, '254700000001');
  assert.equal(result.otpPending, true);
  assert.ok(transactionQueries.some(({ sql, params }) =>
    sql.includes('UPDATE customers') &&
    sql.includes('RETURNING astpp_id') &&
    params[0] === '254700000001' &&
    params[1] === 31553,
  ));
  const applicationSync = transactionQueries.find(({ sql }) => sql.includes('INSERT INTO customer_applications'));
  assert.equal(applicationSync.params[4], 'pending');
  const readinessResolvedStatus = transactionQueries.find(({ sql }) =>
    sql.includes('UPDATE customer_applications') && sql.includes('SET kyc_status'),
  );
  assert.deepEqual(readinessResolvedStatus.params, ['approved', 44]);
  assert.ok(transactionQueries.some(({ sql }) => sql.includes('INSERT INTO customer_applicant_details')));
  assert.deepEqual(publishedStates, [[
    EventType.CustomerOnboardingStateChanged,
    'Customer',
    '33',
    {
      applicationStatus: 'pending',
      walletStatus: null,
      nextAction: { type: 'upload_kyc_documents' },
      requiredDocuments: ['document_front'],
    },
  ]]);
  assert.equal(notificationCalls.length, 0);
});

test('device onboarding keeps otpPending true without claiming an OTP was sent before a request ID exists', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 1,
  };
  const { service } = createOnboardingService({
    astppCustomer,
    hasWallet: false,
    onboardingStatus: {
      applicationStatus: 'manual_kyc_required',
      application: { sasapayRequestId: null },
      wallet: null,
      message: 'KYC details required',
      requiredDocuments: [],
      nextAction: { type: 'upload_kyc_documents' },
    },
  });
  const controller = Object.create(OnboardingController.prototype);
  controller.onboardingService = service;
  controller.messages = new MessageService();

  const response = await controller.onboardUserDevice(
    { astpp_id: '31553' },
    { headers: {}, ip: '127.0.0.1' },
  );

  assert.equal(response.message, 'KYC details required');
  assert.equal(response.data.otpPending, true);
  assert.equal('statusMessage' in response.data, false);
});

test('device onboarding response message matches onboarding status when OTP verification is ready', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 1,
  };
  const { service } = createOnboardingService({
    astppCustomer,
    hasWallet: false,
    onboardingStatus: {
      applicationStatus: 'pending',
      application: { sasapayRequestId: 'request-1' },
      wallet: null,
      message: 'Wallet onboarding initiated. Please verify the OTP sent to your registered phone number.',
      requiredDocuments: [],
      nextAction: { type: 'verify_otp' },
    },
  });
  const controller = Object.create(OnboardingController.prototype);
  controller.onboardingService = service;
  controller.messages = new MessageService();

  const response = await controller.onboardUserDevice(
    { astpp_id: '31553' },
    { headers: {}, ip: '127.0.0.1' },
  );

  assert.equal(
    response.message,
    'Wallet onboarding initiated. Please verify the OTP sent to your registered phone number.',
  );
  assert.equal(response.data.otpPending, true);
  assert.equal('statusMessage' in response.data, false);
});

test('device onboarding does not enqueue while a SasaPay KYC submission is under review', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 1,
  };
  const { service, enqueuedJobs } = createOnboardingService({
    astppCustomer,
    hasWallet: false,
    onboardingKyc: {
      application_type: 'sasapay_kyc',
      identity_document_type: 'PASSPORT',
      identity_document_number: 'P1234',
      sasapay_submission_status: 'submitted_for_review',
      required_documents: ['document_front'],
      images: [{ type: 'document_front' }],
    },
    onboardingStatus: {
      applicationStatus: 'processing',
      application: { sasapayRequestId: null },
      wallet: null,
      message: 'KYC submission processing',
      requiredDocuments: [],
      nextAction: { type: 'wait_for_update' },
    },
  });

  const result = await service.onboardUserDevice({ astpp_id: '31553' });

  assert.equal(result.otpPending, false);
  assert.equal(enqueuedJobs.length, 0);
});

test('device onboarding does not enqueue for a document type unsupported by SasaPay', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 1,
  };
  const { service, enqueuedJobs } = createOnboardingService({
    astppCustomer,
    hasWallet: false,
    onboardingKyc: {
      application_type: 'primary_kyc',
      identity_document_type: 'SERVICE_CARD',
      identity_document_number: 'SC1234',
    },
  });

  const result = await service.onboardUserDevice({ astpp_id: '31553' });

  assert.equal(result.otpPending, false);
  assert.equal(enqueuedJobs.length, 0);
});

test('device onboarding does not enqueue when a required source KYC image is missing', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 1,
  };
  const { service, enqueuedJobs } = createOnboardingService({
    astppCustomer,
    hasWallet: false,
    onboardingKyc: {
      application_type: 'primary_kyc',
      identity_document_type: 'NATIONAL_ID',
      identity_document_number: '24560529',
      primary_doc_front: 'front.jpg',
      primary_doc_back: 'back.jpg',
      primary_selfie: null,
    },
  });

  await service.onboardUserDevice({ astpp_id: '31553' });

  assert.equal(enqueuedJobs.length, 0);
});

test('device onboarding reports pending SasaPay approval without changing its response shape', async () => {
  const astppCustomer = {
    accountId: 31553,
    accountNumber: '254700000001',
    firstName: 'Ada',
    lastName: 'Customer',
    applicationStatus: 2,
  };
  const { service } = createOnboardingService({
    astppCustomer,
    onboardingStatus: {
      applicationStatus: 'pending',
      application: { sasapayAccountStatus: 'AWAITING_APPROVAL' },
      wallet: { status: 'active' },
      message: 'Pending approval',
      requiredDocuments: [],
      nextAction: { type: 'wait_for_update' },
    },
  });
  const controller = Object.create(OnboardingController.prototype);
  controller.onboardingService = service;
  controller.messages = new MessageService();

  const response = await controller.onboardUserDevice(
    { astpp_id: '31553' },
    { headers: {}, ip: '127.0.0.1' },
  );

  assert.equal(response.message, 'Pending approval');
  assert.equal(response.data.otpPending, false);
  assert.equal('nextAction' in response.data, false);
});
