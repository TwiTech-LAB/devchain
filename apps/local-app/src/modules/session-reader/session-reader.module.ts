import { SessionUsageModule } from '../session-usage/session-usage.module';
import { SessionRowsModule } from '../storage/sessions/session-rows.module';
import { Module, OnModuleInit } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { EventsCoreModule } from '../events/events-core.module';
import { ProviderAdaptersModule } from '../providers/adapters';
import { SessionsModule } from '../sessions/sessions.module';
import { SessionReaderAdapterFactory } from './adapters/session-reader-adapter.factory';
import { TranscriptPathValidator } from './services/transcript-path-validator.service';
import { HooksModule } from '../hooks/hooks.module';
import { TranscriptPersistenceListener } from './services/transcript-persistence.listener';
import { ClaudeSessionReaderAdapter } from './adapters/claude-session-reader.adapter';
import { CodexSessionReaderAdapter } from './adapters/codex-session-reader.adapter';
import { OpenCodeSessionReaderAdapter } from './adapters/opencode-session-reader.adapter';
import { AntigravitySessionReaderAdapter } from './adapters/antigravity-session-reader.adapter';
import { CopilotSessionReaderAdapter } from './adapters/copilot-session-reader.adapter';
import { DevinSessionReaderAdapter } from './adapters/devin-session-reader.adapter';
import { PRICING_SERVICE } from './services/pricing.interface';
import { PricingService } from './services/pricing.service';
import { SessionReaderService } from './services/session-reader.service';
import {
  getTranscriptCacheConfig,
  SessionCacheService,
  TRANSCRIPT_CACHE_CONFIG,
} from './services/session-cache.service';
import { TranscriptReportCapture } from './services/transcript-report-capture';
import { TranscriptWatcherService } from './services/transcript-watcher.service';
import { TranscriptWatcherRehydrator } from './services/transcript-watcher-rehydrator.service';
import { SubagentLocator } from './services/subagent-locator.service';
import { SubagentResolver } from './services/subagent-resolver.service';
import { SessionReaderController } from './controllers/session-reader.controller';
import { CodexProviderSessionIdBackfillService } from './services/codex-provider-session-id-backfill.service';
import { MetricsModule } from '../metrics/metrics.module';
import { RuntimeContextCaptureModule } from '../runtime-context-capture/runtime-context-capture.module';

@Module({
  imports: [
    SessionUsageModule,
    SessionRowsModule,
    StorageModule,
    EventsCoreModule,
    ProviderAdaptersModule,
    SessionsModule,
    MetricsModule,
    RuntimeContextCaptureModule,
    HooksModule,
  ],
  providers: [
    SessionReaderAdapterFactory,
    TranscriptPathValidator,
    TranscriptPersistenceListener,
    CodexProviderSessionIdBackfillService,
    ClaudeSessionReaderAdapter,
    CodexSessionReaderAdapter,
    OpenCodeSessionReaderAdapter,
    AntigravitySessionReaderAdapter,
    CopilotSessionReaderAdapter,
    DevinSessionReaderAdapter,
    { provide: PRICING_SERVICE, useClass: PricingService },
    SessionReaderService,
    { provide: TRANSCRIPT_CACHE_CONFIG, useFactory: getTranscriptCacheConfig },
    SessionCacheService,
    TranscriptWatcherService,
    TranscriptWatcherRehydrator,
    TranscriptReportCapture,
    SubagentLocator,
    SubagentResolver,
  ],
  controllers: [SessionReaderController],
  exports: [
    SessionReaderAdapterFactory,
    TranscriptPathValidator,
    CodexProviderSessionIdBackfillService,
    ClaudeSessionReaderAdapter,
    CodexSessionReaderAdapter,
    OpenCodeSessionReaderAdapter,
    AntigravitySessionReaderAdapter,
    CopilotSessionReaderAdapter,
    DevinSessionReaderAdapter,
    PRICING_SERVICE,
    SessionReaderService,
    SessionCacheService,
    TranscriptWatcherService,
    SubagentLocator,
    SubagentResolver,
  ],
})
export class SessionReaderModule implements OnModuleInit {
  constructor(
    private readonly adapterFactory: SessionReaderAdapterFactory,
    private readonly claudeAdapter: ClaudeSessionReaderAdapter,
    private readonly codexAdapter: CodexSessionReaderAdapter,
    private readonly opencodeAdapter: OpenCodeSessionReaderAdapter,
    private readonly antigravityAdapter: AntigravitySessionReaderAdapter,
    private readonly copilotAdapter: CopilotSessionReaderAdapter,
    private readonly devinAdapter: DevinSessionReaderAdapter,
  ) {}

  onModuleInit() {
    this.adapterFactory.registerAdapter(this.claudeAdapter);
    this.adapterFactory.registerAdapter(this.codexAdapter);
    this.adapterFactory.registerAdapter(this.opencodeAdapter);
    this.adapterFactory.registerAdapter(this.antigravityAdapter);
    this.adapterFactory.registerAdapter(this.copilotAdapter);
    this.adapterFactory.registerAdapter(this.devinAdapter);
  }
}
