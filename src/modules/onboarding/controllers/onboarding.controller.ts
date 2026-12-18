import { BadGatewayException, ConflictException, Controller, Post, Body, Req, HttpCode, HttpStatus, UseGuards, UnauthorizedException, Delete } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiSecurity, ApiBody, ApiExcludeEndpoint } from '@nestjs/swagger';
import { Request } from 'express';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { OnboardingService } from '../services/onboarding.service';
import { SasaPayWalletConfirmation, SasaPayWaasService } from '../services/sasapay-waas.service';
import { SasaPayKycService } from '../services/sasapay-kyc.service';
import { PinAuthService } from '../../auth/services/pin-auth.service';
import { DeviceLogoutService } from '../../devices/services/device-logout.service';
import { DeviceGatekeeperService } from '../../devices/services/device-gatekeeper.service';
import {
  OnboardUserDeviceDto,
  PersonalOnboardingDto,
  PersonalOnboardingConfirmDto,
  ConfirmWalletOtpDto,
  SasaPayOnboardingCallbackDto,
} from '../dto/onboarding.dto';
import { VerifyPinDto, ExchangePinForTransactionTokenDto } from '../../auth/dto/pin-auth.dto';
import { InitiateDeviceLogoutDto, VerifyDeviceLogoutDto } from '../../devices/dto/device.dto';
import { MessageService } from '../../../core/messages/message.service';
import { AstppTokenGuard } from '../../../core/auth/astpp-token.guard';
import { PinAstppTokenGuard } from '../../../core/auth/pin-astpp-token.guard';
import { AuthGuard } from '../../../core/auth/auth.guard';
import { SecureJwtService, TokenPayload } from '../../../core/auth/jwt.service';
import { KafkaNotificationService } from '../../../core/notifications/kafka-notification.service';
import { DatabaseService } from '../../../core/database/database.service';
import { JobService } from '../../../core/jobs/job.service';
import { CurrentUser, AuthenticatedUser } from '../../../core/auth/current-user.decorator';
import { Public } from '../../../core/auth/public.decorator';
import { SasaPayLogger } from '../../../core/logging/sasapay-logger.service';
import { Logger } from '@nestjs/common';

@Controller('')
export class OnboardingController {
  private readonly logger = new Logger(OnboardingController.name);

  constructor(
    private readonly onboardingService: OnboardingService,
    private readonly sasapayWaas: SasaPayWaasService,
    private readonly sasaPayKyc: SasaPayKycService,
    private readonly pinAuthService: PinAuthService,
    private readonly deviceLogoutService: DeviceLogoutService,
    private readonly deviceGatekeeper: DeviceGatekeeperService,
    private readonly messages: MessageService,
    private readonly db: DatabaseService,
    private readonly jobService: JobService,
    private readonly config: ConfigService,
    private readonly jwtService: SecureJwtService,
    private readonly notifications: KafkaNotificationService,
    private readonly sasaPayLogger: SasaPayLogger,
  ) {}

