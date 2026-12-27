/**
 * End-to-end SEAM test (P3-5): proves a provider lifecycle hook event flows
 * through EVERY layer in ONE test —
 *   relay-output JSON  →  HookEventSchema.parse  →  HooksService.handleHookEvent
 *   →  published `claude.hooks.session.started`  →  TranscriptPersistenceListener
 *
 * The per-surface contracts (relay→schema, DTO→service dispatch, event→listener)
 * are each already locked by their co-located specs. This file stitches them so
 * the cross-layer payload contract cannot silently drift when the hook plumbing
 * is generalized (Copilot = HookCapability adopter #2).
 *
 * The `relay-output` fixtures below are the exact JSON shape the provider relays
 * emit after normalizing the provider payload (Claude `hooks-config.service.ts`
 * and Copilot `copilot-hooks-config.service.ts` RELAY_SCRIPT_CONTENT). The
 * relay→schema contract itself is locked by `copilot-hooks-config.service.spec.ts`,
 * which runs the REAL bash relay and validates its output against `HookEventSchema`.
 */

jest.mock('../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

// getRawSqliteClient: return the raw client we inject, so the listener can be
// constructed against a fully-mocked DB without touching better-sqlite3.
jest.mock('../storage/db/sqlite-raw', () => ({
  getRawSqliteClient: (db: { session: { client: unknown } }) => db.session.client,
}));

import { HookEventSchema, type HookEventData } from './dtos/hook-event.dto';
import { HooksService } from './services/hooks.service';
import type { EventsService } from '../events/services/events.service';
import type { PendingAskUserQuestionService } from './services/pending-ask-user-question.service';
import { TranscriptPersistenceListener } from '../session-reader/services/transcript-persistence.listener';
import type { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import type { SessionReaderAdapterFactory } from '../session-reader/adapters/session-reader-adapter.factory';
import type { StorageService } from '../storage/interfaces/storage.interface';
import type { ProviderAdapterFactory } from '../providers/adapters';
import {
  claudeHooksSessionStartedEvent,
  type ClaudeHooksSessionStartedEventPayload,
} from '../events/catalog/claude.hooks.session.started';
import type { SessionRowStore } from '../storage/sessions/session-row.store';

type HookSessionStore = jest.Mocked<
  Pick<SessionRowStore, 'getTranscriptMetadata' | 'bindTranscriptFromHook'>
>;

const PROJECT_ID = '11111111-1111-1111-1111-111111111111';
const AGENT_ID = '22222222-2222-2222-2222-222222222222';
const SESSION_ID = '33333333-3333-3333-3333-333333333333';
const COPILOT_TRANSCRIPT = `/home/user/.copilot/session-state/${SESSION_ID}/events.jsonl`;

// ── Relay-output fixtures ────────────────────────────────────────────────
// The normalized JSON the provider relay POSTs to /api/hooks/events.

/** Copilot SessionStart relay output (camelCase; no transcriptPath on start). */
const COPILOT_RELAY_SESSION_START = {
  hookEventName: 'SessionStart',
  providerName: 'copilot',
  providerSessionId: 'cp-sess-e2e-1',
  source: 'new',
  model: 'gpt-5-codex',
  tmuxSessionName: 'devchain-e2e',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
} as const;

/** Copilot Stop (agentStop) relay output (carries transcriptPath + stopReason). */
const COPILOT_RELAY_STOP = {
  hookEventName: 'Stop',
  providerName: 'copilot',
  providerSessionId: 'cp-sess-e2e-1',
  transcriptPath: COPILOT_TRANSCRIPT,
  stopReason: 'end_turn',
  tmuxSessionName: 'devchain-e2e',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
} as const;

/** Claude SessionStart relay output (snake_case already normalized; no providerName ⇒ claude). */
const CLAUDE_RELAY_SESSION_START = {
  hookEventName: 'SessionStart',
  claudeSessionId: 'claude-sess-e2e-1',
  source: 'startup',
  model: 'claude-sonnet-4-5',
  permissionMode: 'default',
  transcriptPath: '/home/user/.claude/projects/-home-user-proj/claude-sess-e2e-1.jsonl',
  tmuxSessionName: 'devchain-e2e',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
} as const;

// ── Mock builders ───────────────────────────────────────────────────────

function createHooksService(serviceEvents: EventsService) {
  const storage = {
    getAgent: jest.fn().mockResolvedValue({ id: AGENT_ID, name: 'E2EAgent' }),
  };
  const pending = {
    set: jest.fn(),
    clearByToolUseId: jest.fn(),
    getBySession: jest.fn().mockReturnValue([]),
    clearBySession: jest.fn().mockReturnValue(0),
  };
  const eventEmitter = { emit: jest.fn() };
  return {
    service: new HooksService(
      storage as never,
      serviceEvents,
      pending as unknown as PendingAskUserQuestionService,
      { capture: jest.fn() } as never,
      eventEmitter as never,
      {} as never,
    ),
    storage,
    pending,
    eventEmitter,
  };
}

/** Build a fresh EventsService stub whose `publish` is a spy. */
function eventsStub(): jest.Mocked<EventsService> {
  return {
    publish: jest.fn().mockResolvedValue('evt-id'),
  } as unknown as jest.Mocked<EventsService>;
}

/** ProviderAdapterFactory mock: Claude binds (hooksProvideTranscriptPath=true),
 *  Copilot confirms (=false). Drives the listener's bind-vs-confirm branch. */
function mockProviderAdapterFactory(): ProviderAdapterFactory {
  return {
    getAdapter: jest.fn((name: string) => {
      if (name === 'claude')
        return { providerName: 'claude', hooksEnabled: true, hooksProvideTranscriptPath: true };
      if (name === 'copilot')
        return { providerName: 'copilot', hooksEnabled: true, hooksProvideTranscriptPath: false };
      throw new Error(`Unsupported: ${name}`);
    }),
  } as unknown as ProviderAdapterFactory;
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('Copilot lifecycle seam: relay → HookEventSchema → HooksService → listener', () => {
  let service: HooksService;
  let serviceEvents: jest.Mocked<EventsService>;
  let listener: TranscriptPersistenceListener;
  let listenerEvents: EventsService;
  let validator: { validateShape: jest.Mock };
  let sessionStore: HookSessionStore;

  beforeEach(() => {
    serviceEvents = eventsStub();
    listenerEvents = eventsStub();
    service = createHooksService(serviceEvents).service;

    // The deterministic session-id launch bind already supplied Copilot metadata.
    sessionStore = {
      getTranscriptMetadata: jest.fn().mockReturnValue({
        transcript_path: COPILOT_TRANSCRIPT,
        provider_session_id: 'cp-sess-e2e-1',
      }),
      bindTranscriptFromHook: jest.fn().mockReturnValue(1),
    };
    const db = {
      session: {
        client: {
          prepare: jest.fn(),
        },
      },
    };
    validator = {
      validateShape: jest.fn().mockReturnValue('/normalized/transcript.jsonl'),
    };
    listener = new TranscriptPersistenceListener(
      db as never,
      validator as unknown as TranscriptPathValidator,
      listenerEvents,
      { getAdapter: jest.fn().mockReturnValue(null) } as unknown as SessionReaderAdapterFactory,
      {} as StorageService,
      mockProviderAdapterFactory() as unknown as ProviderAdapterFactory as never,
      sessionStore as unknown as SessionRowStore,
      service,
    );
  });

  it('flows a Copilot SessionStart end-to-end and the listener confirms idempotently (no rebind)', async () => {
    // 1. relay output → DTO schema (.strict() discriminated union)
    const parsed = HookEventSchema.parse(COPILOT_RELAY_SESSION_START) as HookEventData;
    expect(parsed.hookEventName).toBe('SessionStart');

    // 2. DTO → HooksService dispatch → publishes claude.hooks.session.started
    const result = await service.handleHookEvent(parsed);
    expect(result).toEqual({ ok: true, handled: true, data: {} });

    expect(serviceEvents.publish).toHaveBeenCalledTimes(1);
    const [eventName, published] = serviceEvents.publish.mock.calls[0];
    expect(eventName).toBe('claude.hooks.session.started');
    // The publisher mirrors providerSessionId into claudeSessionId so legacy
    // Claude subscribers keep a non-empty id.
    expect(published).toMatchObject({
      claudeSessionId: 'cp-sess-e2e-1',
      providerName: 'copilot',
      providerSessionId: 'cp-sess-e2e-1',
      source: 'new',
      model: 'gpt-5-codex',
      sessionId: SESSION_ID,
    });

    // 3. published event → listener: Copilot confirmation path (idempotent, Phase-1 owns binding)
    await listener.handleHookSessionStarted(published as ClaudeHooksSessionStartedEventPayload);

    // NEVER (re)binds and never re-discovers — Phase-1 already bound it.
    expect(sessionStore.getTranscriptMetadata).toHaveBeenCalledWith(SESSION_ID);
    expect(sessionStore.bindTranscriptFromHook).not.toHaveBeenCalled();
    expect(validator.validateShape).not.toHaveBeenCalled();
    expect(listenerEvents.publish).not.toHaveBeenCalled();
  });

  it('flows a Copilot Stop through the DTO + service into a turn-end signal', async () => {
    // The agentStop→final-metrics re-read stays unwired (backlog feb88d1c); Stop only ends the
    // turn for the activity state machine.
    const { service: stopService, eventEmitter } = createHooksService(serviceEvents);
    const parsed = HookEventSchema.parse(COPILOT_RELAY_STOP) as HookEventData;
    expect(parsed.hookEventName).toBe('Stop');

    const result = await stopService.handleHookEvent(parsed);

    expect(result).toEqual({ ok: true, handled: true, data: {} });
    expect(serviceEvents.publish).not.toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'session.turn.hook',
      expect.objectContaining({ sessionId: SESSION_ID, providerName: 'copilot', kind: 'stopped' }),
    );
  });
});

describe('Claude regression seam: the same pipeline binds the transcript FROM the hook (byte-identical path)', () => {
  let hooks: ReturnType<typeof createHooksService>;
  let service: HooksService;
  let serviceEvents: jest.Mocked<EventsService>;
  let listener: TranscriptPersistenceListener;
  let listenerEvents: EventsService;
  let validator: { validateShape: jest.Mock };
  let sessionStore: HookSessionStore;

  beforeEach(() => {
    serviceEvents = eventsStub();
    listenerEvents = eventsStub();
    hooks = createHooksService(serviceEvents);
    service = hooks.service;

    sessionStore = {
      getTranscriptMetadata: jest.fn(),
      bindTranscriptFromHook: jest.fn().mockReturnValue(1),
    };
    const db = {
      session: {
        client: {
          prepare: jest.fn(),
        },
      },
    };
    validator = {
      validateShape: jest
        .fn()
        .mockReturnValue('/home/user/.claude/projects/-home-user-proj/claude-sess-e2e-1.jsonl'),
    };
    listener = new TranscriptPersistenceListener(
      db as never,
      validator as unknown as TranscriptPathValidator,
      listenerEvents,
      { getAdapter: jest.fn().mockReturnValue(null) } as unknown as SessionReaderAdapterFactory,
      {} as StorageService,
      mockProviderAdapterFactory() as unknown as ProviderAdapterFactory as never,
      sessionStore as unknown as SessionRowStore,
      service,
    );
  });

  it('flows a Claude SessionStart and persists the transcript via the hook path (UPDATE + discovered)', async () => {
    // 1. relay output → DTO schema
    const parsed = HookEventSchema.parse(CLAUDE_RELAY_SESSION_START) as HookEventData;
    expect(parsed.hookEventName).toBe('SessionStart');

    // 2. DTO → HooksService dispatch → publishes claude.hooks.session.started
    await service.handleHookEvent(parsed);
    expect(serviceEvents.publish).toHaveBeenCalledTimes(1);
    const [eventName, published] = serviceEvents.publish.mock.calls[0];
    expect(eventName).toBe('claude.hooks.session.started');
    // Claude path: claudeSessionId is the Claude id; no providerName/providerSessionId.
    expect(published).toMatchObject({
      claudeSessionId: 'claude-sess-e2e-1',
      providerName: undefined,
      providerSessionId: undefined,
      transcriptPath: CLAUDE_RELAY_SESSION_START.transcriptPath,
    });

    // 3. published event → listener: Claude path (bind transcript FROM the hook)
    await listener.handleHookSessionStarted(published as ClaudeHooksSessionStartedEventPayload);

    // Claude binds its transcript from the hook (the original, byte-identical path).
    expect(validator.validateShape).toHaveBeenCalledWith(
      CLAUDE_RELAY_SESSION_START.transcriptPath,
      'claude',
    );
    expect(sessionStore.bindTranscriptFromHook).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      transcriptPath: '/home/user/.claude/projects/-home-user-proj/claude-sess-e2e-1.jsonl',
      providerSessionId: 'claude-sess-e2e-1',
      updatedAt: expect.any(String),
    });
    expect(listenerEvents.publish).toHaveBeenCalledWith(
      'session.transcript.discovered',
      expect.objectContaining({
        sessionId: SESSION_ID,
        transcriptPath: '/home/user/.claude/projects/-home-user-proj/claude-sess-e2e-1.jsonl',
        providerName: 'claude',
        providerSessionId: 'claude-sess-e2e-1',
      }),
    );
  });

  // The actual hook fence can advance while a changed file's prefix is being read.
  it('discards a replacement fenced during its baseline read', async () => {
    sessionStore.getTranscriptMetadata.mockReturnValue({
      transcript_path: '/previous.jsonl',
      provider_session_id: 'previous',
    });
    const readBaseline = jest.fn(async () => {
      service.fenceRuntime(SESSION_ID);
      return { ok: true, baseline: [], checkpoint: null, limitations: [] };
    });
    Object.assign(sessionStore, { usage: { readBaseline } });
    await listener.handleHookSessionStarted({
      ...CLAUDE_RELAY_SESSION_START,
      firedAtMs: Date.now() - 1000,
    });
    expect(readBaseline).toHaveBeenCalledWith(
      expect.objectContaining({ transcriptPath: CLAUDE_RELAY_SESSION_START.transcriptPath }),
    );
    expect(sessionStore.bindTranscriptFromHook).not.toHaveBeenCalled();
    expect(listenerEvents.publish).not.toHaveBeenCalled();
  });

  // A rollback restarts the session under the same ID, so only the relay stamp separates a hook
  // of the stopped runtime from a hook of the new one. The seam covers every consumer, and a
  // SessionStart that passed the entry before the fence and is still in flight when it is set.
  it('ignores hooks that the replaced runtime fired before a rollback and applies later ones', async () => {
    const { eventEmitter, storage } = hooks;
    const before = Date.now() - 1000;
    const deliver = async (payload: Record<string, unknown>) => {
      serviceEvents.publish.mockClear();
      const result = await service.handleHookEvent(HookEventSchema.parse(payload) as HookEventData);
      // EventsService parses the payload with the catalog schema before the listener gets it.
      for (const [, published] of serviceEvents.publish.mock.calls) {
        await listener.handleHookSessionStarted(
          claudeHooksSessionStartedEvent.schema.parse(published),
        );
      }
      return result.handled;
    };
    const prompt = {
      hookEventName: 'UserPromptSubmit',
      claudeSessionId: 'claude-sess-e2e-1',
      tmuxSessionName: 'devchain-e2e',
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
    };

    let releaseAgent!: () => void;
    storage.getAgent.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseAgent = () => resolve({ id: AGENT_ID, name: 'E2EAgent' });
      }),
    );
    const held = deliver({ ...CLAUDE_RELAY_SESSION_START, firedAtMs: before });
    service.fenceRuntime(SESSION_ID);
    const after = Date.now() + 1000;
    releaseAgent();
    expect(await held).toBe(true);

    expect(await deliver({ ...CLAUDE_RELAY_SESSION_START, firedAtMs: before })).toBe(false);
    expect(await deliver({ ...prompt, firedAtMs: before })).toBe(false);
    expect(sessionStore.bindTranscriptFromHook).not.toHaveBeenCalled();
    // Only the hook that came before the rollback was a sign of the session.
    expect(eventEmitter.emit.mock.calls).toEqual([['session.hook', { sessionId: SESSION_ID }]]);

    const cleared = {
      ...CLAUDE_RELAY_SESSION_START,
      claudeSessionId: 'claude-sess-e2e-2',
      source: 'clear',
      transcriptPath: '/home/user/.claude/projects/-home-user-proj/claude-sess-e2e-2.jsonl',
      firedAtMs: after,
    };
    expect(await deliver(cleared)).toBe(true);
    expect(sessionStore.bindTranscriptFromHook).toHaveBeenCalledTimes(1);
    expect(sessionStore.bindTranscriptFromHook).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        providerSessionId: 'claude-sess-e2e-2',
        clear: true,
      }),
    );

    // A relay from before the stamp existed sends none; such a hook is applied as before.
    expect(await deliver(prompt)).toBe(true);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'session.turn.hook',
      expect.objectContaining({ sessionId: SESSION_ID, kind: 'prompt-submitted' }),
    );
  });
});
