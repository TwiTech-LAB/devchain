import { Injectable, Optional, type OnModuleDestroy } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  SESSION_LOG_SIGNAL,
  type SessionLogSignal,
} from '../../../events/signals/session-turn-signals';
import {
  devinSessionStorePath,
  DEVIN_STORE_SESSIONS_DIR,
} from '../../../../common/devin-transcript-paths';
import type { DevinObservation } from './devin-observation';
import type { FrameEvent } from '../terminal-session/terminal-frame-stream';
import type { TerminalInputState } from '../human-prompt-state.service';
import { OnCatalogEvent } from '../../../events/catalog/on-catalog-event';
import type { SessionProviderSessionIdDiscoveredEventPayload } from '../../../events/catalog/session.provider-session-id.discovered';
import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { PROMPT_READERS, type LogProvider } from '../../../session-reader/open-prompts/readers';
import type { OpenPromptReader } from '../../../session-reader/open-prompts/types';
import { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { HumanPromptStateService } from '../human-prompt-state.service';
import { ProcessExecutor } from '../process-executor/process-executor.port';
import { observeGuestPane } from '../terminal-io/delivery';
import { UNKNOWN_SCREEN_STATE, type ProviderPromptState } from './provider-prompt.port';

interface Lane {
  tail: Promise<void>;
  lastWatch: number;
  timer?: NodeJS.Timeout;
  stopOutput?: () => void;
  reader?: { key: string; read: OpenPromptReader };
}

function supported(name: string | undefined): name is LogProvider {
  return !!name && Object.hasOwn(PROMPT_READERS, name);
}

@Injectable()
export class SessionLogPromptsService implements OnModuleDestroy {
  private readonly lanes = new Map<string, Lane>();

  private readonly unwatch: () => void;
  private readDevin?: (name: string, signal: AbortSignal) => Promise<ProviderPromptState>;

  constructor(
    private readonly rows: SessionRowStore,
    private readonly executor: ProcessExecutor,
    private readonly store: PendingAskUserQuestionService,
    @Optional() private readonly input?: HumanPromptStateService,
  ) {
    this.unwatch = store.watchSessionEnds((sessionId) => {
      this.lanes.get(sessionId)?.stopOutput?.();
      clearTimeout(this.lanes.get(sessionId)?.timer);
      this.lanes.delete(sessionId);
    });
  }

  onModuleDestroy(): void {
    this.unwatch();
    for (const lane of this.lanes.values()) {
      lane.stopOutput?.();
      clearTimeout(lane.timer);
    }
    this.lanes.clear();
  }

  /** Devin's event reads need the same screen and proof rules as a write. */
  watchDevin(read: (name: string, signal: AbortSignal) => Promise<ProviderPromptState>): void {
    this.readDevin = read;
  }

  watchOutput(terminal: TerminalInputState, observation: DevinObservation): void {
    const { sessionId } = observation;
    const lane = this.lane(sessionId);
    if (!observation.watchesQuestion || terminal.signal.aborted) {
      lane.stopOutput?.();
      return;
    }
    const stream = terminal.stream;
    if (!stream || lane.stopOutput) return;
    const frame = ({ type }: FrameEvent) => {
      if (type === 'data' && !lane.timer) this.onLog({ sessionId });
    };
    const stop = () => {
      stream.off('frame', frame);
      terminal.signal.removeEventListener('abort', stop);
      lane.stopOutput = undefined;
    };
    lane.stopOutput = stop;
    terminal.signal.addEventListener('abort', stop, { once: true });
    stream.on('frame', frame);
  }

  // The SessionStart signal may precede the asynchronous binding of the store directory.
  @OnCatalogEvent('session.providerSessionId.discovered')
  onBound({ sessionId, providerName }: SessionProviderSessionIdDiscoveredEventPayload): void {
    if (providerName === 'devin') this.onLog({ sessionId });
  }

  @OnEvent(SESSION_LOG_SIGNAL)
  onLog({ sessionId }: SessionLogSignal): void {
    if (!supported(this.findRow(sessionId)?.providerNameAtLaunch?.toLowerCase())) return;
    const lane = this.lane(sessionId);
    if (lane.timer) return;
    const refresh = () => {
      lane.timer = undefined;
      lane.lastWatch = performance.now();
      void this.read(sessionId, AbortSignal.timeout(2000));
    };
    const delay = lane.lastWatch + 1000 - performance.now();
    if (delay > 0) lane.timer = setTimeout(refresh, delay);
    else refresh();
  }

  /** For a timer, an event and the takeover at the start, where nobody handles an error. */
  private findRow(sessionId: string) {
    try {
      return this.rows.getSession(sessionId);
    } catch {
      return null;
    }
  }

  private lane(sessionId: string): Lane {
    let lane = this.lanes.get(sessionId);
    if (!lane) {
      lane = { tail: Promise.resolve(), lastWatch: -Infinity };
      this.lanes.set(sessionId, lane);
    }
    return lane;
  }

  read(
    sessionId: string,
    signal: AbortSignal,
    observation?: DevinObservation,
  ): Promise<ProviderPromptState> {
    if (!observation && this.readDevin) {
      const row = this.findRow(sessionId);
      if (row?.providerNameAtLaunch?.toLowerCase() === 'devin' && row.tmuxSessionId)
        return this.readDevin(row.tmuxSessionId, signal);
    }
    const lane = this.lane(sessionId);
    const result = lane.tail
      .then(() => this.refresh(sessionId, lane, signal, observation))
      .catch(() => this.known(sessionId));
    lane.tail = result.then(() => undefined);
    return result;
  }

  known(sessionId: string, logComplete = false): ProviderPromptState {
    const entries = this.store.getLogEntries(sessionId);
    if (!entries.length) return UNKNOWN_SCREEN_STATE;
    if (entries.some((entry) => entry.provider === 'devin'))
      return { kind: 'waiting', prompt: 'input needed' };
    return {
      kind: 'waiting',
      fromScreen: true,
      prompt: entries.some((entry) => entry.kind === 'question')
        ? 'input needed'
        : 'permission prompt',
      logComplete,
      logPromptIds: entries.map((entry) => entry.requestId),
    };
  }

  private source(sessionId: string) {
    const row = this.rows.getSession(sessionId);
    const provider = row?.providerNameAtLaunch?.toLowerCase();
    if (!row?.tmuxSessionId || row.status !== 'running' || !supported(provider)) return;
    const name = row.tmuxSessionId;
    let { transcriptPath: path, providerSessionId } = row;
    if (provider === 'copilot') {
      providerSessionId ??= sessionId;
      if (!/^[\da-f-]+$/i.test(providerSessionId)) return;
      path ??= join(homedir(), '.copilot', 'session-state', providerSessionId, 'events.jsonl');
    }
    if (provider === 'devin') {
      const projectId = this.rows.getSessionProjectScope(sessionId)?.projectId;
      if (
        !projectId ||
        !/^[a-zA-Z0-9_-]+$/.test(projectId) ||
        !providerSessionId ||
        !/^[a-z0-9][a-z0-9-]*$/.test(providerSessionId)
      )
        return;
      path = join(
        devinSessionStorePath(homedir(), projectId),
        DEVIN_STORE_SESSIONS_DIR,
        providerSessionId,
        'log.jsonl',
      );
    }
    if (!path || !providerSessionId) return;
    return {
      name,
      provider,
      path,
      providerSessionId,
      devinHooks: provider === 'devin' ? () => this.store.getDevinHooks(sessionId) : undefined,
      key: JSON.stringify([
        row.startedAt,
        name,
        provider,
        path,
        providerSessionId,
        this.input?.findTerminalInput(name)?.lifetimeId,
      ]),
    };
  }

  private async refresh(
    sessionId: string,
    lane: Lane,
    signal: AbortSignal,
    observation?: DevinObservation,
  ): Promise<ProviderPromptState> {
    const source = this.source(sessionId);
    if (!source || signal.aborted || this.lanes.get(sessionId) !== lane)
      return this.known(sessionId);
    if (lane.reader?.key !== source.key)
      lane.reader = { key: source.key, read: PROMPT_READERS[source.provider](source) };
    const known = this.store.getLogEntries(sessionId);
    if (source.provider === 'devin') {
      if (!observation) return this.known(sessionId);
      known.push(...this.store.awaitingDevinResults(sessionId));
    }
    const snapshot = await lane.reader.read(
      known.filter(
        (entry) =>
          entry.provider === source.provider &&
          entry.providerSessionId === source.providerSessionId,
      ),
    );
    const current = () =>
      !signal.aborted &&
      this.lanes.get(sessionId) === lane &&
      this.source(sessionId)?.key === source.key;
    if (!snapshot || !current()) return this.known(sessionId);
    let createdAt = 0;
    if (snapshot.open.length || (known.length && source.provider !== 'devin')) {
      const pane = await observeGuestPane(this.executor, { name: source.name }, signal);
      if (!pane || !current()) return this.known(sessionId);
      // The final field of the tmux identity is session_created in seconds.
      createdAt = Number(pane.sessionIdentity.split(' ')[2]) * 1000;
      if (!Number.isFinite(createdAt)) return this.known(sessionId);
    }
    if (source.provider === 'devin') {
      observation?.observeLog(source.providerSessionId, snapshot, createdAt);
      return observation?.waiting ?? UNKNOWN_SCREEN_STATE;
    }
    if (snapshot.open.length || known.length) {
      const ended = new Map(snapshot.ended);
      for (const entry of known) if (entry.createdAt < createdAt) ended.set(entry.requestId, null);
      const open = snapshot.open.filter((prompt) => prompt.createdAt >= createdAt);
      this.store.reconcileLog(sessionId, source.provider, source.providerSessionId, open, ended);
      // Codex can accept ordinary draft text before it draws the picker. Only the box proves it gone.
      if (ended.size && source.provider !== 'codex')
        this.input?.findTerminalInput(source.name)?.recordLogEnds(new Set(ended.keys()));
    }
    const state = this.known(sessionId, true);
    return state.kind === 'waiting'
      ? state
      : { kind: 'unknown', fromScreen: true, logComplete: true };
  }
}
