import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { swaggerCustomStyles } from './swagger.styles';

/**
 * Injected into the Swagger page (customJsStr).
 *  1. "Test variables" panel (astpp_id, phone_number) saved in localStorage
 *  2. "API Information" footer below the last API section
 * Edit FOOTER to change the footer content.
 */
const swaggerCustomScript = `
(function () {
  /* ---------------- 1. Test variables panel ---------------- */
  var FIELDS = [
    ['astpp_id', 'ASTPP ID', '0000'],
    ['phone_number', 'Phone number', '254711xxx771']
  ];

  function get(k, d) {
    try { return localStorage.getItem('swg_' + k) || d; } catch (e) { return d; }
  }
  function set(k, v) {
    try { localStorage.setItem('swg_' + k, v); } catch (e) {}
  }

  function buildVarsPanel() {
    if (document.querySelector('.swg-vars')) return;
    var box = document.createElement('div');
    box.className = 'swg-vars';
    box.innerHTML = '<b>Test variables</b>';
    FIELDS.forEach(function (f) {
      var l = document.createElement('label');
      l.textContent = f[1];
      var i = document.createElement('input');
      i.type = 'text';
      i.value = get(f[0], f[2]);
      i.oninput = function () { set(f[0], i.value); };
      l.appendChild(i);
      box.appendChild(l);
    });
    document.body.appendChild(box);
  }

  /* ---------------- 2. API Information footer ---------------- */
  var FOOTER = {
    title: 'API Information',
    rows: [
      ['Version', '2.0'],
      ['Last Updated', 'November 2026'],
      ['Production Base URL', 'https://api.ambiapay.com'],
      ['Staging Base URL', 'Not set yet']
    ],
    copyright: '\\u00A9 2026 AmbiaPay. All rights reserved.'
  };

  function buildFooter() {
    if (document.querySelector('.api-footer')) return;
    var wrap = document.createElement('div');
    wrap.className = 'api-footer';

    var rows = FOOTER.rows.map(function (r) {
      return '<div class="api-footer-row"><span class="label">' + r[0] +
             '</span><span class="value">' + r[1] + '</span></div>';
    }).join('');

    wrap.innerHTML =
      '<div class="api-footer-card">' +
        '<h2>' + FOOTER.title + '</h2>' +
        rows +
        '<div class="api-footer-copy">' + FOOTER.copyright + '</div>' +
      '</div>';

    // Appended to <body>, after the #swagger-ui root, so Swagger's React
    // re-renders never remove it and it always sits below the last API.
    document.body.appendChild(wrap);
  }

  function init() {
    buildVarsPanel();
    buildFooter();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;

function formatDuration(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400} day${seconds === 86400 ? '' : 's'}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? '' : 's'}`;
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

