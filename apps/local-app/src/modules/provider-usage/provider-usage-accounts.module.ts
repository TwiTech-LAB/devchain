import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { ProviderUsageAccountsService } from './services/provider-usage-accounts.service';

/** Apart from `ProviderUsageModule`, so that the terminal layer needs no usage checks. */
@Module({
  imports: [StorageModule],
  providers: [ProviderUsageAccountsService],
  exports: [ProviderUsageAccountsService],
})
export class ProviderUsageAccountsModule {}
