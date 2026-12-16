import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { JobService } from '../core/jobs/job.service';
import { WaasOnboardingJobService, OnboardingJobPayload } from '../modules/onboarding/services/waas-onboarding-job.service';
import { SasaPayKycService } from '../modules/onboarding/services/sasapay-kyc.service';
import { SasaPayWaasService } from '../modules/onboarding/services/sasapay-waas.service';
import { OnboardingService } from '../modules/onboarding/services/onboarding.service';
import * as os from 'os';

@Injectable()
export class JobsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsWorker.name);
  private isRunning = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly workerId = `${os.hostname()}-${process.pid}`;

  constructor(
    private readonly jobService: JobService,
    private readonly waasOnboardingJob: WaasOnboardingJobService,
    private readonly sasaPayKyc: SasaPayKycService,
    private readonly sasapayWaas: SasaPayWaasService,
    private readonly onboardingService: OnboardingService,
  ) {}

  async onModuleInit() {
    this.isRunning = true;
    this.logger.log(`[JOBS WORKER] Initialized customer management worker ${this.workerId}`);
    this.logger.log('[JOBS WORKER] Checking for pending jobs at startup');
    await this.pollLoop();
  }

  onModuleDestroy() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
    }
  }

  private async pollLoop() {
    if (!this.isRunning) return;

    try {
      await this.sasaPayKyc.enqueueApprovedSubmission();
      const job = await this.jobService.claimNextJob(this.workerId);
      if (job) {
        this.logger.log(`[JOBS WORKER] Found pending job ${job.job_type} (${job.uuid})`);
        this.logger.log(`[JOBS WORKER] Processing job ${job.job_type} (${job.uuid})`);
        await this.processJob(job);
      }
    } catch (error) {
      this.logger.error(`[JOBS WORKER] Error in job poll loop: ${error?.message}`);
    }

    if (this.isRunning) {
      this.timer = setTimeout(() => this.pollLoop(), 3000); // Poll every 3s
    }
  }

  private async processJob(job: any) {
    try {
      if (job.job_type === 'sasapay_waas_onboarding') {
        const payload = job.payload as OnboardingJobPayload;
        this.logger.log(
          `[WAAS JOB] Starting onboarding job ${job.uuid} (id=${job.id}, attempt=${job.attempts}/${job.max_attempts}, customerId=${payload.customerId}, astppId=${payload.astppId})`,
        );
      }

      switch (job.job_type) {
        // -----------------------------------------------------------------------
        // SasaPay WaaS: Step 1 — Initiate onboarding (sends OTP)
        // -----------------------------------------------------------------------
        case 'sasapay_waas_onboarding': {
          const payload = job.payload as OnboardingJobPayload;
          this.logger.log(`[WAAS JOB] Step 1 — initiating WaaS for customer ${payload.customerId}`);
          const outcome = await this.waasOnboardingJob.step1_InitiateSasaPayWaaS(payload);
          await this.jobService.markCompleted(job.id);
          this.logger.log(
            `[JOBS WORKER] Completed job ${job.job_type} (${job.uuid}): ` +
            `stage=${outcome.step}, outcome=${outcome.outcome || 'completed'}, ` +
            `reason=${outcome.outcomeReason || 'none'}, requestId=${outcome.sasapay_request_id || 'none'}`,
          );
          break;
        }

        // -----------------------------------------------------------------------
        // SasaPay WaaS: Step 1.5 — OTP Confirmation (creates wallet account)
        // Uses SELECT FOR UPDATE SKIP LOCKED to prevent duplicate processing
        // -----------------------------------------------------------------------
        case 'sasapay_otp_confirmation': {
          const payload = job.payload as OnboardingJobPayload & { requestId: string };
          this.logger.log(`[OTP CONFIRM JOB] Processing OTP confirmation for customer ${payload.customerId}`);
          await this.waasOnboardingJob.confirmOtpAndCreateWallet(payload);
          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed job ${job.job_type} (${job.uuid})`);
          break;
        }

        // -----------------------------------------------------------------------
        // SasaPay WaaS: Step 2+3 — Fetch KYC images over HTTPS and upload to SasaPay
        // -----------------------------------------------------------------------
        case 'sasapay_waas_kyc_upload': {
          const payload = job.payload as OnboardingJobPayload;
          this.logger.log(`[WAAS JOB] Step 2+3 — KYC upload for customer ${payload.customerId}`);
          await this.sasaPayKyc.recordKycJobSubmission(
            payload.customerId,
            job.uuid,
            payload.submissionId,
            {
              attempts: job.attempts,
              maxAttempts: job.max_attempts,
              astppId: payload.astppId,
              applicationId: payload.applicationId,
            },
          );

          // Step 2: download images from the ASTPP image portal
          const stateAfterFetch = await this.waasOnboardingJob.step2_FetchKycImagesViaHttp(
            payload,
            { step: 'fetch_images' },
          );

          // Step 3: upload images to SasaPay WaaS
          await this.waasOnboardingJob.step3_UploadKycToSasaPay(
            payload,
            stateAfterFetch,
            job.uuid,
            job.job_type,
          );

          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed job ${job.job_type} (${job.uuid})`);
          break;
        }

        case 'sasapay_kyc_submission_upload': {
          const payload = job.payload as OnboardingJobPayload & { submissionId: string };
          await this.sasaPayKyc.recordKycJobSubmission(
            payload.customerId,
            job.uuid,
            payload.submissionId,
            {
              jobType: job.job_type,
              attempts: job.attempts,
              maxAttempts: job.max_attempts,
              astppId: payload.astppId,
              applicationId: payload.applicationId,
            },
          );
          const stateAfterFetch = await this.waasOnboardingJob.step2_FetchKycImagesViaHttp(
            payload,
            { step: 'fetch_images' },
          );
          await this.waasOnboardingJob.step3_UploadKycToSasaPay(
            payload,
            stateAfterFetch,
            job.uuid,
            job.job_type,
          );
          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed SasaPay KYC submission ${payload.submissionId}`);
          break;
        }

        case 'KycVerificationJob':
          this.logger.log(`[KYC JOB] Executing automated verification for customer ${job.payload?.customerId}`);
          // Simulate / execute automated KYC / IPRS lookup
          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed job ${job.job_type} (${job.uuid})`);
          break;

        case 'CustomerNotificationJob':
          this.logger.log(`[NOTIFICATION JOB] Dispatching notification to ${job.payload?.recipient}`);
          // Simulate / send SMS / push notification
          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed job ${job.job_type} (${job.uuid})`);
          break;

        case 'DeviceCleanupJob':
          this.logger.log(`[DEVICE CLEANUP JOB] Cleaning up inactive customer device sessions`);
          await this.jobService.markCompleted(job.id);
          this.logger.log(`[JOBS WORKER] Completed job ${job.job_type} (${job.uuid})`);
          break;

        default:
          throw new Error(`Unsupported job type: ${job.job_type}`);
      }
    } catch (error) {
      const errorDetails = this.formatError(error);
      this.logger.error(`[JOBS WORKER] Job ${job.job_type} (${job.uuid}) failed: ${errorDetails}`);
      if (
        job.job_type === 'sasapay_otp_confirmation' &&
        this.sasapayWaas.isWalletLimitExceeded(error)
      ) {
        try {
          await this.onboardingService.recordWalletLimitReached(
            job.payload.customerId,
            'otp_verification',
          );
        } catch (auditError) {
          this.logger.error(`[JOBS WORKER] Could not record SasaPay wallet limit: ${auditError?.message}`);
        }
        await this.jobService.markPermanentlyFailed(job.id, errorDetails);
        return;
      }
      if (
        job.job_type === 'sasapay_kyc_submission_upload' &&
        job.attempts >= job.max_attempts &&
        job.payload?.submissionId
      ) {
        try {
          await this.sasaPayKyc.markPspUploadFailed(job.payload.submissionId, errorDetails);
        } catch (stateError) {
          this.logger.error(`[JOBS WORKER] Could not persist failed KYC upload state: ${stateError?.message}`);
        }
      }
      await this.jobService.markFailed(job.id, errorDetails);
    }
  }

  private formatError(error: unknown): string {
    if (!error || typeof error !== 'object') {
      return String(error || 'Unknown error');
    }

    const candidate = error as {
      message?: string;
      code?: string;
      response?: { status?: number; data?: unknown };
    };

    const details: Record<string, unknown> = {
      message: candidate.message || 'Unknown error',
    };

    if (candidate.code) details.code = candidate.code;
    if (candidate.response?.status) details.httpStatus = candidate.response.status;
    if (candidate.response?.data !== undefined) details.response = candidate.response.data;

    try {
      return JSON.stringify(details);
    } catch {
      return candidate.message || 'Unknown error';
    }
  }
}