export function createSwaggerConfig(
  publicUrl: string,
  appAccessExpiresInSeconds: number,
  transactionExpiresInSeconds: number,
  stagingUrl?: string,
) {
  const transactionValidity = formatDuration(transactionExpiresInSeconds);
  const productionUrl = 'https://api.ambiapay.com';
  const resolvedStagingUrl = stagingUrl || process.env.STAGING_URL || 'https://staging-api.ambiapay.com';

  const builder = new DocumentBuilder()
    .setTitle('AmbiaPay Customer Service API')
    .setDescription(`
# Mobile App Customer Service API

Complete API documentation for mobile app developers to integrate AmbiaPay wallet services.

---

## Important customer and onboarding notes

- Each customer may have one active device. Switching devices requires the existing logout or recovery process; recovery verifies identity and uses a PIN and OTP, or can be assisted by support.
- Calling the session/device endpoint may start onboarding and trigger a SasaPay OTP. SasaPay has no separate OTP-resend endpoint; once a wallet is created, onboarding does not request another OTP.
- AmbiaPay allows one wallet per customer. If an identity document is already linked to a wallet under a different phone number, session/device onboarding returns **409 Conflict**; the customer should verify their details or contact support.
- The onboarding-status response includes a top-level \`message\` (for example, \`Wallet active\`) that the app can display on its services/status screen.

---

## Authentication

All API requests require multiple authentication layers:

### 1. API Key (Required for ALL requests)
\`\`\`
X-API-Key: your_api_key_here
\`\`\`

### 2. Customer Authentication (varies by endpoint)

**ASTPP Token** - For initial customer identification
\`\`\`
X-Astpp-Token: encrypted_astpp_token
\`\`\`

**App Access Token** - For general wallet operations
\`\`\`
Authorization: Bearer app_access_token
\`\`\`

**Transaction Token** - For sensitive operations like balance checks (${transactionValidity} validity)
\`\`\`
Authorization: Bearer transaction_token
\`\`\`

### Expired or revoked device session

All endpoints requiring an App Access Token can return HTTP 401 with
\`code: "HTTP_ERROR"\` and \`message: "Device session has expired or was revoked."\`
when the JWT is valid but its device is no longer active. Handle this centrally:
clear the stored App Access Token and restart authentication via
\`POST /api/v2/auth/sessions/device\` using the API key and ASTPP token. Do not
show the raw error as an unhandled app failure.

\`\`\`json
{
  "success": false,
  "code": "HTTP_ERROR",
  "message": "Device session has expired or was revoked.",
  "timestamp": "2026-12-14T11:17:12.415Z"
}
\`\`\`

---

## Mobile App Integration Workflow

### Step 1: Check Onboarding Status
**Endpoint** \`GET /api/v2/customers/onboarding-status?astppId={astppId}\`

**Purpose** Call this FIRST every time the app launches to determine what screen to show.

**Authentication** X-API-Key + X-Astpp-Token

**Response determines next action**
- Top-level \`message\` provides a short status summary. Until the application is approved it reflects application/KYC status, such as \`Pending approval\` or \`KYC details required\`. If SasaPay still reports \`AWAITING_APPROVAL\`, it remains \`Pending approval\`; otherwise, after approval it reflects wallet status, such as \`Wallet active\` or \`Wallet locked\`.

- \`nextAction.type: "wait_for_update"\` → Allow app preview while KYC is being processed.
- \`nextAction.type: "start_onboarding"\` → Register or refresh the device session to begin onboarding
- \`nextAction.type: "verify_otp"\` → A SasaPay OTP is awaiting customer verification
- \`nextAction.type: "upload_kyc_documents"\` → KYC images are required; use \`nextAction.allowedDocuments\` to choose a supported document type
- \`nextAction.type: "set_pin"\` → Application is approved and wallet is active, but no PIN is set
- \`nextAction.type: "make_transaction"\` → Application is approved, wallet is active, and PIN/device are ready

---

### Step 2: Device Registration / Session Refresh
**Endpoint** \`POST /api/v2/auth/sessions/device\`

**Purpose** Register device and start wallet creation (new customers), or refresh the customer session.
**IMPORTANT:** Always call this API every time a customer returns to or opens the app. It issues a fresh general App Access Token required for all subsequent API requests.

**Authentication** X-API-Key + X-Astpp-Token

**Response**
- \`otpPending: true\` → Redirect to OTP verification screen
- \`otpPending: false\` → Check \`isWalletPinSet\`
  - If false → Redirect to PIN setup screen
  - If true → Proceed to home screen

**Returns** Fresh App Access Token for subsequent API calls

---

### Step 3: OTP Verification (if otpPending=true)
**Endpoint** \`POST /api/v2/auth/wallet-verifications\`

**Purpose** Verify OTP sent to customer's phone to activate wallet

**Authentication** X-API-Key + Bearer (app access token)

**After Success** Wallet becomes active. Check \`isWalletPinSet\` to determine next step.

---

### Step 4: Secondary KYC Document Upload (if nextAction=upload_kyc_documents)
**Endpoint** \`GET /api/v2/customers/kyc/requirements\` - Get required documents

**Endpoint** \`POST /api/v2/customers/kyc/submissions/images\` - Upload documents

**Purpose** Secondary KYC verification for customers whose initial KYC was rejected for SasaPay KYC fitness. Allows submitting clear identity documents (front, back, selfie) for re-verification and compliance review.

Use the customer-specific \`nextAction.allowedDocuments\` list from onboarding status when choosing \`document_type\`.

**Authentication** X-API-Key + Bearer (app access token)

---

### Step 5: PIN Management

**Set Initial PIN** \`POST /api/v2/customers/me/pin\`

**Verify PIN for Transactions** \`POST /api/v2/auth/transaction-tokens\`

**Purpose** Secure wallet with PIN. Transaction token required for sensitive operations.

**Authentication** X-API-Key + Bearer (app access token)

---

### Step 6: Wallet Operations

**Get Balance** \`GET /api/v2/customers/me/balance\`
- Requires transaction token (get via PIN verification)

---

## Common Status Codes

- **200** - Success
- **400** - Bad Request (validation error)
- **401** - Unauthorized (invalid/missing token or API key)
- **403** - Forbidden (feature disabled or insufficient permissions)
- **404** - Not Found
- **409** - Conflict (duplicate resource)
- **429** - Too Many Requests (rate limited)
- **500** - Internal Server Error

---

## Token Lifecycle

### App Access Token
- **Purpose** General wallet operations
- **Obtained from** Response of \`/sessions/device\`
- **Scopes** \`app:access\`

### Transaction Token
- **Validity** ${transactionValidity}
- **Purpose** Sensitive operations (balance, transfers)
- **Obtained from** PIN validations
- **Scopes** \`wallet:transact\`

---

## Device and Logout Management

A customer can have only one active device session at a time. Use
\`GET /api/v2/customers/me/sessions?astppId={astppId}\` with the API key and
matching X-Astpp-Token to view active device sessions. This GET endpoint does
not require an App Access Token. The DELETE revoke endpoint still requires one.

To move to a new device, the recommended flow is:

1. While still signed in on the current device, call
   \`DELETE /api/v2/auth/sessions/current\` with its valid, unexpired App Access
   Token. This revokes all active sessions. A missing or invalid token returns
   a "No active sessions to revoke" response and does not sign the customer out.
2. Sign in or register the new device using the normal device registration flow.

If the customer cannot access the current device or its valid token, use device
recovery instead:

1. Call \`POST /api/v2/auth/sessions/recovery\` with the ASTPP ID, registered
   KYC identity document number, PIN, and new-device details. Include the
   required X-Astpp-Token. An OTP is sent to the customer's registered phone.
2. Call \`POST /api/v2/auth/sessions/recovery-otp\` with the recovery session
   token, OTP, and new-device details.
3. After successful OTP verification, previous active sessions are revoked,
   the new device is activated, and a new App Access Token is returned.

---

## Notifications

The notifications inbox uses the production API base URL \`https://api.ambiapay.com\`.
Send the following headers with inbox and notification-action requests:

\`\`\`http
x-api-key: your_api_key_here
x-astpp-id: your_astpp_id
x-astpp-customer-token: your_astpp_customer_token
Authorization: Bearer your_api_token_here
\`\`\`

For inbox requests that include wallet notifications, also send
\`x-include-wallet-notifications: true\`.

### List and filter inbox notifications

\`GET /notifications/inbox\`

Supported optional query filters:

- \`page\` and \`limit\` - pagination
- \`isDismissed\`, \`isArchived\`, \`isRead\`, and \`isStarred\` - boolean filters
- \`channels\` - notification channel, such as \`in_app\` or \`sms\`
- \`targetScreen\` - optional in-app screen filter, for example \`wallet\`, \`home\`, \`profile\`, \`chat\`, or \`rewards\`. This is not required unless the app needs notifications for a specific screen.
- \`search\` - text search

For offers, apply the in-app channel filter in the app's inbox request by setting
\`channels=in_app\`.

\`\`\`bash
curl --location 'https://api.ambiapay.com/notifications/inbox?page=1&limit=10&isDismissed=false&isArchived=false&isRead=true&isStarred=false&channels=in_app&targetScreen=wallet&search=offer' \\
--header 'x-api-key: your_api_key_here' \\
--header 'x-astpp-id: your_astpp_id' \\
--header 'x-astpp-customer-token: your_astpp_customer_token' \\
--header 'x-include-wallet-notifications: true' \\
--header 'Authorization: Bearer your_api_token_here'
\`\`\`

The response contains the notification list in \`data\` and paging information in
\`pagination\`.

**Important:** Use \`reference_id\` from the inbox response for read, star, and
dismiss requests. For example, if the inbox response contains
\`"reference_id": "internal_10917"\`, call
\`POST /notifications/inbox/internal_10917/read\`,
\`POST /notifications/inbox/internal_10917/star\`, or
\`PUT /notifications/inbox/internal_10917/dismiss\`. IDs are numeric or use the
\`sourceSystem_id\` format (for example, \`internal_10917\`).

### Mark a notification as read

\`POST /notifications/inbox/{id}/read\`

\`\`\`bash
curl --location --request POST 'https://api.ambiapay.com/notifications/inbox/internal_10917/read' \\
--header 'x-api-key: your_api_key_here' \\
--header 'x-astpp-id: your_astpp_id' \\
--header 'x-astpp-customer-token: your_astpp_customer_token' \\
--header 'Authorization: Bearer your_api_token_here'
\`\`\`

### Star a notification

\`POST /notifications/inbox/{id}/star\`

\`\`\`bash
curl --location --request POST 'https://api.ambiapay.com/notifications/inbox/internal_10917/star' \\
--header 'x-api-key: your_api_key_here' \\
--header 'x-astpp-id: your_astpp_id' \\
--header 'x-astpp-customer-token: your_astpp_customer_token' \\
--header 'Authorization: Bearer your_api_token_here'
\`\`\`

### Dismiss a notification

\`PUT /notifications/inbox/{id}/dismiss\`

\`\`\`bash
curl --location --request PUT 'https://api.ambiapay.com/notifications/inbox/internal_10917/dismiss' \\
--header 'x-api-key: your_api_key_here' \\
--header 'x-astpp-id: your_astpp_id' \\
--header 'x-astpp-customer-token: your_astpp_customer_token' \\
--header 'Authorization: Bearer your_api_token_here'
\`\`\`

Use the complete \`reference_id\` in the action URL. An invalid ID returns a
validation error stating that the ID must be numeric or use the
\`sourceSystem_id\` format.

---

## Workflow Decision Tree

\`\`\`
App Launch / Returning Customer
    ↓
POST /sessions/device (Always call to get a fresh App Access Token)
    ↓
GET /onboarding-status (Check onboarding state & next screen)
    ↓
nextAction?
    ├─ start_onboarding → POST /sessions/device
    │                        ↓
    │                     otpPending?
    │                        ├─ true → POST /wallet-verifications
    │                        └─ false → Check isWalletPinSet
    │
    ├─ upload_kyc_documents → POST /kyc/submissions/images (Secondary KYC)
    │
    ├─ set_pin → POST /customers/me/pin
    │
    └─ make_transaction → Home Screen
           ↓
       Need Balance?
           ↓
       POST /transaction-tokens (verify PIN)
           ↓
       GET /customers/me/balance
\`\`\`
    `)
    .setVersion('2.0')
    .addServer(productionUrl, 'Production')
    .addServer(resolvedStagingUrl, 'Staging (Not set yet)');

  if (publicUrl && publicUrl !== productionUrl && publicUrl !== resolvedStagingUrl) {
    builder.addServer(publicUrl, 'Local / Current Server');
  }

  return builder
    .addApiKey(
      {
        type: 'apiKey',
        name: 'X-API-Key',
        in: 'header',
        description: 'API key (Header: X-API-Key)',
      },
      'API-Key',
    )
    .addApiKey(
      {
        type: 'apiKey',
        name: 'X-Astpp-Token',
        in: 'header',
        description: 'ASTPP customer identification token (Header: X-Astpp-Token)',
      },
      'ASTPP-Token',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'App Access Token (Header: Authorization: Bearer <token>). Obtained from the response of /sessions/device.',
      },
      'AppAccessToken',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Transaction Token (Header: Authorization: Bearer <token>). Obtained from PIN validations (POST /api/v2/auth/transaction-tokens).',
      },
      'TransactionToken',
    )
    .addApiKey(
      {
        type: 'apiKey',
        name: 'X-Astpp-ID',
        in: 'header',
        description: 'ASTPP customer ID (Header: X-Astpp-ID)',
      },
      'AstppId',
    )
    .addApiKey(
      {
        type: 'apiKey',
        name: 'X-Astpp-Customer-Token',
        in: 'header',
        description: 'ASTPP customer token (Header: X-Astpp-Customer-Token)',
      },
      'AstppCustomerToken',
    )
    .addApiKey(
      {
        type: 'apiKey',
        name: 'X-Include-Wallet-Notifications',
        in: 'header',
        description: 'Include wallet notifications in inbox responses (Header: X-Include-Wallet-Notifications)',
      },
      'IncludeWalletNotifications',
    )
    .addTag('Onboarding', 'Customer onboarding, device registration, and authentication')
    .addTag('KYC', 'Document submission for compliance')
    .addTag('PIN Management', 'PIN management and verification')
    .addTag('Device and Logout Management', 'View device sessions, sign out, and recover access on a new device')
    .addTag('Wallet Balance', 'Wallet balance and information')
    .addTag('Configuration and Banners', 'App configuration remains on hold; banner retrieval supports primary-segment overrides.')
    .addTag(
      'Notifications',
      'Inbox notification retrieval and read, star, and dismiss actions. For offers and in-app UI surfaces, filter by channels=in_app.',
    )
    .build();
}

