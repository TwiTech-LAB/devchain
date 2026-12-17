import { Module } from '@nestjs/common';
import { TunnelKeypairModule } from '../../cloud-tunnel/tunnel-keypair.module';
import { CloudModule } from '../../cloud/cloud.module';
import { E2eeModule } from '../../e2ee/e2ee.module';
import { SettingsModule } from '../../settings/settings.module';
import { HostHelperModule } from './host-helper.module';
import { HostOperatorPublicSettingsController } from './host-operator-public-settings.controller';
import { HostOperatorPublicSettingsService } from './host-operator-public-settings.service';

@Module({
  imports: [HostHelperModule, SettingsModule, TunnelKeypairModule, CloudModule, E2eeModule],
  controllers: [HostOperatorPublicSettingsController],
  providers: [HostOperatorPublicSettingsService],
  exports: [HostOperatorPublicSettingsService],
})
export class HostOperatorPublicSettingsModule {}
