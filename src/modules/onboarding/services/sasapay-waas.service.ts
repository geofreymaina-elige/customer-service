import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { AppCacheService } from '../../../core/cache/app-cache.service';
import { SasaPayLogger } from '../../../core/logging/sasapay-logger.service';
import { PersonalOnboardingDto, PersonalOnboardingConfirmDto } from '../dto/onboarding.dto';

export interface SasaPayWalletConfirmation {
  status: boolean;
  responseCode?: string;
  message: string;
  data: {
    merchantCode: string;
    accountNumber: string;
    displayName: string;
    accountStatus: 'ACTIVE' | 'AWAITING_APPROVAL' | 'AWAITING_KYC_UPLOAD';
    accountBalance: number;
  };
}

export interface SasaPayCustomerDetails {
  status: boolean;
  responseCode: string;
  message: string;
  data?: {
    profile?: {
      display_name?: string;
      mobile_number?: string;
      account_status?: string;
    };
    CustomerWallets?: Array<{
      account_number?: string;
      currency_code?: string;
      description?: string;
      account_balance_derived?: string | number;
    }>;
    merchantCode?: string;
  };
}

export interface SasaPayAccountValidationResponse {
  status: boolean;
  responseCode: string;
  message: string;
  account_details?: {
    channel_code: string;
    channel_name: string;
    account_number: string;
    account_name: string;
    account_type: number;
  };
}

@Injectable()
export class SasaPayWaasService {
  private readonly logger = new Logger(SasaPayWaasService.name);
  private readonly baseUrl: string;
  private readonly apiRootUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly merchantCode: string;
  private readonly callbackUrl: string;

  constructor(
    private readonly config: ConfigService,
    private readonly appCache: AppCacheService,
    private readonly sasaPayLogger: SasaPayLogger,
  ) {
    const configuredBaseUrl = this.config.getOrThrow<string>('sasapay.baseUrl');
    this.baseUrl = configuredBaseUrl.replace(/\/+$/, '').replace(/\/api\/v2\/waas$/i, '');
    this.apiRootUrl = this.baseUrl;
    this.clientId = this.config.getOrThrow<string>('sasapay.clientId');
    this.clientSecret = this.config.getOrThrow<string>('sasapay.clientSecret');
    this.merchantCode = this.config.getOrThrow<string>('sasapay.merchantCode');
    this.callbackUrl = this.config.getOrThrow<string>('sasapay.callbackUrl');
  }

  /**
   * Obtain SasaPay OAuth 2.0 Client Credentials token with cache
   * Token is cached until 60 seconds before expiration
   */
  async getAccessToken(): Promise<string> {
    // Check cache first
    const cachedToken = this.appCache.getSystemConfig<string>('sasapay_access_token');
    if (cachedToken) {
      return cachedToken;
    }

    // Cache miss or expired - fetch new token
    const url = `${this.apiRootUrl}/api/v2/waas/auth/token/?grant_type=client_credentials`;
    this.logProviderRequest('GET', url);
    try {
      const authHeader = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
      const response = await axios.get(url, {
        headers: {
          Authorization: `Basic ${authHeader}`,
        },
        timeout: 10000,
      });
      this.logProviderResponse(url, response.status, response.data);

      if (response.data && response.data.access_token) {
        const accessToken = response.data.access_token;
        const expiresIn = response.data.expires_in || 3600; // Default 1 hour

        // Cache token with TTL (expire 60 seconds before actual expiration for safety)
        const cacheTtl = Math.max(expiresIn - 60, 60); // At least 60 seconds
        this.appCache.setSystemConfig('sasapay_access_token', accessToken, cacheTtl);

        console.log(`[SASAPAY AUTH] New access token obtained, expires in ${expiresIn}s, cached for ${cacheTtl}s`);
        return accessToken;
      }

      throw new Error('Failed to retrieve SasaPay access token');
    } catch (error) {
      this.logProviderError(error, url);
      
      // If authentication failed, clear cache to force retry
      this.appCache.setSystemConfig('sasapay_access_token', null, 0);

      throw error;
    }
  }

  /**
   * Invalidate cached access token (useful when API returns 401)
   */
  private invalidateAccessToken(): void {
    this.appCache.setSystemConfig('sasapay_access_token', null, 0);
    console.log('[SASAPAY AUTH] Access token invalidated');
  }