export function addNotificationsToSwaggerDocument(document: any): any {
  document.paths['/notifications/inbox'] = {
    get: {
      tags: ['Notifications'],
      summary: 'List and filter inbox notifications',
      description:
        'Retrieve customer inbox notifications. Use channels=in_app for in-app offers and UI notifications. targetScreen is optional and is used only when notifications should be limited to a specific app screen.',
      parameters: [
        { name: 'page', in: 'query', required: false, schema: { type: 'integer', example: 1, minimum: 1 }, description: 'Page number.' },
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer', example: 10, minimum: 1 }, description: 'Notifications per page.' },
        { name: 'isDismissed', in: 'query', required: false, schema: { type: 'boolean', example: false }, description: 'Filter by dismissed status.' },
        { name: 'isArchived', in: 'query', required: false, schema: { type: 'boolean', example: false }, description: 'Filter by archived status.' },
        { name: 'isRead', in: 'query', required: false, schema: { type: 'boolean', example: true }, description: 'Filter by read status.' },
        { name: 'isStarred', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Filter by starred status.' },
        { name: 'channels', in: 'query', required: false, schema: { type: 'string', enum: ['in_app', 'sms'], example: 'in_app' }, description: 'Notification channel. Use in_app for offers and in-app notifications.' },
        { name: 'targetScreen', in: 'query', required: false, schema: { type: 'string', example: 'wallet' }, description: 'Optional in-app screen filter: wallet, home, profile, chat, rewards, or another app screen.' },
        { name: 'search', in: 'query', required: false, schema: { type: 'string' }, description: 'Search notification title or message.' },
        {
          name: 'X-Include-Wallet-Notifications',
          in: 'header',
          required: false,
          schema: { type: 'boolean', example: true },
          description: 'Set to true to include wallet notifications.',
        },
      ],
      security: [
        { 'API-Key': [], 'AstppId': [], 'AstppCustomerToken': [], 'AppAccessToken': [] },
      ],
      responses: {
        '200': {
          description: 'Inbox notifications retrieved successfully.',
          content: {
            'application/json': {
              example: {
                success: true,
                message: 'Inbox notifications retrieved successfully.',
                data: [
                  {
                    reference_id: 'internal_10917',
                    id: '10917',
                    title: 'PIN Reset Code',
                    sourceSystem: 'internal',
                    message: 'Your Ambia Pay PIN reset code is 406507.',
                    channels: ['sms'],
                    priority: 'urgent',
                    status: 'queued',
                    createdAt: '2026-12-02T18:16:01.000Z',
                    isRead: true,
                    isStarred: false,
                    isArchived: false,
                    isDismissed: false,
                    readAt: '2026-12-03T09:28:48.564Z',
                    starredAt: null,
                    archivedAt: null,
                    dismissedAt: null,
                  },
                ],
                pagination: {
                  page: 1,
                  limit: 10,
                  totalItems: 10,
                  totalPages: 1,
                  hasNext: false,
                  hasPrev: false,
                },
              },
            },
          },
        },
        '400': { description: 'Invalid query parameter or notification ID.' },
        '401': { description: 'Invalid or missing API key or bearer token.' },
      },
    },
  };

  const actionMethods = [
    {
      path: '/notifications/inbox/{id}/read',
      method: 'post',
      summary: 'Mark a notification as read',
      message: 'Notification marked as read',
      description: 'Mark a notification as read using its reference_id.',
    },
    {
      path: '/notifications/inbox/{id}/star',
      method: 'post',
      summary: 'Star a notification',
      message: 'Notification starred',
      description: 'Star a notification using its reference_id.',
    },
    {
      path: '/notifications/inbox/{id}/dismiss',
      method: 'put',
      summary: 'Dismiss a notification',
      message: 'Notification dismissed',
      description: 'Dismiss a notification using its reference_id.',
    },
  ];

  actionMethods.forEach((action) => {
    document.paths[action.path] = {
      [action.method]: {
        tags: ['Notifications'],
        summary: action.summary,
        description:
          `${action.description} Use the notification response's "reference_id" as {id}; for ` +
          'example, reference_id "internal_10917" is used as `/notifications/inbox/internal_10917/...`. ' +
          'The ID must be numeric or use sourceSystem_id format.',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: 'internal_10917' },
            description: 'Notification reference_id; numeric ID or sourceSystem_id format.',
          },
        ],
        security: [
          { 'API-Key': [], 'AstppId': [], 'AstppCustomerToken': [], 'AppAccessToken': [] },
        ],
        responses: {
          '200': {
            description: action.message,
            content: {
              'application/json': {
                example: { success: true, message: action.message },
              },
            },
          },
          '400': {
            description: 'ID must be a number or use sourceSystem_id format.',
            content: {
              'application/json': {
                example: {
                  error: [
                    {
                      code: 'custom',
                      message: 'ID must be a number or in format sourceSystem_id',
                      path: ['id'],
                    },
                  ],
                },
              },
            },
          },
          '401': { description: 'Invalid or missing API key or bearer token.' },
        },
      },
    };
  });

  return document;
}

