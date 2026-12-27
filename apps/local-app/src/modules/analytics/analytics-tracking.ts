import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { STORAGE_SERVICE, type WorkEventStorage } from '../storage/interfaces/storage.interface';

@Injectable()
export class AnalyticsTracking implements OnModuleInit {
  startedAt!: string;
  gatesStartedAt!: string;

  constructor(@Inject(STORAGE_SERVICE) private readonly storage: WorkEventStorage) {}

  async onModuleInit(): Promise<void> {
    this.startedAt = await this.storage.ensureAnalyticsTrackingStartedAt();
    // Existing instances collected work history before they could record review decisions.
    this.gatesStartedAt = await this.storage.ensureAnalyticsTrackingStartedAt('gates');
  }
}
