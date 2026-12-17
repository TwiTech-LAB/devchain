import { Module } from '@nestjs/common';
import { SettingsModule } from '../settings/settings.module';
import { StorageModule } from '../storage/storage.module';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';
import { OperatorPublicLinkService } from './operator-public-link.service';

@Module({
  imports: [SettingsModule, StorageModule],
  providers: [OperatorPublicLinkService, OperatorMcpTunnelStatus],
  exports: [OperatorPublicLinkService, OperatorMcpTunnelStatus],
})
export class OperatorPublicLinkModule {}
