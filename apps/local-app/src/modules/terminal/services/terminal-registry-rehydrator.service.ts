import { Injectable, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { createLogger } from '../../../common/logging/logger';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import type { RemoteBindingChangedEventPayload } from '../../events/catalog/remote.binding.changed';
import {
  PROJECT_THAWED_SIGNAL,
  type ProjectThawedSignal,
} from '../../events/signals/project-thawed-signal';
import { SessionRunLifecycle } from '../../storage/sessions/session-run-lifecycle';
import { SessionTerminalRuntimeService } from '../../session-terminal-runtime/session-terminal-runtime.service';
import type { SessionTerminalStartupEntry } from '../../session-terminal-runtime/session-terminal-runtime.types';
import { SessionLogPromptsService } from './provider-prompt/session-log-prompts.service';
import { PtyService } from './pty.service';
import { TerminalSessionRegistry } from './terminal-session/terminal-session-registry';
import { TerminalIOService } from './terminal-io/terminal-io.service';

const logger = createLogger('TerminalRegistryRehydrator');

@Injectable()
export class TerminalRegistryRehydrator implements OnApplicationBootstrap {
  constructor(
    private readonly sessionTerminalRuntime: SessionTerminalRuntimeService,
    private readonly registry: TerminalSessionRegistry,
    private readonly terminalIO: TerminalIOService,
    private readonly ptyService: PtyService,
    private readonly logPrompts: SessionLogPromptsService,
    @Optional() private readonly usage?: SessionRunLifecycle,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // A dead terminal retired below must end a run, so adoption comes first.
    this.adoptRunningUsage();
    const metas = this.sessionTerminalRuntime.listStartupSessions();

    if (metas.length > 0) {
      logger.info({ count: metas.length }, 'Rehydrating terminal session registry');
    }

    const nonLiveSessionIds = await this.sweep(metas, 'tmux session no longer exists at bootstrap');
    await this.sessionTerminalRuntime.reconcileProviderStartup(nonLiveSessionIds);
  }

  @OnEvent(PROJECT_THAWED_SIGNAL)
  async onProjectThawed({ projectId }: ProjectThawedSignal): Promise<void> {
    await this.recoverProject(projectId);
  }

  // A binding that leaves a remote-owned state (detach, a failed attach) returns the project here.
  @OnCatalogEvent('remote.binding.changed', { async: true })
  async onBindingChanged({ projectId }: RemoteBindingChangedEventPayload): Promise<void> {
    await this.recoverProject(projectId);
  }

  /**
   * Does the session work that start-up skipped for a project this instance
   * could not write, in the same order as start-up. Each part checks writability
   * again and is idempotent, so a later run finishes what a failed or
   * interrupted run left.
   */
  async recoverProject(projectId: string): Promise<void> {
    if (!this.usage?.isWritable(projectId)) return;
    try {
      this.adoptRunningUsage(projectId);
      await this.sweep(
        this.sessionTerminalRuntime.listStartupSessions(projectId),
        'tmux session no longer exists when the project became writable',
      );
      this.usage.wakeDrain();
    } catch (error) {
      logger.warn({ error, projectId }, 'Failed to recover sessions of a writable project');
    }
  }

  /** Returns the sessions it retired. */
  private async sweep(
    metas: readonly SessionTerminalStartupEntry[],
    lossReason: string,
  ): Promise<Set<string>> {
    const retired = new Set<string>();
    for (const meta of metas) {
      const presence = await this.terminalIO.checkSession({ name: meta.tmuxSessionName });
      if (presence === 'gone') {
        if (!this.sessionTerminalRuntime.canRetire(meta.sessionId)) {
          logger.info(
            { sessionId: meta.sessionId, tmuxSessionName: meta.tmuxSessionName },
            'Dead tmux of a project not writable here — left as it is',
          );
          continue;
        }
        logger.warn(
          { sessionId: meta.sessionId, tmuxSessionName: meta.tmuxSessionName },
          'Dead tmux orphan — marking session failed',
        );
        this.sessionTerminalRuntime.retireConfirmedLoss(meta.sessionId, lossReason);
        retired.add(meta.sessionId);
        continue;
      }
      if (presence === 'unknown') {
        const writable = this.sessionTerminalRuntime.canRetire(meta.sessionId);
        logger.warn(
          { sessionId: meta.sessionId, tmuxSessionName: meta.tmuxSessionName, writable },
          'No clear tmux answer — session row left as it is',
        );
        // The health check started below settles it. It must not run for a project that
        // this instance cannot write, because it can end in a retirement.
        if (!writable) continue;
      }
      if (!this.registry.get(meta.sessionId)) this.register(meta);
      if (presence !== 'alive') continue;
      await this.ensureStream(meta.sessionId);
      // A question can already wait here, and an agent without a transcript wakes no reader.
      // A direct call, because Nest registers the event listeners after this hook. A project that
      // this instance cannot write gets its read when it returns.
      if (this.sessionTerminalRuntime.canRetire(meta.sessionId))
        this.logPrompts.onLog({ sessionId: meta.sessionId });
    }
    return retired;
  }

  private register(meta: SessionTerminalStartupEntry): void {
    try {
      this.registry.create(meta.sessionId, meta.tmuxSessionName, {
        normalizeCapturedLineEndings: true,
      });
      this.registry.bind(meta.sessionId, this.terminalIO);
      // Launch/restore both start a health check; rehydrated sessions need
      // one too, or a later tmux death never emits session.crashed and the
      // registry entry goes stale.
      this.terminalIO.startHealthCheck(meta.tmuxSessionName, meta.sessionId);
      logger.info(
        { sessionId: meta.sessionId, tmuxSessionName: meta.tmuxSessionName },
        'Rehydrated registry entry',
      );
    } catch {
      logger.debug({ sessionId: meta.sessionId }, 'Concurrent rehydration; entry already exists');
    }
  }

  /**
   * Live views and output-driven busy/idle need the stream, also when no terminal is open.
   * An attach at another size resizes the agent's window, so an unknown size starts no stream.
   */
  private async ensureStream(sessionId: string): Promise<void> {
    const session = this.registry.get(sessionId);
    if (!session) return;
    const { tmuxSessionName } = session;
    try {
      if (!this.sessionTerminalRuntime.canRetire(sessionId)) return;
      if (this.ptyService.isStreaming(sessionId)) return;
      const size = await this.terminalIO.getWindowSize({ name: tmuxSessionName });
      if (!size) {
        logger.warn({ sessionId, tmuxSessionName }, 'No window size — output stream not started');
        return;
      }
      if (this.registry.get(sessionId) !== session || this.ptyService.isStreaming(sessionId)) {
        return;
      }
      await this.ptyService.startStreaming(sessionId, tmuxSessionName, size);
    } catch (error) {
      logger.warn({ error, sessionId, tmuxSessionName }, 'Failed to start the output stream');
    }
  }

  private adoptRunningUsage(projectId?: string): void {
    try {
      const adopted = this.usage?.adoptRunning(projectId) ?? 0;
      if (adopted) logger.info({ adopted, projectId }, 'Adopted usage runs of running sessions');
    } catch (error) {
      logger.warn({ error, projectId }, 'Failed to adopt usage runs of running sessions');
    }
  }
}