  /**
   * Register new device + start wallet (was POST api/v1/onboarding/user-device)
   */
  @ApiTags('Onboarding')
  @ApiOperation({
    summary: 'Register device and start wallet creation / session refresh',
    description: `Register a new device or refresh a returning customer session.

**CRITICAL:** Always call this endpoint every time the customer returns to or opens the app. It returns a fresh general App Access Token in \`token.accessToken\` required for subsequent API requests.

**Purpose**
- For new customers (or when onboarding status is "start_onboarding"): registers the device and initiates wallet creation (sending OTP).
- For returning customers: authenticates the device and returns a fresh App Access Token.

**Authentication** X-API-Key + X-Astpp-Token

**Response Fields**
- otpPending: true → OTP has been sent, redirect to OTP verification screen
- otpPending: false → Wallet already exists, check isWalletPinSet
  - isWalletPinSet: false → Redirect to PIN setup screen  
  - isWalletPinSet: true → Proceed to home screen
- token.accessToken → Fresh App Access Token for subsequent API calls

**Flow**
1. Call this endpoint with device details
2. System creates wallet and sends OTP (if no wallet exists), or returns a fresh access token
3. Store the accessToken for future API calls
4. If otpPending=true, show OTP screen
5. If otpPending=false and isWalletPinSet=false, show PIN setup screen`
  })
  @ApiSecurity('API-Key')
  @ApiSecurity('ASTPP-Token')
  @ApiBody({
    description: 'Device registration details',
    schema: {
      example: {
        astpp_id: '31553',
        device_identifier: 'SAM-S23-DEVICE-UUID-10492',
        mobile_type: 'android',
        device_model: 'Samsung Galaxy S23',
        device_os: 'Android 14',
        app_version: '2.4.1'
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'Device registered successfully',
    schema: {
      example: {
        success: true,
        message: 'Welcome! Your customer profile and account have been created.',
        data: {
          user: {
            userId: 'b286d010-8e02-4e3a-aa23-993354f1a2ca',
            astppId: 31553,
            phoneNumber: '254711470771',
            firstName: 'Jeff',
            lastName: 'Jeff',
            isWalletPinSet: true
          },
          token: {
            accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
            tokenType: 'Bearer',
            expiresInSeconds: 2592000
          },
          otpPending: false
        }
      }
    }
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid ASTPP token',
    schema: {
      example: {
        success: false,
        message: 'Invalid ASTPP token.',
        code: 'UNAUTHORIZED'
      }
    }
  })
  @ApiResponse({ status: 409, description: "Identity document has reached SasaPay's wallet limit." })
  @Post('api/v2/auth/sessions/device')
  @UseGuards(AstppTokenGuard)
  @HttpCode(HttpStatus.OK)
  async onboardUserDevice(@Body() dto: OnboardUserDeviceDto, @Req() req: Request) {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',').shift()?.trim() || req.ip || '127.0.0.1';
    const result = await this.onboardingService.onboardUserDevice(dto, ip);
    const { statusMessage, ...data } = result;

    return {
      success: true,
      message: statusMessage,
      data,
    };
  }

  /**
   * Exchange PIN for a transaction token (with registered phone)
   * Uses Bearer token authentication from an existing session
   */
  @ApiTags('Onboarding')
  @ApiOperation({
    summary: 'Verify PIN and get transaction token',
    description: `Verify customer's PIN and receive a short-lived transaction token.

**Purpose**
This endpoint must be called before performing sensitive operations like checking balance or making transfers.

**Authentication** X-API-Key + Bearer (App Access Token)

**Response**
Returns a 10-minute transaction token that grants access to sensitive endpoints.

**Flow**
1. Customer enters PIN
2. Call this endpoint with PIN and device details
3. Receive transaction token
4. Use transaction token for GET /customers/me/balance
5. Token expires after 10 minutes, must re-verify PIN`
  })
  @ApiSecurity('API-Key')
  @ApiSecurity('AppAccessToken')
  @ApiBody({
    description: 'PIN and device details',
    schema: {
      example: {
        pin: '1234',
        device: {
          device_identifier: 'SAM-S23-DEVICE-UUID-10492',
          mobile_type: 'android',
          device_model: 'Samsung Galaxy S23',
          device_os: 'Android 14',
          app_version: '2.4.1'
        }
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'PIN verified successfully, transaction token issued',
    schema: {
      example: {
        success: true,
        message: 'PIN verified successfully.',
        data: {
          transactionToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
          tokenType: 'Bearer',
          expiresInSeconds: 600
        }
      }
    }
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid PIN or too many attempts',
    schema: {
      example: {
        success: false,
        message: 'Invalid PIN. 2 attempts remaining.',
        code: 'INVALID_PIN'
      }
    }
  })
  @Post('api/v2/auth/transaction-tokens')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async exchangePinForTransactionToken(
    @CurrentUser() user: AuthenticatedUser, 
    @Body() dto: ExchangePinForTransactionTokenDto, 
    @Req() req: Request
  ) {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',').shift()?.trim() || req.ip || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || '';

    // Fetch the customer's ASTPP ID
    const customer = await this.db.queryOne<{ astpp_id: string }>(
      `SELECT astpp_id FROM customers WHERE id = $1`,
      [user.id]
    );

    if (!customer?.astpp_id) {
      throw new UnauthorizedException('Customer ASTPP ID not found.');
    }

    // Create a VerifyPinDto with the user's ASTPP ID
    const verifyDto: VerifyPinDto = {
      astpp_id: String(customer.astpp_id),
      pin: dto.pin,
      device_identifier: dto.device.device_identifier,
      device_model: dto.device.device_model,
      mobile_type: dto.device.mobile_type,
    };

    const result = await this.pinAuthService.verifyPin(verifyDto, ip, userAgent);

    return {
      success: true,
      message: this.messages.get('auth.pin.verifySuccess'),
      data: result,
    };
  }

  /**
   * Sign in new phone (recovery, start OTP) - moved from DeviceController
   * Requires astpp_id in body and X-Astpp-Token header
   */
  @Post('api/v2/auth/sessions/recovery')
  @UseGuards(AstppTokenGuard)
  @HttpCode(HttpStatus.OK)
  @ApiTags('Device and Logout Management')
  @ApiSecurity('API-Key')
  @ApiSecurity('ASTPP-Token')
  @ApiOperation({
    summary: 'Start new-device recovery',
    description: 'Use this when the customer cannot sign out from their current device. Requires the customer ASTPP ID, registered KYC identity document number, PIN, and details for the new device. A one-time code is sent to the registered phone. This step does not yet revoke the previous device; complete recovery by verifying the OTP.',
  })
  @ApiBody({
    description: 'Customer identity verification and new device details.',
    schema: {
      example: {
        astpp_id: '31553',
        id_number: '12345678',
        pin: '1234',
        device: {
          device_identifier: 'SAM-S23-DEVICE-UUID-10492',
          device_model: 'Samsung Galaxy S23',
          device_os: 'Android 14',
          mobile_type: 'android',
          app_version: '2.4.1',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Identity verified. An OTP was sent to the registered phone; submit it to the recovery OTP endpoint.',
    schema: {
      example: {
        success: true,
        message: 'Device logout initiated. OTP sent to your registered phone.',
        data: {
          sessionToken: 'recovery-session-token',
          maskedPhone: '****0771',
          expiresInMinutes: 5,
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'ASTPP token, identity document number, or PIN is invalid.' })
  @ApiResponse({ status: 423, description: 'Customer PIN is locked.' })
  async initiateLogout(@Body() dto: InitiateDeviceLogoutDto) {
    const data = await this.deviceLogoutService.initiateLogout(dto);
    
    return {
      success: true,
      message: this.messages.get('devices.logoutInitiated'),
      data,
    };
  }

  /**
   * Recovery OTP verify + new device register - moved from DeviceController
   */
  @Post('api/v2/auth/sessions/recovery-otp')
  @HttpCode(HttpStatus.OK)
  @ApiTags('Device and Logout Management')
  @ApiSecurity('API-Key')
  @ApiOperation({
    summary: 'Verify recovery OTP and activate the new device',
    description: 'Completes new-device recovery using the session token and OTP returned by the recovery start endpoint. On success, the prior active device sessions are revoked, the submitted device becomes the single active device, and a new App Access Token is returned.',
  })
  @ApiBody({
    description: 'Recovery session token, six-digit OTP, and the same new-device details provided when starting recovery.',
    schema: {
      example: {
        sessionToken: 'recovery-session-token',
        otp: '123456',
        device: {
          device_identifier: 'SAM-S23-DEVICE-UUID-10492',
          device_model: 'Samsung Galaxy S23',
          device_os: 'Android 14',
          mobile_type: 'android',
          app_version: '2.4.1',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'OTP verified, previous active devices revoked, and new device activated.',
    schema: {
      example: {
        success: true,
        message: 'Device recovery completed successfully.',
        data: {
          loggedOut: true,
          token: {
            accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
            tokenType: 'Bearer',
          },
        },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'OTP or recovery session is invalid or expired.' })
  @ApiResponse({ status: 401, description: 'OTP verification failed.' })
  async verifyLogout(@Body() dto: VerifyDeviceLogoutDto, @Req() req: Request) {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',').shift()?.trim() || req.ip || '127.0.0.1';
    const result = await this.deviceLogoutService.verifyOtpAndLogout(dto, ip);

    return {
      success: true,
      message: this.messages.get('devices.logoutVerified'),
      data: result,
    };
  }

  /**
   * Sign out all devices (revokes all active sessions for this customer)
   * Idempotent - succeeds even if session is already revoked
   */
  @Delete('api/v2/auth/sessions/current')
  @HttpCode(HttpStatus.OK)
  @ApiTags('Device and Logout Management')
  @ApiSecurity('API-Key')
  @ApiSecurity('AppAccessToken')
  @ApiOperation({
    summary: 'Sign out and revoke all customer device sessions',
    description: 'Call this from the currently signed-in device with its valid, unexpired App Access Token to revoke all active sessions. The customer should then sign in on the new device. If the current device or its token is unavailable, use the new-device recovery flow instead. For safety, a missing or invalid token returns a success-shaped “No active sessions to revoke” response but does not revoke sessions.',
  })
  @ApiResponse({
    status: 200,
    description: 'Sessions revoked, or no sessions were revoked because there was no valid token or no active session.',
    schema: {
      example: {
        success: true,
        message: 'All sessions revoked successfully (1 device)',
      },
    },
  })
  async revokeAllSessions(@Req() req: Request) {
    // Manually extract and verify token (without requiring active device)
    const authHeader = req.headers['authorization'];
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return {
        success: true,
        message: 'No active sessions to revoke',
      };
    }

    const token = authHeader.substring(7);
    
    let customerId: number;
    let payload: TokenPayload;
    try {
      // Verify token but don't check device status
      payload = this.jwtService.verifyToken(token);
    } catch (error) {
      // Token is invalid or expired - that's fine, nothing to revoke
      return {
        success: true,
        message: 'No active sessions to revoke',
      };
    }

    if (payload.astppId !== undefined && payload.customerId !== undefined) {
      return {
        success: true,
        message: 'No active sessions to revoke',
      };
    }

    if (payload.astppId !== undefined && Number.isInteger(payload.astppId)) {
      const customer = await this.db.queryOne<{ id: number }>(
        `SELECT id FROM customers WHERE astpp_id = $1`,
        [payload.astppId]
      );
      if (!customer) {
        return {
          success: true,
          message: 'No active sessions to revoke',
        };
      }
      customerId = customer.id;
    } else if (payload.customerId !== undefined && Number.isInteger(payload.customerId)) {
      customerId = payload.customerId;
    } else {
      return {
        success: true,
        message: 'No active sessions to revoke',
      };
    }

    // Revoke ALL active devices for this customer (idempotent)
    const result = await this.db.query(
      `UPDATE customer_devices 
       SET status = 'revoked', revoked_at = NOW(), updated_at = NOW() 
       WHERE customer_id = $1 AND status = 'active'
       RETURNING id`,
      [customerId]
    );

    const revokedCount = result.rowCount || 0;

    // Log the revocation only if we actually revoked something
    if (revokedCount > 0) {
      await this.db.query(
        `INSERT INTO customer_activity_logs (customer_id, event_type, actor_type, actor_id, details)
         VALUES ($1, 'ALL_DEVICES_REVOKED', 'CUSTOMER', $2, $3::jsonb)`,
        [customerId, String(customerId), JSON.stringify({ revokedCount, reason: 'Manual sign out' })]
      );
    }

    return {
      success: true,
      message: revokedCount > 0 
        ? `All sessions revoked successfully (${revokedCount} device${revokedCount !== 1 ? 's' : ''})` 
        : 'No active sessions to revoke',
    };
  }

  /**
   * Confirm wallet OTP (was POST api/v1/onboarding/personal/confirm)
   * Now uses Bearer token authentication
   */
  @ApiTags('Onboarding')
  @ApiOperation({
    summary: 'Verify OTP and activate wallet',
    description: `Verify the OTP code sent to customer's phone after device registration.

**Purpose**
After POST /sessions/device returns otpPending=true, customer receives an OTP via SMS.
This endpoint verifies that OTP and activates the wallet.

**Authentication** X-API-Key + Bearer (App Access Token from device registration)

**Response**
Success indicates wallet activation is being processed. Customer should wait briefly then check onboarding status.

**Flow**
1. Customer receives OTP via SMS
2. Customer enters OTP in app
3. Call this endpoint with OTP
4. System processes wallet activation (async)
5. After a few seconds, call GET /onboarding-status to check if wallet is active`
  })
  @ApiSecurity('API-Key')
  @ApiSecurity('AppAccessToken')
  @ApiBody({
    description: 'OTP code received via SMS',
    schema: {
      example: {
        otp: '123456'
      }
    }
  })
  @ApiResponse({
    status: 202,
    description: 'OTP verification in progress',
    schema: {
      example: {
        success: true,
        message: 'OTP confirmation is being processed. Your wallet will be ready shortly.',
        data: {
          jobId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
          status: 'processing'
        }
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'Wallet already exists (idempotent response)',
    schema: {
      example: {
        success: true,
        message: 'Your wallet has already been created.',
        data: {
          accountNumber: '1881181',
          alreadyExists: true
        }
      }
    }
  })
  @ApiResponse({
    status: 400,
    description: 'No pending onboarding found',
    schema: {
      example: {
        success: false,
        message: 'No pending onboarding found for this customer. Please initiate onboarding first.'
      }
    }
  })
  @ApiResponse({ status: 409, description: "Identity document has reached SasaPay's wallet limit." })
  @ApiResponse({
    status: 502,
    description: 'SasaPay could not verify the OTP.',
    schema: {
      example: {
        success: false,
        message: 'We could not verify this OTP. Please check the code and try again.',
      },
    },
  })
  @Post('api/v2/auth/wallet-verifications')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async confirmPersonalOnboarding(@CurrentUser() user: AuthenticatedUser, @Body() dto: ConfirmWalletOtpDto) {
    // --- 1. Look up customer and validate ---
    const appRow = await this.db.queryOne(
      `SELECT ca.id AS pg_app_id, ca.sasapay_request_id, ca.sasapay_account_number, ca.astpp_id, c.id AS customer_id
       FROM customer_applications ca
       JOIN customers c ON c.id = ca.customer_id
       WHERE c.id = $1
       LIMIT 1`,
      [user.id],
    );

    if (!appRow?.sasapay_request_id) {
      if (appRow?.customer_id) {
        await this.writeAuditLog(appRow.customer_id, 'SASAPAY_PERSONAL_ONBOARDING_MISSING_REQUEST', {
          customerId: user.id,
          reason: 'No pending onboarding found for this customer. Please initiate onboarding first.',
        });
      }

      return {
        success: false,
        message: 'No pending onboarding found for this customer. Please initiate onboarding first.',
      };
    }

    const customerId = appRow.customer_id;
    const requestId: string = appRow.sasapay_request_id;

    // --- 2. IDEMPOTENCY CHECK: Return existing wallet if already created ---
    if (appRow.sasapay_account_number) {
      this.logger.log(
        `[OTP CONFIRM] Customer ${customerId} already has SasaPay account ${appRow.sasapay_account_number}. Returning existing wallet.`,
      );

      await this.writeAuditLog(customerId, 'SASAPAY_OTP_DUPLICATE_ATTEMPT', {
        customerId: user.id,
        existingAccountNumber: appRow.sasapay_account_number,
        reason: 'OTP confirmation already processed for this customer.',
      });

      return {
        success: true,
        message: 'Your wallet has already been created.',
        data: {
          accountNumber: appRow.sasapay_account_number,
          alreadyExists: true,
        },
      };
    }

    // Confirm with SasaPay before acknowledging the OTP so definitive provider
    // rejections can be returned to the customer immediately.
    let providerConfirmation: SasaPayWalletConfirmation;
    try {
      providerConfirmation = await this.sasapayWaas.confirmPersonalOnboardingByRequestId(requestId, dto.otp);
    } catch (error) {
      if (!this.sasapayWaas.isWalletLimitExceeded(error)) {
        throw new BadGatewayException(this.messages.get('wallets.onboarding.otpVerificationUnavailable'));
      }

      await this.onboardingService.recordWalletLimitReached(customerId, 'otp_verification');
      throw new ConflictException(this.messages.get('wallets.onboarding.walletLimitReached.body'));
    }

    if (this.sasapayWaas.isWalletLimitExceeded(providerConfirmation)) {
      await this.onboardingService.recordWalletLimitReached(
        customerId,
        'otp_verification',
        providerConfirmation.responseCode || 'SP4000',
      );
      throw new ConflictException(this.messages.get('wallets.onboarding.walletLimitReached.body'));
    }

    if (!providerConfirmation.status) {
      throw new BadGatewayException(this.messages.get('wallets.onboarding.otpVerificationFailed'));
    }

    // The provider has accepted the OTP. Persist its result asynchronously so
    // database retries never submit the same OTP to SasaPay again.
    const jobUuid = await this.jobService.enqueue('sasapay_otp_confirmation', {
      customerId,
      astppId: appRow.astpp_id,
      applicationId: appRow.pg_app_id,
      requestId,
      providerConfirmation,
    });

    await this.writeAuditLog(customerId, 'SASAPAY_OTP_JOB_QUEUED', {
      customerId: user.id,
      requestId,
      jobUuid,
      jobType: 'sasapay_otp_confirmation',
      reason: 'OTP confirmation enqueued for processing',
    });

    this.logger.log(`[OTP CONFIRM] Enqueued sasapay_otp_confirmation job ${jobUuid} for customer ${customerId}`);

    return {
      success: true,
      message: 'OTP confirmation is being processed. Your wallet will be ready shortly.',
      data: {
        jobId: jobUuid,
        status: 'processing',
      },
    };
  }

  /**
   * SasaPay webhook callback (was POST api/v1/onboarding/callback/sasapay)
   */
  @ApiExcludeEndpoint()
  @Public()
  @Post('webhooks/v1/sasapay')
  @HttpCode(HttpStatus.OK)
  async handleSasaPayCallback(
    @Body() dto: SasaPayOnboardingCallbackDto,
    @Req() req: Request,
  ) {
    this.sasaPayLogger.logCallback(dto);
    const callbackPayload = dto as SasaPayOnboardingCallbackDto & Record<string, unknown>;
    this.verifySasaPayCallback(req, dto);
    const callbackAccountNumber = this.callbackValue(callbackPayload, 'account_number', 'accountNumber');
    const callbackAccountStatus = this.callbackValue(callbackPayload, 'account_status', 'accountStatus');
    const signedPaymentReference = this.callbackValue(callbackPayload, 'payment_reference', 'paymentReference');
    const transactionCode = this.callbackValue(
      callbackPayload,
      'sasapay_transaction_code',
      'sasapayTransactionCode',
      'transactionCode',
    );
    const callbackReceipt = await this.db.query(
      `INSERT INTO sasapay_kyc_callback_receipts (
         account_number,
         account_status,
         payment_reference,
         transaction_code,
         callback_payload,
         received_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
       RETURNING id`,
      [
        callbackAccountNumber,
        callbackAccountStatus || null,
        signedPaymentReference || null,
        transactionCode || null,
        JSON.stringify(callbackPayload),
      ],
    );

    const application = await this.db.queryOne(
      `SELECT id, customer_id, kyc_status
       FROM customer_applications
       WHERE sasapay_account_number = $1
         AND sasapay_account_number IS NOT NULL
         AND sasapay_account_status IS NOT NULL
       LIMIT 1`,
      [callbackAccountNumber],
    );

    if (!application) {
      this.logger.warn(
        `[SASAPAY CALLBACK] Ignored callback for account ${callbackAccountNumber}: no confirmed wallet onboarding found`,
      );
      return {
        success: true,
        processed: false,
        message: 'Callback ignored because no confirmed wallet onboarding exists for this account.',
      };
    }

    const callbackReceiptId = callbackReceipt.rows[0]?.id;
    if (callbackReceiptId) {
      await this.db.query(
        `UPDATE sasapay_kyc_callback_receipts
         SET customer_application_id = $1
         WHERE id = $2`,
        [application.id, callbackReceiptId],
      );
    }

    await this.db.query(
      `UPDATE customer_applications
       SET sasapay_account_status = $1,
           kyc_status = CASE WHEN $1 = 'REJECTED' THEN 'pending' ELSE kyc_status END,
           rejection_reason = CASE WHEN $1 = 'REJECTED' THEN $3 ELSE rejection_reason END,
           reviewer_notes = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewer_notes END,
           reviewed_by = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewed_by END,
           reviewed_at = CASE WHEN $1 = 'REJECTED' THEN NULL ELSE reviewed_at END,
           updated_at = NOW()
         WHERE id = $2
         AND sasapay_account_number IS NOT NULL`,
      [callbackAccountStatus, application.id, dto.description || null],
    );

    const callbackResult = await this.sasaPayKyc.recordCallbackEvent(
      application.customer_id,
      callbackAccountStatus,
      dto.description,
      callbackPayload,
      signedPaymentReference,
    );

    // Get customer details for notification
    const customer = await this.db.queryOne(
      `SELECT id, astpp_id, phone_number, email FROM customers WHERE id = $1`,
      [application.customer_id]
    );

    // A rejection is first reviewed by an admin; do not prompt the customer here.
    if (customer && callbackResult.processed && callbackAccountStatus === 'APPROVED') {
      await this.notifications.sendWalletOnboardingNotification(
        String(customer.astpp_id),
        'approved',
        callbackAccountNumber,
        dto.description || undefined,
        customer.phone_number,
        customer.email,
      );
    }

    this.logger.log(
      `[SASAPAY CALLBACK] Processed ${callbackAccountStatus} for customer ${application.customer_id}`,
    );
    return {
      success: true,
      processed: callbackResult.processed,
      message: callbackResult.processed ? 'Callback received and processed' : 'Duplicate callback ignored',
    };
  }

  private maskPhoneNumber(phoneNumber: string): string {
    if (!phoneNumber || phoneNumber.length <= 6) return 'your registered phone number';

    return `${phoneNumber.slice(0, 3)}${'*'.repeat(phoneNumber.length - 6)}${phoneNumber.slice(-3)}`;
  }

  private async writeAuditLog(customerId: number, eventType: string, details: Record<string, unknown>): Promise<void> {
    await this.db.query(
      `INSERT INTO customer_activity_logs (customer_id, event_type, actor_type, actor_id, details, created_at)
       VALUES ($1, $2, 'SYSTEM', 'ONBOARDING_CONTROLLER', $3::jsonb, NOW())`,
      [customerId, eventType, details],
    );
  }

  private verifySasaPayCallback(req: Request, dto: SasaPayOnboardingCallbackDto): void {
    const configuredIps = this.config.getOrThrow<string[]>('sasapay.callbackSecurity.allowedIps');
    const sourceIp = this.normalizeIp(req.socket.remoteAddress || req.ip);
    const allowed = configuredIps.map((ip) => this.normalizeIp(ip)).includes(sourceIp);

    if (!allowed) {
      this.logger.warn(`[SASAPAY CALLBACK] Rejected request from IP ${sourceIp || 'unknown'}`);
      throw new UnauthorizedException('Callback source is not allowed.');
    }

    const signatureHeader = req.header('X-SasaPay-Signature');
    if (!signatureHeader) {
      this.logger.warn('[SASAPAY CALLBACK] Rejected request without signature');
      throw new UnauthorizedException('Callback signature is required.');
    }

    const payload = dto as SasaPayOnboardingCallbackDto & Record<string, unknown>;
    const transactionCode = this.callbackValue(payload, 'sasapay_transaction_code', 'sasapayTransactionCode', 'transactionCode');
    const merchantCode = this.callbackValue(payload, 'merchant_code', 'merchantCode');
    const accountNumber = this.callbackValue(payload, 'account_number', 'accountNumber');
    const paymentReference = this.callbackValue(payload, 'payment_reference', 'paymentReference');
    const amount = this.callbackValue(payload, 'amount');

    if (!transactionCode || !merchantCode || !accountNumber || !paymentReference || amount === undefined) {
      throw new UnauthorizedException('Callback payload is incomplete.');
    }

    const message = `${transactionCode}-${merchantCode}-${accountNumber}-${paymentReference}-${amount}`;
    const expectedSignature = crypto
      .createHmac('sha512', this.config.getOrThrow<string>('sasapay.clientId'))
      .update(message, 'utf8')
      .digest('hex');

    const provided = signatureHeader.trim().toLowerCase();
    const expected = expectedSignature.toLowerCase();
    const signaturesMatch = provided.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));

    if (!signaturesMatch) {
      this.logger.warn(`[SASAPAY CALLBACK] Rejected invalid signature for account ${accountNumber}`);
      throw new UnauthorizedException('Invalid callback signature.');
    }
  }

  private callbackValue(payload: Record<string, unknown>, ...keys: string[]): string | undefined {
    for (const key of keys) {
      const value = payload[key];
      if (value !== undefined && value !== null) return String(value);
    }

    return undefined;
  }

  private normalizeIp(ip: string | undefined): string {
    return (ip || '').replace(/^::ffff:/, '').trim();
  }
}
