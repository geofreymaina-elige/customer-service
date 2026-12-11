import { Module } from '@nestjs/common';
import { OnboardingService } from './services/onboarding.service';
import { SasaPayWaasService } from './services/sasapay-waas.service';
import { WaasOnboardingJobService } from './services/waas-onboarding-job.service';
import { OnboardingController } from './controllers/onboarding.controller';
import { SasaPayKycController } from './controllers/sasapay-kyc.controller';
import { SasaPayKycService } from './services/sasapay-kyc.service';
import { OnboardingStatusService } from './services/onboarding-status.service';
import { AstppModule } from '../astpp/astpp.module';
import { DevicesModule } from '../devices/devices.module';
import { AuthModule } from '../auth/auth.module';
import { SecureJwtService } from '../../core/auth/jwt.service';
import { SasaPayLogger } from '../../core/logging/sasapay-logger.service';
import { PublicKycImageController } from './controllers/public-kyc-image.controller';
import { PublicKycImageService } from './services/public-kyc-image.service';

@Module({
  imports: [AstppModule, DevicesModule, AuthModule],
  controllers: [
    OnboardingController,
    SasaPayKycController,
    PublicKycImageController,
  ],
  providers: [
    OnboardingService,
    OnboardingStatusService,
    SasaPayWaasService,
    SasaPayKycService,
    WaasOnboardingJobService,
    SecureJwtService,
    SasaPayLogger,
    PublicKycImageService,
  ],
  exports: [
    OnboardingService,
    OnboardingStatusService,
    SasaPayWaasService,
    SasaPayKycService,
    WaasOnboardingJobService,
  ],
})
export class OnboardingModule {}
