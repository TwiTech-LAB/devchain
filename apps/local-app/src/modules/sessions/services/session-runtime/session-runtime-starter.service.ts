import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../../common/logging/logger';
import { EventsService } from '../../../events/services/events.service';
import {
  CopilotHooksConfigService,
  type HookConfigInstaller,
} from '../../../hooks/services/copilot-hooks-config.service';
import { DevinHooksConfigService } from '../../../hooks/services/devin-hooks-config.service';
import { HooksConfigService } from '../../../hooks/services/hooks-config.service';
import { isHookCapable } from '../../../providers/adapters/capabilities';
import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import { PtyService } from '../../../terminal/services/pty.service';
import { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../../terminal/services/terminal-session/terminal-session-registry';
import { ProviderRuntimePreparationService } from '../provider-runtime-preparation/provider-runtime-preparation.service';
import type {
  PreparedProviderRuntime,
  ProviderRuntimePlan,
} from '../provider-runtime-preparation/provider-runtime-preparation.types';
import type { CleanupStack } from './cleanup-stack';

const logger = createLogger('SessionRuntimeStarter');

interface RuntimeStartInput {
  sessionId: string;
  tmuxSessionName: string;
  project: { rootPath: string };
  adapter: ProviderAdapter;
  plan: ProviderRuntimePlan;
}

interface LaunchStartInput extends RuntimeStartInput {
  agent: { id: string };
  project: { id: string; rootPath: string };
}

@Injectable()
export class SessionRuntimeStarter {
  constructor(
    private readonly providerRuntimePreparation: ProviderRuntimePreparationService,
    private readonly hooksConfigService: HooksConfigService,
    private readonly copilotHooksConfigService: CopilotHooksConfigService,
    private readonly devinHooksConfigService: DevinHooksConfigService,
    private readonly terminalIO: TerminalIOService,
    private readonly ptyService: PtyService,
    private readonly terminalSessionRegistry: TerminalSessionRegistry,
    private readonly eventsService: EventsService,
  ) {}

  startLaunch(input: LaunchStartInput, cleanup: CleanupStack): Promise<PreparedProviderRuntime> {
    return this.start({ ...input, mode: 'launch' }, cleanup);
  }

  async startRestore(input: RuntimeStartInput, cleanup: CleanupStack): Promise<void> {
    await this.start({ ...input, mode: 'restore' }, cleanup);
  }

  private async start(
    input: (LaunchStartInput & { mode: 'launch' }) | (RuntimeStartInput & { mode: 'restore' }),
    cleanup: CleanupStack,
  ): Promise<PreparedProviderRuntime> {
    const { sessionId, tmuxSessionName, project, adapter, plan } = input;
    const tmux = { name: tmuxSessionName };
    const runtime = await this.providerRuntimePreparation.materialize(plan);
    cleanup.push('providerRuntime', runtime.rollback);

    await this.setupHooksConfig(adapter, project.rootPath);
    await this.terminalIO.createEmptySession(tmuxSessionName, { cwd: project.rootPath });
    cleanup.push('createTmuxSession', async () => {
      const result = await this.terminalIO.destroyExpectedSession(tmux, {
        onUnknownError: 'retire',
      });
      if (result.outcome === 'unknown-error') {
        logger.warn(
          { tmuxSessionName, error: result.error },
          'Failed to destroy tmux session during rollback',
        );
      }
    });

    await this.terminalIO.setAlternateScreen(
      tmux,
      adapter.terminalOutputBehavior?.usesAlternateScreen ?? false,
    );
    this.terminalIO.startHealthCheck(tmuxSessionName, sessionId);

    if (input.mode === 'restore') {
      if (this.terminalSessionRegistry.get(sessionId)) {
        logger.warn({ sessionId }, 'Disposing stale TerminalSession before restore');
        this.terminalSessionRegistry.dispose(sessionId);
      }
      this.stopStreamingIfActive(sessionId);
    }

    this.terminalSessionRegistry.create(sessionId, tmuxSessionName, {
      normalizeCapturedLineEndings: true,
    });
    cleanup.push('bindStreaming', async () => {
      try {
        this.stopStreamingIfActive(sessionId);
      } finally {
        this.terminalSessionRegistry.dispose(sessionId);
      }
    });

    await this.ptyService.startStreaming(sessionId, tmuxSessionName);
    this.terminalSessionRegistry.bind(sessionId, this.terminalIO);

    if (input.mode === 'launch') await this.publishStarting(input);
    await this.terminalIO.typeCommand(tmux, runtime.typedArgs);
    await runtime.afterCommand();
    return runtime;
  }

  /** `stopStreaming` logs a warning when nothing streams, so stop only an active stream. */
  private stopStreamingIfActive(sessionId: string): void {
    if (this.ptyService.isStreaming(sessionId)) this.ptyService.stopStreaming(sessionId);
  }

  private async setupHooksConfig(adapter: ProviderAdapter, projectRootPath: string): Promise<void> {
    try {
      if (!isHookCapable(adapter)) return;
      await this.resolveHookInstaller(adapter).ensureHooksConfig(projectRootPath);
    } catch (error) {
      logger.warn({ error }, 'Failed to ensure hooks config (non-fatal)');
    }
  }

  private resolveHookInstaller(adapter: ProviderAdapter): HookConfigInstaller {
    const installers = [this.copilotHooksConfigService, this.devinHooksConfigService];
    return (
      installers.find(({ providerName }) => providerName === adapter.providerName) ??
      this.hooksConfigService
    );
  }

  private async publishStarting({ sessionId, project, agent }: LaunchStartInput): Promise<void> {
    // Consumers can react before the command runs, even when the prompt handshake delays session.started.
    try {
      await this.eventsService.publish('session.starting', {
        sessionId,
        projectId: project.id,
        agentId: agent.id,
      });
    } catch (error) {
      logger.warn(
        {
          sessionId,
          agentId: agent.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'Failed to publish session.starting',
      );
    }
  }
}
