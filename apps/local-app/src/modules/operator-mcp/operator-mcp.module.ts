import { OperatorScopedProxyController } from './operator-scoped-proxy.controller';
import { OperatorScopedProxy } from './operator-scoped-proxy';
import { OperatorWorkspaceModule } from './operator-workspace.module';
import { Module, type NestModule } from '@nestjs/common';
import { ControllerRouteInventoryModule } from '../../common/http/controller-route-inventory.module';
import { SettingsModule } from '../settings/settings.module';
import { StorageModule } from '../storage/storage.module';
import { EventsCoreModule } from '../events/events-core.module';
import { E2eeModule } from '../e2ee/e2ee.module';
import { OperationCatalog } from './operation-catalog';
import { OperatorHelperService } from './operator-helper.service';
import { OperatorHttpDispatcher } from './operator-http-dispatcher';
import { OperatorMcpAccessService } from './operator-mcp-access.service';
import { OperatorMcpRequestHandler } from './operator-mcp-request-handler';
import { OperatorMcpConfigController, OperatorMcpController } from './operator-mcp.controller';
import { OperatorMcpService } from './operator-mcp.service';
import { OperatorPublicLinkModule } from './operator-public-link.module';
import { OperatorResultStore } from './operator-result.store';
import { OperatorTargetResolver } from './operator-target-resolver';
import { OperatorWaitPermits } from './operator-wait-permits';

@Module({
  imports: [
    ControllerRouteInventoryModule,
    OperatorWorkspaceModule,
    StorageModule,
    SettingsModule,
    OperatorPublicLinkModule,
    E2eeModule,
    EventsCoreModule,
  ],
  controllers: [OperatorScopedProxyController, OperatorMcpController, OperatorMcpConfigController],
  providers: [
    OperationCatalog,
    OperatorMcpService,
    OperatorMcpAccessService,
    OperatorHelperService,
    OperatorMcpRequestHandler,
    OperatorHttpDispatcher,
    OperatorScopedProxy,
    OperatorResultStore,
    OperatorTargetResolver,
    OperatorWaitPermits,
  ],
  exports: [OperatorHelperService, OperatorMcpAccessService, OperatorMcpRequestHandler],
})
export class OperatorMcpModule implements NestModule {
  constructor(private readonly dispatcher: OperatorHttpDispatcher) {}

  configure(): void {
    // The onRoute hook must be attached before Nest registers controllers.
    this.dispatcher.registerRouteGuard();
  }
}
