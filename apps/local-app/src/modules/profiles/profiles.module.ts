import { Module } from '@nestjs/common';
import { ProfilesController } from './controllers/profiles.controller';
import { ProviderConfigsController } from './controllers/provider-configs.controller';
import { StorageModule } from '../storage/storage.module';
import { ProviderConfigsService } from './services/provider-configs.service';
import { ProfilesService } from './services/profiles.service';

@Module({
  imports: [StorageModule],
  controllers: [ProfilesController, ProviderConfigsController],
  providers: [ProfilesService, ProviderConfigsService],
})
export class ProfilesModule {}
