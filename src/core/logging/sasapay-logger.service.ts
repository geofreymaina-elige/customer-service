import { Injectable } from '@nestjs/common';
import { appendFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';

export interface SasaPayLogEntry {
  timestamp: string;
  operation: string;
  method?: string;
  url?: string;
  statusCode?: number;
  requestPayload?: unknown;
  responsePayload?: unknown;
  error?: unknown;
  customerId?: number;
  applicationId?: number;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_LOG_FIELDS = new Set([
  'password',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authorization',
  'clientsecret',
  'secret',
  'otp',
  'confirmationcode',
]);

/**
 * Dedicated logger for SasaPay API interactions
 * Logs all requests, responses, callbacks, and errors to a separate file
 */
@Injectable()
export class SasaPayLogger {
  private readonly logDir: string;
  private readonly logFile: string;

  constructor() {
    // Store logs in logs/sasapay directory
    this.logDir = join(process.cwd(), 'logs', 'sasapay');
    this.ensureLogDirectory();
    
    // Create date-based log file (e.g., sasapay-2026-10-05.jsonl)
    const dateStr = new Date().toISOString().split('T')[0];
    this.logFile = join(this.logDir, `sasapay-${dateStr}.jsonl`);
  }

  private ensureLogDirectory(): void {
    if (!existsSync(this.logDir)) {
      mkdirSync(this.logDir, { recursive: true });
    }
  }

  /**
   * Log an outgoing API request to SasaPay
   */
  logRequest(operation: string, method: string, url: string, payload?: unknown, metadata?: Record<string, unknown>): void {
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation,
      method,
      url,
      requestPayload: this.sanitizePayload(payload),
      metadata,
    };

    this.writeLog(entry);
    console.log(`[SASAPAY-API] → ${method} ${url} [${operation}]`);
  }

  /**
   * Log an API response from SasaPay
   */
  logResponse(operation: string, url: string, statusCode: number, response?: unknown, metadata?: Record<string, unknown>): void {
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation,
      url,
      statusCode,
      responsePayload: this.sanitizePayload(response),
      metadata,
    };

    this.writeLog(entry);
    console.log(`[SASAPAY-API] ← ${statusCode} ${url} [${operation}]`);
  }

  /**
   * Log an incoming callback from SasaPay
   */
  logCallback(callbackPayload: unknown, customerId?: number, applicationId?: number, metadata?: Record<string, unknown>): void {
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation: 'CALLBACK_RECEIVED',
      customerId,
      applicationId,
      responsePayload: this.sanitizePayload(callbackPayload),
      metadata,
    };

    this.writeLog(entry);
    console.log(`[SASAPAY-CALLBACK] Received callback for customer ${customerId}`);
  }

  /**
   * Log a KYC image upload operation
   */
  logImageUpload(
    customerId: number,
    applicationId: number,
    submissionId: string,
    documentTypes: string[],
    statusCode?: number,
    response?: unknown,
    error?: unknown,
  ): void {
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation: 'KYC_IMAGE_UPLOAD',
      customerId,
      applicationId,
      statusCode,
      responsePayload: this.sanitizePayload(response),
      error: error ? this.sanitizePayload(error) : undefined,
      metadata: {
        submissionId,
        documentTypes,
      },
    };

    this.writeLog(entry);
    if (error) {
      console.error(
        `[SASAPAY-KYC] Image upload failed for customer ${customerId}:`,
        this.sanitizePayload(error),
      );
    } else {
      console.log(`[SASAPAY-KYC] Image upload completed for customer ${customerId} [${statusCode}]`);
    }
  }

  logIncomingImageUpload(
    customerId: number,
    documentType: string | undefined,
    files: Array<{ fieldname: string; mimetype: string; size: number }>,
  ): void {
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation: 'KYC_IMAGE_UPLOAD_RECEIVED',
      customerId,
      requestPayload: {
        documentType,
        fileCount: files.length,
        files: files.map(({ fieldname, mimetype, size }) => ({ fieldname, mimetype, size })),
      },
    };

    this.writeLog(entry);
    console.log(`[SASAPAY-KYC] Received image upload for customer ${customerId} (${files.length} files)`);
  }

  /**
   * Log an error during SasaPay operations
   */
  logError(operation: string, error: unknown, metadata?: Record<string, unknown>): void {
    const errorInfo = this.sanitizePayload(this.extractErrorInfo(error));
    const entry: SasaPayLogEntry = {
      timestamp: new Date().toISOString(),
      operation,
      error: errorInfo,
      statusCode: this.extractStatusCode(error),
      metadata,
    };

    this.writeLog(entry);
    console.error(`[SASAPAY-ERROR] ${operation}:`, errorInfo);
  }

  /**
   * Sanitize sensitive data from payloads
   */
  sanitizePayload(payload: unknown): unknown {
    return this.sanitizeValue(payload, new WeakSet<object>());
  }

  private sanitizeValue(payload: unknown, seen: WeakSet<object>): unknown {
    if (typeof payload === 'string') {
      try {
        return this.sanitizeValue(JSON.parse(payload), seen);
      } catch {
        return payload;
      }
    }

    if (payload === null || typeof payload !== 'object') {
      return payload;
    }

    if (seen.has(payload)) {
      return '[Circular]';
    }
    seen.add(payload);

    try {
      if (Array.isArray(payload)) {
        return payload.map((value) => this.sanitizeValue(value, seen));
      }

      const sanitized: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(payload)) {
        const normalizedField = field.replace(/[^a-z0-9]/gi, '').toLowerCase();
        sanitized[field] = SENSITIVE_LOG_FIELDS.has(normalizedField)
          ? '[REDACTED]'
          : this.sanitizeValue(value, seen);
      }
      return sanitized;
    } finally {
      seen.delete(payload);
    }
  }

  /**
   * Extract error information for logging
   */
  private extractErrorInfo(error: unknown): unknown {
    if (error instanceof Error) {
      return {
        name: error.name,
        message: error.message,
        stack: error.stack,
        // Include axios error details if present
        ...(error as any).response?.data && { responseData: (error as any).response.data },
        ...(error as any).config?.url && { url: (error as any).config.url },
        ...(error as any).config?.method && { method: (error as any).config.method },
        ...(error as any).code && { code: (error as any).code },
        ...(typeof (error as any).config?.timeout === 'number' && {
          timeoutMs: (error as any).config.timeout,
        }),
      };
    }

    return error;
  }

  /**
   * Extract HTTP status code from error if available
   */
  private extractStatusCode(error: unknown): number | undefined {
    if (error && typeof error === 'object' && 'response' in error) {
      const response = (error as any).response;
      if (response && 'status' in response) {
        return response.status;
      }
    }
    return undefined;
  }

  /**
   * Write log entry to file as JSON Lines format
   */
  private writeLog(entry: SasaPayLogEntry): void {
    try {
      const logLine = JSON.stringify(this.sanitizePayload(entry)) + '\n';
      appendFileSync(this.logFile, logLine, 'utf8');
    } catch (error) {
      console.error('[SASAPAY-LOGGER] Failed to write log:', error);
    }
  }
}
