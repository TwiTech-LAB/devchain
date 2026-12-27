import { AnalyticsUsageService } from './analytics-usage.service';
import { Module } from '@nestjs/common';
import { EpicTimeStoreModule } from '../epic-time/epic-time-store.module';
import { PricingService } from '../session-reader/services/pricing.service';
import { StorageModule } from '../storage/storage.module';
import { AnalyticsTracking } from './analytics-tracking';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

@Module({
  imports: [StorageModule, EpicTimeStoreModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsTracking, AnalyticsService, AnalyticsUsageService, PricingService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