/**
 * Call this from main.ts:  setupSwagger(app);
 */
export function setupSwagger(
  app: INestApplication,
  publicUrl: string,
  appAccessExpiresInSeconds: number,
  transactionExpiresInSeconds: number,
  path = 'docs',
  stagingUrl?: string,
) {
  const document = addNotificationsToSwaggerDocument(
    SwaggerModule.createDocument(
      app,
      createSwaggerConfig(publicUrl, appAccessExpiresInSeconds, transactionExpiresInSeconds, stagingUrl),
    ),
  );

  SwaggerModule.setup(path, app, document, {
    customSiteTitle: 'AmbiaPay Customer Service API',
    customCss: swaggerCustomStyles,
    customJsStr: swaggerCustomScript,
    swaggerOptions: {
      persistAuthorization: true, // keep API key / tokens after a page refresh
      displayRequestDuration: true,
      tryItOutEnabled: true,

      // NOTE: Nest serialises this function into the page, so it must be
      // self-contained (no imports, no outer variables).
      requestInterceptor: (req: any) => {
        var vars: any = {
          '{{astpp_id}}': localStorage.getItem('swg_astpp_id') || '',
          '{{phone_number}}': localStorage.getItem('swg_phone_number') || '',
        };
        Object.keys(vars).forEach(function (k) {
          req.url = req.url.split(encodeURIComponent(k)).join(vars[k]).split(k).join(vars[k]);
          if (typeof req.body === 'string') {
            req.body = req.body.split(k).join(vars[k]);
          }
        });
        return req;
      },
    },
  });
}