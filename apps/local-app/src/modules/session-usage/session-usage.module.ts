import { NativeChildUsageReader } from './native-child-usage.reader';
import { PricingService } from '../session-reader/services/pricing.service';
import { PRICING_SERVICE } from '../session-reader/services/pricing.interface';
import { SessionUsageCoordinator } from './session-usage-coordinator';
import { Module } from '@nestjs/common';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import { StorageModule } from '../storage/storage.module';
import { SessionUsageCaptureService } from './session-usage-capture.service';
import { SessionUsageDrainService } from './session-usage-drain.service';
import { UsageExtractorRegistry } from './usage-extractor.registry';

@Module({
  imports: [StorageModule],
  providers: [
    { provide: PRICING_SERVICE, useClass: PricingService },
    NativeChildUsageReader,
    SessionUsageCoordinator,
    TranscriptPathValidator,
    UsageExtractorRegistry,
    SessionUsageCaptureService,
    SessionUsageDrainService,
  ],
  exports: [
    NativeChildUsageReader,
    SessionUsageCoordinator,
    SessionUsageCaptureService,
    SessionUsageDrainService,
    StorageModule,
  ],
})
export class SessionUsageModule {}