  /**
   * Step 1: Initial Personal Onboarding (Sends confirmation code to customer's mobile)
   */
  async initiatePersonalOnboarding(dto: PersonalOnboardingDto): Promise<{
    status: boolean;
    responseCode: string;
    message: string;
    requestId: string;
  }> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        firstName: dto.firstName,
        middleName: dto.middleName || '',
        lastName: dto.lastName,
        countryCode: dto.countryCode,
        mobileNumber: dto.mobileNumber,
        documentNumber: dto.documentNumber,
        documentType: dto.documentType,
        email: dto.email,
        callbackUrl: this.callbackUrl,
      };
      const url = `${this.baseUrl}/api/v2/waas/personal-onboarding/`;
      this.logProviderRequest('POST', url, payload);

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: `Confirmation code sent to ${dto.mobileNumber}`,
      requestId: `mock-req-${Date.now()}`,
    }));
  }

  /**
   * Automatic Personal Onboarding Initiation (used internally by user-device onboarding)
   * Fetches customer data from DB and initiates SasaPay WaaS registration
   */
  async initiatePersonalOnboardingAuto(data: {
    customerId: number;
    firstName: string;
    middleName: string;
    lastName: string;
    countryCode: string;
    mobileNumber: string;
    documentType: string;
    documentNumber: string;
    email: string;
  }): Promise<{
    status: boolean;
    responseCode?: string;
    message: string;
    requestId: string;
  }> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        firstName: data.firstName,
        middleName: data.middleName || '',
        lastName: data.lastName,
        countryCode: data.countryCode,
        mobileNumber: data.mobileNumber,
        documentNumber: data.documentNumber,
        documentType: data.documentType,
        email: data.email,
        callbackUrl: this.callbackUrl,
      };
      const url = `${this.baseUrl}/api/v2/waas/personal-onboarding/`;
      this.logProviderRequest('POST', url, payload);

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: `Confirmation code sent to ${data.mobileNumber}`,
      requestId: `mock-req-${Date.now()}`,
    }));
  }

  /**
   * Step 2: Confirm Personal Onboarding with OTP
   */
  async confirmPersonalOnboarding(
    dto: PersonalOnboardingConfirmDto,
    requestId: string,
  ): Promise<SasaPayWalletConfirmation> {
    return this.confirmPersonalOnboardingByRequestId(requestId, dto.otp);
  }

  /**
   * Confirm Personal Onboarding by request ID and return the provider result.
   */
  async confirmPersonalOnboardingByRequestId(requestId: string, otp: string): Promise<SasaPayWalletConfirmation> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        otp,
        requestId,
      };
      const url = `${this.baseUrl}/api/v2/waas/personal-onboarding/confirmation/`;
      this.logProviderRequest('POST', url, { ...payload, otp: '[REDACTED]' });

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: 'Registration successful',
      data: {
        merchantCode: this.merchantCode,
        accountNumber: `2547${Math.floor(10000000 + Math.random() * 90000000)}`,
        displayName: 'Customer Account',
        accountStatus: 'ACTIVE',
        accountBalance: 0,
      },
    }));
  }

  isWalletLimitExceeded(errorOrResponse: unknown): boolean {
    if (!errorOrResponse || typeof errorOrResponse !== 'object') return false;

    const candidate = errorOrResponse as {
      response?: { data?: unknown };
      data?: unknown;
      responseCode?: unknown;
      message?: unknown;
    };
    const responseData = candidate.response?.data && typeof candidate.response.data === 'object'
      ? candidate.response.data as Record<string, unknown>
      : undefined;
    const nestedData = candidate.data && typeof candidate.data === 'object'
      ? candidate.data as Record<string, unknown>
      : undefined;
    const possibleResponses = [responseData, nestedData, candidate as Record<string, unknown>];

    return possibleResponses.some((response) =>
      response?.responseCode === 'SP4000'
      && typeof response.message === 'string'
      && /maximum number of wallets you can create is 2/i.test(response.message),
    );
  }

  /**
   * Step 3: Upload KYC Documents (called after OTP confirmation if accountStatus is AWAITING_KYC_UPLOAD)
   */
  async uploadKycDocuments(
    customerMobileNumber: string,
    frontImagePath: string | null | undefined,
    backImagePath: string | null | undefined,
    selfieImagePath: string | null | undefined,
    logMetadata?: Record<string, unknown>,
    onRequestStarted?: () => void,
  ): Promise<{
    status: boolean;
    responseCode: string;
    message: string;
    requestId?: string;
    request_id?: string;
  }> {
    return this.callSasaPayApi(async (token) => {
      const FormData = require('form-data');
      const fs = require('fs');

      const formData = new FormData();
      formData.append('merchantCode', this.merchantCode);
      formData.append('customerMobileNumber', customerMobileNumber);
      if (frontImagePath) formData.append('documentImageFront', fs.createReadStream(frontImagePath));
      if (backImagePath) formData.append('documentImageBack', fs.createReadStream(backImagePath));
      if (selfieImagePath) formData.append('passportSizePhoto', fs.createReadStream(selfieImagePath));
      if (!frontImagePath && !backImagePath && !selfieImagePath) {
        throw new Error('At least one KYC image must be provided.');
      }

      const url = `${this.baseUrl}/api/v2/waas/personal-onboarding/kyc/`;
      const timeoutMs = 5 * 60 * 1000;
      this.logProviderRequest('POST', url, {
        merchantCode: this.merchantCode,
        customerMobileNumber: '[REDACTED]',
        documentImageFront: frontImagePath ? '[FILE]' : undefined,
        documentImageBack: backImagePath ? '[FILE]' : undefined,
        passportSizePhoto: selfieImagePath ? '[FILE]' : undefined,
      }, logMetadata, timeoutMs);
      onRequestStarted?.();
      const response = await axios.post(url, formData, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...formData.getHeaders(),
        },
        timeout: timeoutMs,
      });
      this.logProviderResponse(url, response.status, response.data, logMetadata);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: 'Documents uploaded successfully.',
    }), logMetadata);
  }

  async getCustomerDetails(accountNumber: string, countryCode = ''): Promise<SasaPayCustomerDetails> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        accountNumber,
        countryCode,
      };
      const url = `${this.baseUrl}/api/v2/waas/customer-details/`;
      this.logProviderRequest('POST', url, payload);

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: 'Customer retrieved successfully',
      data: {
        CustomerWallets: [],
        merchantCode: this.merchantCode,
      },
    }));
  }

  async validateAccount(data: {
    channelCode: string;
    accountNumber: string;
    accountType?: number;
  }): Promise<SasaPayAccountValidationResponse> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        channelCode: data.channelCode,
        accountNumber: data.accountNumber,
        ...(data.accountType === undefined ? {} : { accountType: data.accountType }),
      };
      const url = `${this.baseUrl}/api/v2/waas/account-validation/`;
      this.logProviderRequest('POST', url, {
        ...payload,
        accountNumber: '[REDACTED]',
      });

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: false,
      responseCode: 'UNAVAILABLE',
      message: 'SasaPay account validation is unavailable.',
    }));
  }

  async updateCustomerDetails(
    accountNumber: string,
    data: {
      firstName?: string;
      middleName?: string;
      lastName?: string;
      email?: string;
      documentType?: string;
      documentNumber?: string;
      callbackUrl?: string;
    },
  ): Promise<Record<string, unknown>> {
    return this.callSasaPayApi(async (token) => {
      const payload = {
        merchantCode: this.merchantCode,
        accountNumber,
        firstName: data.firstName,
        middleName: data.middleName || '',
        lastName: data.lastName,
        email: data.email,
        documentType: data.documentType,
        documentNumber: data.documentNumber,
        callbackUrl: data.callbackUrl || this.callbackUrl,
      };
      const url = `${this.baseUrl}/api/v2/waas/customer-details/update/`;
      this.logProviderRequest('POST', url, payload);

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });
      this.logProviderResponse(url, response.status, response.data);

      return response.data;
    }, () => ({
      status: true,
      responseCode: '0',
      message: 'Customer details update submitted successfully',
    }));
  }

  private logProviderRequest(
    method: string,
    url: string,
    payload?: unknown,
    metadata?: Record<string, unknown>,
    timeoutMs?: number,
  ): void {
    const operation = this.extractOperationFromUrl(url);
    const safePayload = this.sasaPayLogger.sanitizePayload(payload);
    const requestMetadata = timeoutMs === undefined
      ? metadata
      : { ...metadata, timeoutMs };
    this.sasaPayLogger.logRequest(operation, method, url, safePayload, requestMetadata);
    
    // Also log to standard logger for console visibility
    const payloadLog = safePayload === undefined ? '' : `: ${this.formatLogData(safePayload)}`;
    const metadataLog = requestMetadata ? ` [${this.formatLogData(requestMetadata)}]` : '';
    this.logger.log(`[SASAPAY] Request ${method} ${url}${metadataLog}${payloadLog}`);
  }

  private logProviderResponse(
    url: string,
    status: number,
    data: unknown,
    metadata?: Record<string, unknown>,
  ): void {
    const operation = this.extractOperationFromUrl(url);
    const safeData = this.sasaPayLogger.sanitizePayload(data);
    this.sasaPayLogger.logResponse(operation, url, status, safeData, metadata);
    
    // Also log to standard logger for console visibility
    const metadataLog = metadata ? ` [${this.formatLogData(metadata)}]` : '';
    this.logger.log(`[SASAPAY] Response ${status} ${url}${metadataLog}: ${this.formatLogData(safeData)}`);
  }

  private logProviderError(
    error: any,
    fallbackUrl?: string,
    metadata?: Record<string, unknown>,
  ): void {
    const url = error?.config?.url || fallbackUrl || 'unknown URL';
    const status = error?.response?.status || 'NO_STATUS';
    const data = error?.response?.data ?? { message: error?.message || 'Unknown provider error' };
    const safeData = this.sasaPayLogger.sanitizePayload(data);
    const operation = this.extractOperationFromUrl(url);
    const timeoutMs = error?.config?.timeout;
    const errorCode = error?.code || 'UNKNOWN';
    
    this.sasaPayLogger.logError(operation, error, metadata);
    
    // Also log to standard logger for console visibility
    const metadataLog = metadata ? ` [${this.formatLogData(metadata)}]` : '';
    const timeoutLog = typeof timeoutMs === 'number' ? `${timeoutMs}ms` : 'unknown';
    this.logger.error(
      `[SASAPAY] Response ${status} ${url} [code=${errorCode}, timeout=${timeoutLog}]${metadataLog}: ${this.formatLogData(safeData)}`,
    );
  }

  private formatLogData(data: unknown): string {
    if (typeof data === 'string') return data;

    try {
      return JSON.stringify(data);
    } catch {
      return String(data);
    }
  }

  /**
   * Extract operation name from URL for better log categorization
   */
  private extractOperationFromUrl(url: string): string {
    if (url.includes('/auth/token')) return 'AUTH_TOKEN';
    if (url.includes('/account-validation')) return 'ACCOUNT_VALIDATION';
    if (url.includes('/personal-onboarding/confirmation')) return 'ONBOARDING_CONFIRM';
    if (url.includes('/personal-onboarding/kyc')) return 'KYC_UPLOAD';
    if (url.includes('/personal-onboarding')) return 'ONBOARDING_INITIATE';
    if (url.includes('/customer-details/update')) return 'CUSTOMER_UPDATE';
    if (url.includes('/customer-details')) return 'CUSTOMER_DETAILS';
    return 'UNKNOWN_OPERATION';
  }

  /**
   * Generic wrapper for SasaPay API calls with automatic token refresh on 401
   * @param apiCall Function that makes the API call with token
   * @param fallback Fallback function for offline/sandbox testing
   * @returns API response
   */
  private async callSasaPayApi<T>(
    apiCall: (token: string) => Promise<T>,
    fallback: () => T,
    errorMetadata?: Record<string, unknown>,
  ): Promise<T> {
    try {
      // Get cached or fresh token
      const token = await this.getAccessToken();
      
      try {
        // Attempt API call
        return await apiCall(token);
      } catch (error) {
        // If 401 Unauthorized, invalidate token and retry once
        if (error?.response?.status === 401) {
          console.warn('[SASAPAY API] 401 Unauthorized - Token expired, retrying with fresh token');
          this.invalidateAccessToken();
          
          // Get fresh token and retry
          const freshToken = await this.getAccessToken();
          return await apiCall(freshToken);
        }
        
        // Other errors - rethrow
        throw error;
      }
    } catch (error) {
      this.logProviderError(error, undefined, errorMetadata);

      throw error;
    }
  }
}
