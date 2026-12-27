import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { Logger } from '@nestjs/common';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import {
  TranscriptPersistenceListener,
  type PersistOutcome,
} from './transcript-persistence.listener';
import { TranscriptPathValidator } from './transcript-path-validator.service';
import { EventsService } from '../../events/services/events.service';
import { ValidationError } from '../../../common/errors/error-types';
import type { SessionReaderAdapterFactory } from '../adapters/session-reader-adapter.factory';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import type {
  SessionReaderAdapter,
  SessionFileInfo,
  TranscriptCandidateMetadata,
} from '../adapters/session-reader-adapter.interface';
import { CodexSessionReaderAdapter } from '../adapters/codex-session-reader.adapter';
import { readFileHead } from '../adapters/utils/file-search.util';
import type { ClaudeHooksSessionStartedEventPayload } from '../../events/catalog/claude.hooks.session.started';
import type { SessionStartedEventPayload } from '../../events/catalog/session.started';
import { createMockAgent, createMockProvider } from '../../../../test/factories';
import { createMockTrack, createMockTrackWorktree } from '../../../../test/factories/track';

jest.mock('../adapters/utils/file-search.util', () => ({
  readFileHead: jest.fn(),
}));

jest.mock('node:fs/promises', () => ({
  realpath: jest.fn(),
  lstat: jest.fn(),
  readFile: jest.fn(),
}));

// Real Codex metadata parser, reused so the shared adapter mock extracts
// session_meta byte-identically to production. extractCandidateMetadata parses
// content only (no pricing / fs), so a bare instance is sufficient.
const codexMetadataParser = new CodexSessionReaderAdapter(undefined as unknown as never);

const mockReadFileHead = readFileHead as jest.MockedFunction<typeof readFileHead>;
const mockRealpath = jest.mocked(fsPromises.realpath);
const DISCOVERY_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000] as const;

async function advanceDiscoveryRetryDelay(delayIndex: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(DISCOVERY_BACKOFF_MS[delayIndex]);
}

async function advanceAllDiscoveryRetries(): Promise<void> {
  for (const delayMs of DISCOVERY_BACKOFF_MS) {
    await jest.advanceTimersByTimeAsync(delayMs);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockDb() {
  const mockGetStartedAt = jest.fn();
  const mockAllAssignedTranscriptPaths = jest.fn().mockReturnValue([]);
  const mockAllAssignedDbCandidates = jest.fn().mockReturnValue([]);
  const mockPrepare = jest.fn((sql: string) => {
    if (sql.includes('SELECT id, transcript_path FROM sessions'))
      return { all: mockAllAssignedTranscriptPaths };
    if (sql.includes('provider_session_id IS NOT NULL'))
      return { all: mockAllAssignedDbCandidates };
    if (sql.includes('SELECT started_at')) return { get: mockGetStartedAt };
    throw new Error('Unexpected listener SQL: ' + sql);
  });
  const mockDb = {
    session: { client: { prepare: mockPrepare } },
  } as unknown as BetterSQLite3Database;
  return {
    mockDb,
    mockPrepare,
    mockGetStartedAt,
    mockAllAssignedTranscriptPaths,
    mockAllAssignedDbCandidates,
  };
}

function createMockStorage(): jest.Mocked<
  Pick<
    StorageService,
    | 'getAgent'
    | 'getProfileProviderConfig'
    | 'getProvider'
    | 'getProject'
    | 'getTrack'
    | 'listWorktrees'
  >
> {
  return {
    getAgent: jest.fn().mockResolvedValue({
      id: 'agent-1',
      projectId: 'project-1',
      profileId: 'profile-1',
      providerConfigId: 'config-1',
      name: 'TestAgent',
      description: null,
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    }),
    getProfileProviderConfig: jest.fn().mockResolvedValue({
      id: 'config-1',
      profileId: 'profile-1',
      providerId: 'provider-1',
      name: 'Claude Config',
      options: null,
      env: null,
      position: 0,
    }),
    getProvider: jest.fn().mockResolvedValue({
      id: 'provider-1',
      name: 'claude',
      binPath: null,
      mcpConfigured: false,
    }),
    getProject: jest.fn().mockResolvedValue({
      id: 'project-1',
      name: 'TestProject',
      rootPath: '/home/user/my-project',
      isTemplate: false,
    }),
    getTrack: jest.fn(),
    listWorktrees: jest.fn(),
  };
}

function createMockAdapterFactory(
  adapter?: SessionReaderAdapter,
): jest.Mocked<Pick<SessionReaderAdapterFactory, 'getAdapter'>> {
  return {
    getAdapter: jest.fn().mockReturnValue(adapter ?? null),
  };
}

function createMockAdapter(): jest.Mocked<
  Pick<SessionReaderAdapter, 'discoverSessionFile' | 'extractCandidateMetadata'>
> {
  return {
    discoverSessionFile: jest.fn().mockResolvedValue([]),
    // The discovery pipeline sources candidate metadata through the adapter
    // seam, so the shared mock parses session_meta exactly as the real Codex
    // adapter does. Non-session_meta content yields undefined, leaving generic
    // content/short-id/timestamp matching unchanged.
    extractCandidateMetadata: jest.fn((content: string) =>
      codexMetadataParser.extractCandidateMetadata(content),
    ),
  };
}

/**
 * A DB-backed session-reader adapter mock (`sourceKind: 'db'`). The listener
 * routes DB-backed sources through `handleDbBackedDiscovery` before any file
 * strategy, so only `discoverSessionFile` + the `sourceKind` marker are needed.
 */
function createMockDbBackedAdapter(providerName: string): jest.Mocked<
  Pick<SessionReaderAdapter, 'discoverSessionFile' | 'sourceKind' | 'providerName'>
> & {
  providerName: string;
  sourceKind: 'db';
} {
  return {
    providerName,
    sourceKind: 'db',
    incrementalMode: 'snapshot',
    discoverSessionFile: jest.fn().mockResolvedValue([]),
  } as never;
}

/** OpenCode candidate: every session shares one container `opencode.db`,
 *  distinguished by its `ses_…` providerSessionId. Mirrors the real adapter
 *  shape (`opencode-session-reader.adapter.ts:87-93`). */
function opencodeCandidate(overrides: Partial<SessionFileInfo> = {}): SessionFileInfo {
  return {
    filePath: '/home/user/.local/share/opencode/opencode.db',
    providerName: 'opencode',
    providerSessionId: 'ses_01HTEST0000000000000000001',
    sizeBytes: 0,
    lastModified: '2026-02-25T10:00:00.000Z',
    ...overrides,
  };
}

/** agy candidate: one per-conversation `conversations/<convId>.db`, carrying
 *  the conversationId as `providerSessionId`. Mirrors the real adapter shape
 *  (`antigravity-session-reader.adapter.ts:98-107`). */
function agyCandidate(overrides: Partial<SessionFileInfo> = {}): SessionFileInfo {
  return {
    filePath: '/home/user/.gemini/antigravity-cli/conversations/conv-test-0001.db',
    providerName: 'agy',
    providerSessionId: 'conv-test-0001',
    sizeBytes: 0,
    lastModified: '2026-02-25T10:00:00.000Z',
    ...overrides,
  };
}

function makeFileInfo(overrides: Partial<SessionFileInfo> = {}): SessionFileInfo {
  return {
    filePath: '/home/user/.claude/projects/-home-user-my-project/abc123.jsonl',
    providerName: 'claude',
    sizeBytes: 1024,
    lastModified: new Date().toISOString(),
    ...overrides,
  };
}

function codexSessionMetaContent(overrides: {
  providerSessionId?: string;
  timestamp?: string;
  cwd?: string;
  body?: string;
}): string {
  return `${JSON.stringify({
    timestamp: overrides.timestamp ?? '2026-02-25T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: overrides.providerSessionId ?? 'codex-session-1',
      timestamp: overrides.timestamp ?? '2026-02-25T10:00:00.000Z',
      cwd: overrides.cwd ?? '/home/user/my-project',
    },
  })}\n${overrides.body ?? ''}`;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TranscriptPersistenceListener', () => {
  let listener: TranscriptPersistenceListener;
  let mockValidator: jest.Mocked<Pick<TranscriptPathValidator, 'validateShape'>>;
  let mockEvents: jest.Mocked<Pick<EventsService, 'publish'>>;
  let mockGetStartedAt: jest.Mock;
  let mockAllAssignedTranscriptPaths: jest.Mock;
  let mockAllAssignedDbCandidates: jest.Mock;
  let mockPrepare: jest.Mock;
  let mockStore: jest.Mocked<
    Pick<
      SessionRowStore,
      | 'getTranscriptMetadata'
      | 'bindTranscriptFromHook'
      | 'bindDiscoveredTranscript'
      | 'backfillTranscriptProviderSessionId'
      | 'bindProviderSessionIdIfAbsent'
      | 'getSessionProjectScope'
      | 'usageAttempt'
    >
  >;
  let mockStorage: ReturnType<typeof createMockStorage>;
  let mockAdapterFactory: ReturnType<typeof createMockAdapterFactory>;

  const hookPayload: ClaudeHooksSessionStartedEventPayload = {
    claudeSessionId: 'claude-sess-123',
    source: 'startup',
    model: 'claude-sonnet-4-6',
    transcriptPath: '/home/user/.claude/projects/my-proj/session.jsonl',
    tmuxSessionName: 'agent-session',
    projectId: '11111111-1111-1111-1111-111111111111',
    agentId: '22222222-2222-2222-2222-222222222222',
    sessionId: '33333333-3333-3333-3333-333333333333',
  };

  const sessionStartedPayload: SessionStartedEventPayload = {
    sessionId: '33333333-3333-3333-3333-333333333333',
    projectId: '11111111-1111-1111-1111-111111111111',
    epicId: null,
    agentId: '22222222-2222-2222-2222-222222222222',
    tmuxSessionName: 'agent-session',
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    mockReadFileHead.mockResolvedValue('');

    mockStore = {
      getTranscriptMetadata: jest
        .fn()
        .mockReturnValue({ transcript_path: null, provider_session_id: null }),
      bindTranscriptFromHook: jest.fn().mockReturnValue(1),
      bindDiscoveredTranscript: jest.fn().mockResolvedValue({ kind: 'bound' }),
      backfillTranscriptProviderSessionId: jest
        .fn()
        .mockResolvedValue({ kind: 'backfilledId', sessionId: sessionStartedPayload.sessionId }),
      bindProviderSessionIdIfAbsent: jest.fn().mockReturnValue(1),
      getSessionProjectScope: jest.fn().mockReturnValue({
        sessionId: sessionStartedPayload.sessionId,
        agentId: sessionStartedPayload.agentId,
        projectId: 'project-1',
      }),
      usageAttempt: jest.fn(),
    };
    const db = createMockDb();
    mockPrepare = db.mockPrepare;
    mockGetStartedAt = db.mockGetStartedAt;
    mockAllAssignedTranscriptPaths = db.mockAllAssignedTranscriptPaths;
    mockAllAssignedDbCandidates = db.mockAllAssignedDbCandidates;
    mockRealpath.mockImplementation(async (filePath) => filePath.toString());

    mockValidator = {
      validateShape: jest.fn().mockReturnValue('/normalized/path/session.jsonl'),
    };

    mockEvents = {
      publish: jest.fn().mockResolvedValue('event-id'),
    };

    mockStore.getTranscriptMetadata.mockReturnValue({
      transcript_path: null,
      provider_session_id: null,
    });

    mockStorage = createMockStorage();
    mockAdapterFactory = createMockAdapterFactory();

    const mockProviderAdapterFactory = {
      getAdapter: jest.fn().mockImplementation((name: string) => {
        if (name === 'claude') {
          return {
            providerName: 'claude',
            hooksEnabled: true,
            hooksProvideTranscriptPath: true,
            transcriptDiscoveryStrategy: 'first',
            transcriptContentSearchMaxBytes: 16_384,
            providerSessionIdRequiredForRestore: false,
          };
        }
        if (name === 'copilot') {
          return {
            providerName: 'copilot',
            hooksEnabled: true,
            hooksProvideTranscriptPath: false,
          };
        }
        if (name === 'devin') {
          return {
            providerName: 'devin',
            hooksEnabled: true,
            hooksProvideTranscriptPath: false,
            transcriptDiscoveryStrategy: 'first',
            providerSessionIdRequiredForRestore: true,
            transcriptAppearsAfterTurn: true,
          };
        }
        if (name === 'acme') {
          return {
            providerName: 'acme',
            hooksEnabled: true,
            hooksProvideTranscriptPath: true,
          };
        }
        if (name === 'codex') {
          return {
            providerName: 'codex',
            transcriptDiscoveryStrategy: 'all',
            transcriptContentSearchMaxBytes: 65_536,
            contentMatchMaxCandidates: 200,
            providerSessionIdRequiredForRestore: true,
          };
        }
        if (name === 'agy') {
          return {
            providerName: 'agy',
            transcriptDiscoveryStrategy: 'all',
            transcriptContentSearchMaxBytes: 32_768,
            providerSessionIdRequiredForRestore: true,
          };
        }
        return { providerName: name };
      }),
    };

    listener = new TranscriptPersistenceListener(
      db.mockDb,
      mockValidator as unknown as TranscriptPathValidator,
      mockEvents as unknown as EventsService,
      mockAdapterFactory as unknown as SessionReaderAdapterFactory,
      mockStorage as unknown as StorageService,
      mockProviderAdapterFactory as unknown as never,
      mockStore as unknown as SessionRowStore,
      { firedBeforeFence: () => false } as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // Hook-based discovery (existing tests, updated method name)
  // -------------------------------------------------------------------------

  describe('handleHookSessionStarted', () => {
    it('should persist transcript path and publish discovery event', async () => {
      await listener.handleHookSessionStarted(hookPayload);

      expect(mockValidator.validateShape).toHaveBeenCalledWith(
        hookPayload.transcriptPath,
        'claude',
      );

      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalledWith({
        transcriptPath: '/normalized/path/session.jsonl',
        providerSessionId: 'claude-sess-123',
        updatedAt: expect.any(String),
        sessionId: '33333333-3333-3333-3333-333333333333',
      });
      expect(mockEvents.publish).toHaveBeenCalledWith('session.transcript.discovered', {
        sessionId: '33333333-3333-3333-3333-333333333333',
        agentId: '22222222-2222-2222-2222-222222222222',
        projectId: '11111111-1111-1111-1111-111111111111',
        transcriptPath: '/normalized/path/session.jsonl',
        providerName: 'claude',
        providerSessionId: 'claude-sess-123',
      });
    });

    it.each([
      { name: 'missing transcript path', patch: { transcriptPath: undefined } },
      { name: 'null session ID', patch: { sessionId: null } },
    ])('skips $name', async ({ patch }) => {
      await listener.handleHookSessionStarted({ ...hookPayload, ...patch });
      expect(mockValidator.validateShape).not.toHaveBeenCalled();
      expect(mockPrepare).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip persistence when path validation fails', async () => {
      mockValidator.validateShape.mockImplementation(() => {
        throw new ValidationError('path outside allowed root');
      });

      await listener.handleHookSessionStarted(hookPayload);

      expect(mockValidator.validateShape).toHaveBeenCalled();
      expect(mockPrepare).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should handle session not found gracefully (0 changes)', async () => {
      mockStore.bindTranscriptFromHook.mockReturnValue(0);

      await listener.handleHookSessionStarted(hookPayload);

      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalled();
      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip discovery event when agentId is null', async () => {
      const payload = { ...hookPayload, agentId: null };

      await listener.handleHookSessionStarted(payload);

      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalled();
      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should not propagate errors from DB update', async () => {
      mockStore.bindTranscriptFromHook.mockImplementation(() => {
        throw new Error('SQLITE_BUSY');
      });

      await expect(listener.handleHookSessionStarted(hookPayload)).resolves.not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // Copilot hook lifecycle CONFIRMATION (HookCapability adopter #2)
  // Phase-1 owns binding; the hook never (re)binds — it confirms + warns.
  // -------------------------------------------------------------------------

  describe('handleHookSessionStarted — Copilot confirmation path', () => {
    const SID = '33333333-3333-3333-3333-333333333333';
    const COPILOT_TRANSCRIPT = '/home/user/.copilot/session-state/33333333/events.jsonl';

    const copilotSessionStart: ClaudeHooksSessionStartedEventPayload = {
      // Publisher mirrors providerSessionId into claudeSessionId (P3-2 bridge).
      claudeSessionId: 'copilot-sess-1',
      providerName: 'copilot',
      providerSessionId: 'copilot-sess-1',
      source: 'new',
      tmuxSessionName: 'agent-session',
      projectId: '11111111-1111-1111-1111-111111111111',
      agentId: '22222222-2222-2222-2222-222222222222',
      sessionId: SID,
      // NOTE: Copilot SessionStart carries NO transcriptPath.
    };

    it.each([
      {
        name: 'matching provider ID',
        boundId: 'copilot-sess-1',
        known: true,
        transcriptPath: undefined,
        warning: undefined,
      },
      {
        name: 'provider ID mismatch',
        boundId: 'a-different-bound-id',
        known: true,
        transcriptPath: undefined,
        warning: 'provider_session_id mismatch',
      },
      {
        name: 'transcript path mismatch',
        boundId: 'copilot-sess-1',
        known: true,
        transcriptPath: '/home/user/.copilot/session-state/OTHER/events.jsonl',
        warning: 'transcript_path mismatch',
      },
      {
        name: 'unknown session',
        boundId: 'copilot-sess-1',
        known: false,
        transcriptPath: undefined,
        warning: 'unknown session',
      },
      {
        name: 'matching transcript path',
        boundId: 'copilot-sess-1',
        known: true,
        transcriptPath: COPILOT_TRANSCRIPT,
        warning: undefined,
      },
    ])('never rebinds Copilot for $name', async ({ boundId, known, transcriptPath, warning }) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockStore.getTranscriptMetadata.mockReturnValue(
        known ? { transcript_path: COPILOT_TRANSCRIPT, provider_session_id: boundId } : undefined,
      );
      try {
        await listener.handleHookSessionStarted({ ...copilotSessionStart, transcriptPath });
        expect(mockStore.bindTranscriptFromHook).not.toHaveBeenCalled();
        expect(mockValidator.validateShape).not.toHaveBeenCalled();
        expect(mockEvents.publish).not.toHaveBeenCalled();
        if (warning) {
          const context =
            warning === 'provider_session_id mismatch'
              ? {
                  sessionId: SID,
                  providerName: 'copilot',
                  bound: boundId,
                  incoming: 'copilot-sess-1',
                }
              : { sessionId: SID, providerName: 'copilot' };
          expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining(context),
            expect.stringContaining(warning),
          );
        }
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Fake-adapter proof: a hypothetical hook-capable provider with
  // hooksProvideTranscriptPath=true binds through the generic path with
  // ZERO listener edits — the capability lookup does all the work.
  // -------------------------------------------------------------------------

  describe('handleHookSessionStarted — generic bind proof (fake hook-capable provider)', () => {
    it('a provider with hooksProvideTranscriptPath=true binds via the generic capability path', async () => {
      const acmePayload: ClaudeHooksSessionStartedEventPayload = {
        claudeSessionId: 'acme-sess-1',
        providerName: 'acme',
        providerSessionId: 'acme-sess-1',
        source: 'startup',
        transcriptPath: '/home/user/.acme/sessions/session.jsonl',
        tmuxSessionName: 'agent-session',
        projectId: '11111111-1111-1111-1111-111111111111',
        agentId: '22222222-2222-2222-2222-222222222222',
        sessionId: '33333333-3333-3333-3333-333333333333',
      };

      await listener.handleHookSessionStarted(acmePayload);

      expect(mockValidator.validateShape).toHaveBeenCalledWith(acmePayload.transcriptPath, 'acme');
      expect(mockStore.bindTranscriptFromHook).toHaveBeenCalledWith({
        transcriptPath: '/normalized/path/session.jsonl',
        providerSessionId: 'acme-sess-1',
        updatedAt: expect.any(String),
        sessionId: '33333333-3333-3333-3333-333333333333',
      });
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          providerName: 'acme',
          providerSessionId: 'acme-sess-1',
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Devin confirm path: hooks carry no transcriptPath (the export isn't written
  // until a turn completes) but DO carry the authoritative providerSessionId —
  // backfilled here so restore doesn't wait on discovery.
  // -------------------------------------------------------------------------

  describe('handleHookSessionStarted — Devin provider_session_id backfill', () => {
    const SID = '33333333-3333-3333-3333-333333333333';
    const devinSessionStart: ClaudeHooksSessionStartedEventPayload = {
      providerName: 'devin',
      providerSessionId: 'first-echidna',
      claudeSessionId: 'first-echidna',
      source: 'startup',
      tmuxSessionName: 'devchain-x',
      projectId: '11111111-1111-1111-1111-111111111111',
      agentId: '22222222-2222-2222-2222-222222222222',
      sessionId: SID,
      // NOTE: Devin SessionStart carries NO transcriptPath.
    };

    it('binds provider_session_id from the hook before the export exists', async () => {
      await listener.handleHookSessionStarted(devinSessionStart);

      expect(mockStore.bindTranscriptFromHook).not.toHaveBeenCalled();
      expect(mockValidator.validateShape).not.toHaveBeenCalled();
      expect(mockStore.bindProviderSessionIdIfAbsent).toHaveBeenCalledWith({
        sessionId: SID,
        providerSessionId: 'first-echidna',
        providerName: 'devin',
        updatedAt: expect.any(String),
      });
      expect(mockEvents.publish).toHaveBeenCalledWith('session.providerSessionId.discovered', {
        sessionId: SID,
        providerSessionId: 'first-echidna',
        providerName: 'devin',
      });
    });

    it('does not publish when the guarded write loses the race', async () => {
      mockStore.bindProviderSessionIdIfAbsent.mockReturnValue(0);

      await listener.handleHookSessionStarted(devinSessionStart);

      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('never overwrites a bound id on hook mismatch', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: null,
        provider_session_id: 'other-id',
      });
      try {
        await listener.handleHookSessionStarted(devinSessionStart);
        expect(mockStore.bindProviderSessionIdIfAbsent).not.toHaveBeenCalled();
        expect(mockEvents.publish).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ bound: 'other-id', incoming: 'first-echidna' }),
          expect.stringContaining('mismatch'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('writes nothing for an unknown provider (adapter unresolvable)', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      try {
        await listener.handleHookSessionStarted({
          ...devinSessionStart,
          providerName: 'not-a-real-provider',
        });
      } finally {
        warnSpy.mockRestore();
      }
      expect(mockStore.bindProviderSessionIdIfAbsent).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalledWith(
        'session.providerSessionId.discovered',
        expect.anything(),
      );
    });

    it('writes nothing for a known provider that is not hook-capable (codex)', async () => {
      await listener.handleHookSessionStarted({
        ...devinSessionStart,
        providerName: 'codex',
      });
      expect(mockStore.bindProviderSessionIdIfAbsent).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalledWith(
        'session.providerSessionId.discovered',
        expect.anything(),
      );
    });

    it('does not backfill when a contradictory transcriptPath fails the bound-path guard', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      // Row has a bound transcript_path but a still-NULL provider_session_id;
      // the incoming hook carries a DIFFERENT path — the mismatch guard must
      // fire before any provider_session_id write.
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: '/bound/transcript.jsonl',
        provider_session_id: null,
      });
      try {
        await listener.handleHookSessionStarted({
          ...devinSessionStart,
          transcriptPath: '/different/transcript.jsonl',
        });
      } finally {
        warnSpy.mockRestore();
      }
      expect(mockStore.bindProviderSessionIdIfAbsent).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalledWith(
        'session.providerSessionId.discovered',
        expect.anything(),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Idle-triggered re-discovery: only for adapters whose transcript appears
  // after a turn (Devin's --export), which can outlast the launch backoff.
  // -------------------------------------------------------------------------

  describe('handleActivityChanged (idle-triggered re-discovery)', () => {
    const SID = '33333333-3333-3333-3333-333333333333';
    let mockAdapter: ReturnType<typeof createMockAdapter>;

    const idlePayload = {
      sessionId: SID,
      state: 'idle' as const,
      lastActivityAt: null,
      busySince: null,
    };

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(mockAdapter as unknown as SessionReaderAdapter);
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({ id: 'provider-1', name: 'devin', binPath: null }),
      );
    });

    it('binds a Devin export that materializes after the launch retries exhaust', async () => {
      // session.started races the export: the file is absent for the whole
      // backoff window, so nothing binds.
      mockAdapter.discoverSessionFile.mockResolvedValue([]);
      const started = listener.handleSessionStarted(sessionStartedPayload);
      await advanceAllDiscoveryRetries();
      await started;
      expect(mockStore.bindDiscoveredTranscript).not.toHaveBeenCalled();

      // Turn completes → export flushed → the idle transition re-discovers it.
      const devinFile = makeFileInfo({
        filePath: `/home/user/.devchain/provider-transcripts/devin/${SID}.json`,
        providerName: 'devin',
        providerSessionId: 'first-echidna',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([devinFile]);

      const idle = listener.handleActivityChanged(idlePayload);
      await jest.advanceTimersByTimeAsync(0);
      await idle;

      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: SID,
          providerSessionId: 'first-echidna',
        }),
      );
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          sessionId: SID,
          providerName: 'devin',
          providerSessionId: 'first-echidna',
        }),
      );
    });

    it('ignores busy transitions', async () => {
      await listener.handleActivityChanged({ ...idlePayload, state: 'busy' });

      expect(mockStore.getSessionProjectScope).not.toHaveBeenCalled();
      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
    });

    it('skips sessions whose binding is already complete', async () => {
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: `/home/user/.devchain/provider-transcripts/devin/${SID}.json`,
        provider_session_id: 'first-echidna',
      });

      await listener.handleActivityChanged(idlePayload);

      expect(mockStore.getSessionProjectScope).not.toHaveBeenCalled();
      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
    });

    it.each(['codex', 'claude'])(
      'skips %s: its transcript does not appear after the turn',
      async (providerName) => {
        mockStorage.getProvider.mockResolvedValue(
          createMockProvider({ id: 'provider-1', name: providerName, binPath: null }),
        );

        await listener.handleActivityChanged(idlePayload);

        expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
      },
    );

    it('skips when the session has no agent scope', async () => {
      mockStore.getSessionProjectScope.mockReturnValue(null);

      await listener.handleActivityChanged(idlePayload);

      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
    });

    it('preserves one pending rerun when idle arrives during the final unsuccessful attempt', async () => {
      // The launch-discovery loop reaches its LAST attempt with the file still
      // absent; the call hangs on a deferred promise while a turn end arrives —
      // the pending rerun must fire once more after the loop exits and bind.
      let activeCalls = 0;
      let maxActive = 0;
      let call = 0;
      let resolveFinal: ((v: never[]) => void) | null = null;
      mockAdapter.discoverSessionFile.mockImplementation(async () => {
        call += 1;
        activeCalls += 1;
        maxActive = Math.max(maxActive, activeCalls);
        try {
          if (call === 7) {
            // Final attempt of the launch loop — defer until the test releases it.
            return await new Promise<never[]>((resolve) => {
              resolveFinal = resolve;
            });
          }
          if (call >= 8) {
            return [
              makeFileInfo({
                filePath: `/home/user/.devchain/provider-transcripts/devin/${SID}.json`,
                providerName: 'devin',
                providerSessionId: 'first-echidna',
              }),
            ];
          }
          return [];
        } finally {
          activeCalls -= 1;
        }
      });

      const started = listener.handleSessionStarted(sessionStartedPayload);
      // Let the loop reach the deferred final attempt.
      await advanceAllDiscoveryRetries();

      // Turn end arrives while the final attempt is still in flight.
      const idle = listener.handleActivityChanged(idlePayload);
      await jest.advanceTimersByTimeAsync(0);
      await idle;

      expect(call).toBe(7);
      resolveFinal!([] as never[]);
      await started;
      await advanceAllDiscoveryRetries();

      expect(call).toBe(8);
      expect(maxActive).toBe(1);
      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SID, providerSessionId: 'first-echidna' }),
      );
    });

    it('does not queue a rerun for a duplicate session.started while a loop owns the session', async () => {
      let release: (() => void) | null = null;
      let calls = 0;
      mockAdapter.discoverSessionFile.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return [];
      });

      const started = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);

      // Second launch signal while the first loop owns the session: returns
      // immediately and MUST NOT queue a pending rerun.
      await listener.handleSessionStarted(sessionStartedPayload);

      release!();
      await advanceAllDiscoveryRetries();
      await started;

      // The queued-second-signal rerun never happened: only the first loop ran
      // (initial attempt + DISCOVERY_MAX_RETRIES retries = 7 adapter calls).
      expect(calls).toBe(7);
      expect(mockStore.bindDiscoveredTranscript).not.toHaveBeenCalled();
    });

    it('suppresses a queued rerun once the binding gate is complete', async () => {
      let resolveFinal: ((v: never[]) => void) | null = null;
      let call = 0;
      mockAdapter.discoverSessionFile.mockImplementation(async () => {
        call += 1;
        if (call === 7) {
          return await new Promise<never[]>((resolve) => {
            resolveFinal = resolve;
          });
        }
        return [];
      });

      const started = listener.handleSessionStarted(sessionStartedPayload);
      await advanceAllDiscoveryRetries();

      // Idle queues a pending rerun while the gate still needs binding.
      const idle = listener.handleActivityChanged(idlePayload);
      await jest.advanceTimersByTimeAsync(0);
      await idle;

      // Another path completes the binding before the loop's tail check.
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: `/home/user/.devchain/provider-transcripts/devin/${SID}.json`,
        provider_session_id: 'first-echidna',
      });

      resolveFinal!([] as never[]);
      await started;
      await advanceAllDiscoveryRetries();

      expect(call).toBe(7);
      expect(mockStore.bindDiscoveredTranscript).not.toHaveBeenCalled();
    });
  });

  describe('persistDiscoveredPath outcomes', () => {
    async function persistDiscoveredPath(
      fileOverrides: Partial<SessionFileInfo>,
      providerName = 'codex',
    ): Promise<PersistOutcome> {
      return (
        listener as unknown as {
          persistDiscoveredPath: (
            sessionId: string,
            agentId: string,
            projectId: string,
            file: SessionFileInfo,
            providerName: string,
          ) => Promise<PersistOutcome>;
        }
      ).persistDiscoveredPath(
        sessionStartedPayload.sessionId,
        sessionStartedPayload.agentId,
        'project-1',
        makeFileInfo({ providerName, ...fileOverrides }),
        providerName,
      );
    }

    it.each([
      { name: 'bind with provider id', providerSessionId: 'codex-session-1', kind: 'persisted' },
      { name: 'path-only bind', providerSessionId: undefined, kind: 'persistedPathOnly' },
    ])('publishes discovered metadata for $name', async ({ providerSessionId, kind }) => {
      expect(await persistDiscoveredPath({ providerSessionId })).toEqual({
        kind,
        sessionId: sessionStartedPayload.sessionId,
      });
      expect(mockEvents.publish).toHaveBeenCalledWith('session.transcript.discovered', {
        sessionId: sessionStartedPayload.sessionId,
        agentId: sessionStartedPayload.agentId,
        projectId: 'project-1',
        transcriptPath: '/normalized/path/session.jsonl',
        providerName: 'codex',
        providerSessionId,
      });
      expect(mockEvents.publish).not.toHaveBeenCalledWith(
        'session.providerSessionId.discovered',
        expect.anything(),
      );
    });

    it('publishes the provider-id repair after an existing-path bind outcome', async () => {
      mockStore.bindDiscoveredTranscript.mockResolvedValue({ kind: 'needsBackfill' });
      expect(await persistDiscoveredPath({ providerSessionId: 'codex-session-1' })).toEqual({
        kind: 'backfilledId',
        sessionId: sessionStartedPayload.sessionId,
      });
      expect(mockEvents.publish).toHaveBeenCalledWith('session.providerSessionId.discovered', {
        sessionId: sessionStartedPayload.sessionId,
        providerSessionId: 'codex-session-1',
        providerName: 'codex',
      });
    });

    it('supports silent repair without publishing the provider-id event', async () => {
      expect(
        await listener.backfillProviderSessionIdForTranscriptPath({
          sessionId: sessionStartedPayload.sessionId,
          providerName: 'codex',
          transcriptPath: '/normalized/path/session.jsonl',
          providerSessionId: 'codex-session-1',
          emitEvent: false,
        }),
      ).toEqual({ kind: 'backfilledId', sessionId: sessionStartedPayload.sessionId });
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it.each([
      { provider: 'codex', expected: 'persistedPathOnly' },
      { provider: 'claude', expected: 'skipped' },
    ])(
      'keeps the listener provider policy when $provider has no id',
      async ({ provider, expected }) => {
        mockStore.backfillTranscriptProviderSessionId.mockResolvedValue({ kind: 'noIdAvailable' });
        const outcome = await listener.backfillProviderSessionIdForTranscriptPath({
          sessionId: sessionStartedPayload.sessionId,
          providerName: provider,
          transcriptPath: '/normalized/path/session.jsonl',
          providerSessionId: null,
        });
        expect(outcome).toEqual(
          expected === 'skipped'
            ? {
                kind: expected,
                sessionId: sessionStartedPayload.sessionId,
                reason: 'noIdAvailable',
              }
            : { kind: expected, sessionId: sessionStartedPayload.sessionId },
        );
        expect(mockEvents.publish).not.toHaveBeenCalled();
      },
    );

    it('does not publish success after a rejected persistence operation', async () => {
      mockStore.bindDiscoveredTranscript.mockRejectedValue(new Error('transaction failed'));
      await expect(persistDiscoveredPath({ providerSessionId: 'codex-session-1' })).rejects.toThrow(
        'transaction failed',
      );
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Auto-discovery on session launch
  // -------------------------------------------------------------------------

  describe('handleSessionStarted (auto-discovery)', () => {
    let mockAdapter: ReturnType<typeof createMockAdapter>;

    beforeEach(() => {
      mockAdapter = createMockAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(mockAdapter as unknown as SessionReaderAdapter);
      // By default: session has no transcript_path yet
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: null,
        provider_session_id: null,
      });
      mockGetStartedAt.mockReturnValue({ started_at: null });
    });

    it('should discover transcript and persist on first attempt', async () => {
      mockAdapter.discoverSessionFile.mockResolvedValue([makeFileInfo()]);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockStorage.getAgent).toHaveBeenCalledWith(sessionStartedPayload.agentId);
      expect(mockStorage.getProfileProviderConfig).toHaveBeenCalledWith('config-1');
      expect(mockStorage.getProvider).toHaveBeenCalledWith('provider-1');
      expect(mockStorage.getProject).toHaveBeenCalledWith('project-1');

      // File adapters now also receive `sessionId` in the discovery context
      // (backward-compatible widening for deterministic-binding adapters like
      // Copilot). Claude/Codex ignore it — behavior is unchanged.
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledWith({
        projectRoot: '/home/user/my-project',
        sessionId: sessionStartedPayload.sessionId,
      });
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);

      expect(mockValidator.validateShape).toHaveBeenCalledWith(
        '/home/user/.claude/projects/-home-user-my-project/abc123.jsonl',
        'claude',
      );

      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith({
        transcriptPath: '/normalized/path/session.jsonl',
        providerSessionId: null,
        updatedAt: expect.any(String),
        sessionId: sessionStartedPayload.sessionId,
      });

      // Should emit discovery event
      expect(mockEvents.publish).toHaveBeenCalledWith('session.transcript.discovered', {
        sessionId: sessionStartedPayload.sessionId,
        agentId: sessionStartedPayload.agentId,
        projectId: 'project-1',
        transcriptPath: '/normalized/path/session.jsonl',
        providerName: 'claude',
      });
      expect(mockReadFileHead).not.toHaveBeenCalled();
    });

    it('stops without an event when the session started a new run during discovery', async () => {
      mockStore.usageAttempt.mockReturnValue('run-at-start');
      mockStore.bindDiscoveredTranscript.mockResolvedValue({ kind: 'staleAttempt' });
      mockAdapter.discoverSessionFile.mockResolvedValue([makeFileInfo()]);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(60_000);
      await promise;

      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledTimes(1);
      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ expectedRunId: 'run-at-start' }),
      );
      expect(mockEvents.publish).not.toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.anything(),
      );
    });

    it('should match non-Claude transcript by full session UUID content', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );

      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-a.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(
        `{"type":"session_meta","payload":{"id":"abc"},"session":"${sessionStartedPayload.sessionId}"}`,
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledWith(codexFile.filePath, 65_536);
      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          providerName: 'codex',
        }),
      );
    });

    it('should capture Codex rollout that appears after a 12s cold start', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const startedAtMs = Date.now();
      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-cold-start.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile.mockImplementation(async () =>
        Date.now() - startedAtMs >= 12_000 ? [codexFile] : [],
      );
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(6);
      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
    });

    it('should content-match Codex session IDs beyond 16KB but within the 64KB head', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-large-head.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(`${'x'.repeat(40_000)}${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledWith(codexFile.filePath, 65_536);
      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
    });

    it('should scan up to the Codex 200-candidate cap', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const files = Array.from({ length: 150 }, (_, index) =>
        makeFileInfo({
          filePath: `/tmp/codex-${index}.jsonl`,
          providerName: 'codex',
          providerSessionId: `codex-session-${index}`,
        }),
      );
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/codex-149.jsonl'
          ? `session=${sessionStartedPayload.sessionId}`
          : 'different session',
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledTimes(150);
      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/codex-149.jsonl', 'codex');
    });

    it('should use the 200-candidate fallback when a provider has no candidate cap override', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'custom',
          binPath: null,
        }),
      );
      const files = Array.from({ length: 201 }, (_, index) =>
        makeFileInfo({
          filePath: `/tmp/custom-${index}.jsonl`,
          providerName: 'custom',
        }),
      );
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/custom-199.jsonl'
          ? `session=${sessionStartedPayload.sessionId}`
          : 'different session',
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledTimes(200);
      expect(mockReadFileHead).not.toHaveBeenCalledWith('/tmp/custom-200.jsonl', expect.anything());
      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/custom-199.jsonl', 'custom');
    });

    it('skips a native Codex child even when its content matches the full session ID', async () => {
      mockStorage.getProvider.mockResolvedValue(createMockProvider({ name: 'codex' }));
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      mockAdapter.discoverSessionFile.mockResolvedValue(
        ['child', 'parent'].map((id) =>
          makeFileInfo({ filePath: '/tmp/' + id + '.jsonl', providerName: 'codex' }),
        ),
      );
      mockReadFileHead
        .mockResolvedValueOnce(
          JSON.stringify({
            type: 'session_meta',
            payload: {
              id: 'child',
              source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
              timestamp: '2026-02-25T10:00:00.000Z',
              cwd: '/home/user/my-project',
            },
          }) +
            '\n' +
            sessionStartedPayload.sessionId,
        )
        .mockResolvedValue(codexSessionMetaContent({ providerSessionId: 'parent' }));
      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;
      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ providerSessionId: 'parent' }),
      );
    });

    it('should discover Codex transcript by session_meta metadata without session UUID content', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );

      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:05.000Z' });
      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-metadata.jsonl',
        providerName: 'codex',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(
        codexSessionMetaContent({
          providerSessionId: 'codex-session-from-meta',
          timestamp: '2026-02-25T10:00:00.000Z',
        }),
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
      expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith({
        transcriptPath: '/normalized/path/session.jsonl',
        providerSessionId: 'codex-session-from-meta',
        updatedAt: expect.any(String),
        sessionId: sessionStartedPayload.sessionId,
      });
      expect(mockReadFileHead).toHaveBeenCalledTimes(1);
    });

    it('should use content to break ambiguous Codex metadata matches', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      const files = [
        makeFileInfo({
          filePath: '/tmp/codex-a.jsonl',
          providerName: 'codex',
        }),
        makeFileInfo({
          filePath: '/tmp/codex-b.jsonl',
          providerName: 'codex',
        }),
      ];
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/codex-a.jsonl'
          ? codexSessionMetaContent({
              providerSessionId: 'codex-a',
              timestamp: '2026-02-25T10:00:01.000Z',
            })
          : codexSessionMetaContent({
              providerSessionId: 'codex-b',
              timestamp: '2026-02-25T10:00:02.000Z',
              body: `session=${sessionStartedPayload.sessionId}`,
            }),
      );

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/codex-b.jsonl', 'codex');
        expect(logSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: '/tmp/codex-b.jsonl',
            matchType: 'metadata+content',
          }),
          'Auto-discovered transcript via Codex metadata match',
        );
      } finally {
        logSpy.mockRestore();
      }
    });

    it('should fall through to content match when Codex metadata cwd misses project root', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      const codexFile = makeFileInfo({
        filePath: '/tmp/codex-content.jsonl',
        providerName: 'codex',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(
        codexSessionMetaContent({
          providerSessionId: 'codex-content',
          timestamp: '2026-02-25T10:00:01.000Z',
          cwd: '/home/user/other-project',
          body: `session=${sessionStartedPayload.sessionId}`,
        }),
      );

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
        expect(logSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: codexFile.filePath,
            matchType: 'content',
          }),
          'Auto-discovered transcript via content match',
        );
      } finally {
        logSpy.mockRestore();
      }
    });

    it.each(['Main', 'track'] as const)(
      'picks the Codex transcript whose cwd matches the %s agent',
      async (scope) => {
        const projectRoot = '/home/user/my-project';
        const checkout = scope === 'Main' ? projectRoot : '/home/user/track-checkout';
        if (scope === 'track') {
          const gitFile = path.join(checkout, '.git');
          const admin = '/home/user/repo/.git/worktrees/track';
          jest.mocked(fsPromises.lstat).mockImplementation(
            async (file) =>
              ({
                isDirectory: () => file === checkout,
                isFile: () => file === gitFile || file === path.join(admin, 'gitdir'),
              }) as Awaited<ReturnType<typeof fsPromises.lstat>>,
          );
          jest
            .mocked(fsPromises.readFile)
            .mockResolvedValueOnce(`gitdir: ${admin}\n`)
            .mockResolvedValueOnce(`${gitFile}\n`);
          const track = createMockTrack({ projectId: 'project-1' });
          mockStorage.getAgent.mockResolvedValue(
            createMockAgent({
              id: 'agent-1',
              projectId: track.projectId,
              providerConfigId: 'config-1',
              trackId: track.id,
            }),
          );
          mockStorage.getTrack.mockResolvedValue(track);
          mockStorage.listWorktrees.mockResolvedValue([createMockTrackWorktree(track, checkout)]);
        }
        mockStorage.getProvider.mockResolvedValue(
          createMockProvider({
            id: 'provider-1',
            name: 'codex',
            binPath: null,
          }),
        );
        mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
        const files = [
          makeFileInfo({
            filePath: '/tmp/wrong-project.jsonl',
            providerName: 'codex',
          }),
          makeFileInfo({
            filePath: '/tmp/right-project.jsonl',
            providerName: 'codex',
          }),
        ];
        mockAdapter.discoverSessionFile.mockResolvedValue(files);
        mockReadFileHead.mockImplementation(async (filePath: string) =>
          filePath === '/tmp/wrong-project.jsonl'
            ? codexSessionMetaContent({
                providerSessionId: 'codex-wrong',
                timestamp: '2026-02-25T10:00:01.000Z',
                cwd: scope === 'Main' ? '/home/user/other-project' : projectRoot,
              })
            : codexSessionMetaContent({
                providerSessionId: 'codex-right',
                timestamp: '2026-02-25T10:00:02.000Z',
                cwd: checkout,
              }),
        );

        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith(
          '/tmp/right-project.jsonl',
          'codex',
        );
        expect(mockValidator.validateShape).not.toHaveBeenCalledWith(
          '/tmp/wrong-project.jsonl',
          'codex',
        );
      },
    );

    it('should not metadata-match partially flushed Codex candidates without providerSessionId', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      mockAdapter.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/tmp/partial.jsonl', providerName: 'codex' }),
      ]);
      mockReadFileHead.mockResolvedValue('{"type":"session_meta","payload":{"cwd":');

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockEvents.publish).not.toHaveBeenCalled();
      expect(mockValidator.validateShape).not.toHaveBeenCalled();
    });

    it('should exclude Codex candidates already assigned to another session', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      mockAllAssignedTranscriptPaths.mockReturnValue([
        { id: 'other-session', transcript_path: '/tmp/already-assigned.jsonl' },
      ]);
      mockAdapter.discoverSessionFile.mockResolvedValue([
        makeFileInfo({
          filePath: '/tmp/already-assigned.jsonl',
          providerName: 'codex',
        }),
      ]);
      mockReadFileHead.mockResolvedValue(
        codexSessionMetaContent({
          providerSessionId: 'codex-already-assigned',
          timestamp: '2026-02-25T10:00:00.000Z',
          body: `session=${sessionStartedPayload.sessionId}`,
        }),
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockEvents.publish).not.toHaveBeenCalled();
      expect(mockValidator.validateShape).not.toHaveBeenCalled();
    });

    it('should use cwd-filtered timestamp fallback to pick the closest Codex rollout', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      const files = [
        makeFileInfo({ filePath: '/tmp/far.jsonl', providerName: 'codex' }),
        makeFileInfo({ filePath: '/tmp/close.jsonl', providerName: 'codex' }),
      ];
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/far.jsonl'
          ? codexSessionMetaContent({
              providerSessionId: 'codex-far',
              timestamp: '2026-02-25T10:00:20.000Z',
            })
          : codexSessionMetaContent({
              providerSessionId: 'codex-close',
              timestamp: '2026-02-25T10:00:05.000Z',
            }),
      );

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await advanceAllDiscoveryRetries();
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/close.jsonl', 'codex');
        expect(
          mockRealpath.mock.calls.filter((call) => call[0] === '/home/user/my-project'),
        ).toHaveLength(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: '/tmp/close.jsonl',
            matchType: 'timestamp-fallback',
          }),
          'Auto-discovered transcript via timestamp heuristic fallback',
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('safeRealpath should fall back to a normalized absolute path without throwing', async () => {
      mockRealpath.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      await expect(
        (
          listener as unknown as {
            safeRealpath: (filePath: string) => Promise<string>;
          }
        ).safeRealpath('relative/missing.jsonl'),
      ).resolves.toBe(path.normalize(path.resolve('relative/missing.jsonl')));
    });

    it('should match non-Claude transcript by bare short prefix content', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );

      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-short.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(`id=${sessionStartedPayload.sessionId.slice(0, 8)}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          providerName: 'codex',
        }),
      );
    });

    it('should call readFileHead once per scanned file', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const files = [
        makeFileInfo({ filePath: '/tmp/a.jsonl', providerName: 'codex' }),
        makeFileInfo({ filePath: '/tmp/b.jsonl', providerName: 'codex' }),
        makeFileInfo({
          filePath: '/tmp/c.jsonl',
          providerName: 'codex',
          providerSessionId: 'codex-session-1',
        }),
      ];
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead
        .mockResolvedValueOnce('nothing')
        .mockResolvedValueOnce('still nothing')
        .mockResolvedValueOnce(`Session ${sessionStartedPayload.sessionId.slice(0, 8)}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledTimes(3);
      const calledPaths = mockReadFileHead.mock.calls.map((call) => call[0]);
      expect(new Set(calledPaths).size).toBe(3);
      expect(calledPaths).toEqual(['/tmp/a.jsonl', '/tmp/b.jsonl', '/tmp/c.jsonl']);
    });

    it('should stop scanning remaining files when first candidate contains full UUID', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const files = [
        makeFileInfo({
          filePath: '/tmp/first.jsonl',
          providerName: 'codex',
          providerSessionId: 'codex-session-1',
        }),
        makeFileInfo({ filePath: '/tmp/second.jsonl', providerName: 'codex' }),
        makeFileInfo({ filePath: '/tmp/third.jsonl', providerName: 'codex' }),
      ];
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledTimes(1);
      expect(mockReadFileHead).toHaveBeenCalledWith('/tmp/first.jsonl', 65_536);
    });

    it('should refuse ambiguous short-id matches for non-Claude providers', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );

      const shortId = sessionStartedPayload.sessionId.slice(0, 8);
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockAdapter.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/home/user/.codex/sessions/2026/02/25/rollout-a.jsonl' }),
        makeFileInfo({ filePath: '/home/user/.codex/sessions/2026/02/25/rollout-b.jsonl' }),
      ]);
      mockReadFileHead.mockResolvedValue(`{"prompt":"Session ${shortId}"}`);

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await advanceAllDiscoveryRetries();
        await promise;
        expect(mockEvents.publish).not.toHaveBeenCalled();
        expect(mockValidator.validateShape).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ shortMatchCount: 2 }),
          expect.stringContaining('Short session prefix matched multiple transcript candidates'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should apply timestamp heuristic only on final retry for non-Claude providers', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );

      const codexFile = makeFileInfo({
        filePath: '/home/user/.codex/sessions/2026/02/25/rollout-a.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([codexFile]);
      mockReadFileHead.mockResolvedValue(`{"timestamp":"2026-02-25T10:00:30.000Z"}`);
      mockStore.getTranscriptMetadata
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null });
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(7);
      expect(mockReadFileHead).toHaveBeenCalledTimes(7);
      expect(mockValidator.validateShape).toHaveBeenCalledWith(codexFile.filePath, 'codex');
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          providerName: 'codex',
        }),
      );
    });

    // NOTE: this exercises a GENERIC file-backed fake (the default mockAdapter
    // has no `sourceKind`, so the listener treats it as a file source). It does
    // NOT represent production `agy`, which is DB-backed (`sourceKind: 'db'`)
    // and routes through handleDbBackedDiscovery — covered by the parameterized
    // DB-backed suite below. The `name: 'agy'` here only selects a non-claude /
    // non-codex provider so the 'all' file strategy runs.
    it('should not run timestamp heuristic on non-final retries (generic file-backed fake, not production agy)', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'agy',
          binPath: null,
        }),
      );
      // A provider WITHOUT extractCandidateMetadata: the metadata pipeline (and
      // its getSessionStartedAt read) must not run, so this fake proves the
      // generic path is untouched by the presence-based gate.
      mockAdapter.extractCandidateMetadata = undefined;
      mockAdapter.discoverSessionFile
        .mockResolvedValue([])
        .mockResolvedValueOnce([makeFileInfo({ providerName: 'agy' })])
        .mockResolvedValueOnce([makeFileInfo({ providerName: 'agy' })]);
      mockReadFileHead.mockResolvedValue('no id no timestamp');

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceDiscoveryRetryDelay(0);
      await advanceDiscoveryRetryDelay(1);

      expect(mockGetStartedAt).toHaveBeenCalledTimes(0);

      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockGetStartedAt).toHaveBeenCalledTimes(0);
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should refuse timestamp heuristic when multiple candidates are tied for closest', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      mockAdapter.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/tmp/a.jsonl', providerName: 'codex' }),
        makeFileInfo({ filePath: '/tmp/b.jsonl', providerName: 'codex' }),
      ]);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/a.jsonl'
          ? `{"timestamp":"2026-02-25T09:59:30.000Z"}`
          : `{"timestamp":"2026-02-25T10:00:30.000Z"}`,
      );
      mockStore.getTranscriptMetadata
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null });
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockEvents.publish).not.toHaveBeenCalled();
      expect(mockValidator.validateShape).not.toHaveBeenCalledWith('/tmp/a.jsonl', 'codex');
      expect(mockValidator.validateShape).not.toHaveBeenCalledWith('/tmp/b.jsonl', 'codex');
    });

    it.each([
      {
        name: 'should exclude candidates without content timestamps from timestamp heuristic',
        files: [makeFileInfo({ filePath: '/tmp/no-ts.jsonl', providerName: 'codex' })],
        head: `{"type":"assistant","text":"no timestamp field"}`,
      },
      {
        name: 'should not persist unrelated transcripts with different content',
        files: [
          makeFileInfo({
            filePath: '/tmp/unrelated-recent.jsonl',
            providerName: 'codex',
            lastModified: '2026-02-25T10:00:59.000Z',
          }),
        ],
        head: '{"timestamp":"2026-02-24T08:00:00.000Z","content":"different session"}',
      },
      {
        name: 'should treat empty read content as non-match and continue retries',
        files: [makeFileInfo({ filePath: '/tmp/empty.jsonl', providerName: 'codex' })],
        head: '',
      },
    ])('$name', async ({ files, head }) => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({ id: 'provider-1', name: 'codex', binPath: null }),
      );
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead.mockResolvedValue(head);
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: null,
        provider_session_id: null,
      });
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;
      expect(mockEvents.publish).not.toHaveBeenCalled();
      expect(mockValidator.validateShape).not.toHaveBeenCalled();
    });

    it('should skip unreadable files (readFileHead=null) and continue discovery safely', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const files = [
        makeFileInfo({ filePath: '/tmp/unreadable.jsonl', providerName: 'codex' }),
        makeFileInfo({
          filePath: '/tmp/readable.jsonl',
          providerName: 'codex',
          providerSessionId: 'codex-session-1',
        }),
      ];
      mockAdapter.discoverSessionFile.mockResolvedValue(files);
      mockReadFileHead
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(`session=${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockReadFileHead).toHaveBeenCalledTimes(2);
      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/readable.jsonl', 'codex');
      expect(mockEvents.publish).toHaveBeenCalled();
    });

    it('should use debug logs for non-final misses and warn on final miss', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation();
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      mockAdapter.discoverSessionFile.mockResolvedValue([]);

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await advanceAllDiscoveryRetries();
        await promise;

        const retryDebugCalls = debugSpy.mock.calls.filter(
          (call) => call[1] === 'Transcript file not found — will retry',
        );
        const finalWarnCalls = warnSpy.mock.calls.filter(
          (call) => call[1] === 'Transcript not found after all discovery retries',
        );

        expect(retryDebugCalls).toHaveLength(6);
        expect(finalWarnCalls).toHaveLength(1);
        expect(mockEvents.publish).not.toHaveBeenCalled();
      } finally {
        debugSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('should retry with exponential backoff and persist on third attempt', async () => {
      // File not found on first two attempts, found on third
      mockAdapter.discoverSessionFile
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([makeFileInfo()]);

      const promise = listener.handleSessionStarted(sessionStartedPayload);

      // First attempt: no file
      await jest.advanceTimersByTimeAsync(0);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);

      // Wait for first retry delay (500ms)
      await advanceDiscoveryRetryDelay(0);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(2);

      // Wait for second retry delay (1000ms)
      await advanceDiscoveryRetryDelay(1);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(3);

      await promise;

      // Should have found file on third attempt and persisted
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          sessionId: sessionStartedPayload.sessionId,
        }),
      );
    });

    it('should retry after a Codex path-only write and backfill id when it becomes available', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const firstFile = makeFileInfo({
        filePath: '/tmp/match.jsonl',
        providerName: 'codex',
      });
      const secondFile = makeFileInfo({
        filePath: '/tmp/match.jsonl',
        providerName: 'codex',
        providerSessionId: 'codex-session-1',
      });
      mockAdapter.discoverSessionFile
        .mockResolvedValueOnce([firstFile])
        .mockResolvedValueOnce([secondFile]);
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);
      mockStore.getTranscriptMetadata
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({
          transcript_path: '/normalized/path/session.jsonl',
          provider_session_id: null,
        });
      mockStore.bindDiscoveredTranscript
        .mockResolvedValueOnce({ kind: 'bound' })
        .mockResolvedValueOnce({ kind: 'needsBackfill' });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);
      await advanceDiscoveryRetryDelay(0);
      await promise;

      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(2);
      expect(mockEvents.publish).toHaveBeenCalledTimes(2);
      expect(mockEvents.publish).toHaveBeenNthCalledWith(1, 'session.transcript.discovered', {
        sessionId: sessionStartedPayload.sessionId,
        agentId: sessionStartedPayload.agentId,
        projectId: 'project-1',
        transcriptPath: '/normalized/path/session.jsonl',
        providerName: 'codex',
      });
      expect(mockEvents.publish).toHaveBeenNthCalledWith(
        2,
        'session.providerSessionId.discovered',
        {
          sessionId: sessionStartedPayload.sessionId,
          providerSessionId: 'codex-session-1',
          providerName: 'codex',
        },
      );
    });

    it('should warn on final retry when Codex provider id never flushes after path-only writes', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const file = makeFileInfo({
        filePath: '/tmp/match.jsonl',
        providerName: 'codex',
      });
      mockAdapter.discoverSessionFile.mockResolvedValue([file]);
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);
      mockStore.getTranscriptMetadata
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({
          transcript_path: '/normalized/path/session.jsonl',
          provider_session_id: null,
        })
        .mockReturnValueOnce({
          transcript_path: '/normalized/path/session.jsonl',
          provider_session_id: null,
        });
      mockStore.bindDiscoveredTranscript
        .mockResolvedValue({ kind: 'needsBackfill' })
        .mockResolvedValueOnce({ kind: 'bound' });
      mockStore.backfillTranscriptProviderSessionId.mockResolvedValue({ kind: 'noIdAvailable' });

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await advanceAllDiscoveryRetries();
        await promise;

        expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(7);
        expect(mockEvents.publish).toHaveBeenCalledTimes(1);
        expect(mockEvents.publish).toHaveBeenCalledWith('session.transcript.discovered', {
          sessionId: sessionStartedPayload.sessionId,
          agentId: sessionStartedPayload.agentId,
          projectId: 'project-1',
          transcriptPath: '/normalized/path/session.jsonl',
          providerName: 'codex',
        });
        expect(mockEvents.publish).not.toHaveBeenCalledWith(
          'session.providerSessionId.discovered',
          expect.anything(),
        );
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: sessionStartedPayload.sessionId,
            reason: 'providerSessionIdNotFlushed',
            attempt: 7,
            maxRetries: 6,
          }),
          'Provider session id not available after final discovery attempt',
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should persist on attempt 2 when attempt 1 has no files', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'codex',
          binPath: null,
        }),
      );
      mockAdapter.discoverSessionFile.mockResolvedValueOnce([]).mockResolvedValueOnce([
        makeFileInfo({
          filePath: '/tmp/match-2.jsonl',
          providerName: 'codex',
          providerSessionId: 'codex-session-1',
        }),
      ]);
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);
      await advanceDiscoveryRetryDelay(0);
      await promise;

      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(2);
      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/match-2.jsonl', 'codex');
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({
          providerName: 'codex',
          sessionId: sessionStartedPayload.sessionId,
        }),
      );
    });

    it('should not persist if file never found after all retries', async () => {
      mockAdapter.discoverSessionFile.mockResolvedValue([]);

      const promise = listener.handleSessionStarted(sessionStartedPayload);

      // Advance through all retries
      await jest.advanceTimersByTimeAsync(0);
      await advanceAllDiscoveryRetries();
      await promise;

      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(7);
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip if transcript already discovered via hooks (deduplication)', async () => {
      // Hooks already set complete transcript metadata.
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: '/already/set.jsonl',
        provider_session_id: 'claude-session-1',
      });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should stop retrying if hooks complete metadata between retries', async () => {
      mockAdapter.discoverSessionFile.mockResolvedValue([]);

      // First attempt: no transcript_path, no file found
      // Before second attempt: hooks have set complete metadata
      mockStore.getTranscriptMetadata
        .mockReturnValueOnce({ transcript_path: null, provider_session_id: null })
        .mockReturnValueOnce({
          transcript_path: '/hook/set.jsonl',
          provider_session_id: 'claude-session-1',
        });

      const promise = listener.handleSessionStarted(sessionStartedPayload);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);

      await advanceDiscoveryRetryDelay(0);
      await promise;

      // Should have stopped after detecting hook-set path
      expect(mockAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip if no adapter found for provider', async () => {
      mockAdapterFactory.getAdapter.mockReturnValue(undefined);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip if provider chain resolution fails', async () => {
      mockStorage.getAgent.mockRejectedValue(new Error('Agent not found'));

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockAdapter.discoverSessionFile).not.toHaveBeenCalled();
      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should skip persist if validation fails on discovered path', async () => {
      mockAdapter.discoverSessionFile.mockResolvedValue([makeFileInfo()]);
      mockValidator.validateShape.mockImplementation(() => {
        throw new ValidationError('path outside allowed root');
      });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should not overwrite an existing different transcript path', async () => {
      mockAdapter.discoverSessionFile.mockResolvedValue([makeFileInfo()]);
      mockStore.bindDiscoveredTranscript.mockResolvedValue({ kind: 'needsBackfill' });
      mockStore.backfillTranscriptProviderSessionId.mockResolvedValue({
        kind: 'pathMismatch',
        sessionId: sessionStartedPayload.sessionId,
        existing: '/hook/set.jsonl',
        incoming: '/normalized/path/session.jsonl',
      });

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockEvents.publish).not.toHaveBeenCalled();
    });

    it('should not propagate errors from auto-discovery', async () => {
      mockAdapter.discoverSessionFile.mockRejectedValue(new Error('fs error'));

      await expect(
        (async () => {
          const promise = listener.handleSessionStarted(sessionStartedPayload);
          await jest.advanceTimersByTimeAsync(0);
          await promise;
        })(),
      ).resolves.not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // DB-backed auto-discovery (OpenCode + agy): parameterized safety net.
  //
  // sourceKind='db' routes through handleDbBackedDiscovery BEFORE any file
  // strategy (transcriptDiscoveryStrategy is never consulted), so these cases
  // never touch content/short-id/timestamp logic. Each provider's candidates
  // mirror its real adapter shape (shared-container ses_ ids for opencode;
  // per-conversation conv ids for agy).
  // -------------------------------------------------------------------------

  describe('handleSessionStarted (DB-backed auto-discovery)', () => {
    describe.each([
      {
        providerName: 'opencode' as const,
        candA: opencodeCandidate({ providerSessionId: 'ses_01HWZTEST00000000000000A' }),
        candB: opencodeCandidate({ providerSessionId: 'ses_01HWZTEST00000000000000B' }),
      },
      {
        providerName: 'agy' as const,
        candA: agyCandidate({
          providerSessionId: 'conv-aaaa-0001',
          filePath: '/home/user/.gemini/antigravity-cli/conversations/conv-aaaa-0001.db',
        }),
        candB: agyCandidate({
          providerSessionId: 'conv-aaaa-0002',
          filePath: '/home/user/.gemini/antigravity-cli/conversations/conv-aaaa-0002.db',
        }),
      },
    ])('$providerName', ({ providerName, candA, candB }) => {
      let dbAdapter: ReturnType<typeof createMockDbBackedAdapter>;

      beforeEach(() => {
        dbAdapter = createMockDbBackedAdapter(providerName);
        mockAdapterFactory.getAdapter.mockReturnValue(dbAdapter as unknown as SessionReaderAdapter);
        mockStorage.getProvider.mockResolvedValue(
          createMockProvider({
            id: 'provider-1',
            name: providerName,
            binPath: null,
          }),
        );
        // Fresh session row (no transcript bound yet) + a launch timestamp.
        mockStore.getTranscriptMetadata.mockReturnValue({
          transcript_path: null,
          provider_session_id: null,
        });

        mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
      });

      it('persists when exactly one unassigned candidate is discovered', async () => {
        dbAdapter.discoverSessionFile.mockResolvedValue([candA]);

        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        // DB discovery context carries the launch timestamp + sessionId.
        expect(dbAdapter.discoverSessionFile).toHaveBeenCalledWith({
          projectRoot: '/home/user/my-project',
          sessionStartedAt: expect.any(Date),
          sessionId: sessionStartedPayload.sessionId,
        });
        expect(dbAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);

        expect(mockValidator.validateShape).toHaveBeenCalledWith(candA.filePath, providerName);
        expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith({
          transcriptPath: '/normalized/path/session.jsonl',
          providerSessionId: candA.providerSessionId,
          updatedAt: expect.any(String),
          sessionId: sessionStartedPayload.sessionId,
        });
        expect(mockEvents.publish).toHaveBeenCalledWith(
          'session.transcript.discovered',
          expect.objectContaining({
            sessionId: sessionStartedPayload.sessionId,
            providerName,
            providerSessionId: candA.providerSessionId,
          }),
        );
        // File-path logic is never reached for DB-backed sources.
        expect(mockReadFileHead).not.toHaveBeenCalled();
      });

      it('warns and retries while more than one candidate stays ambiguous', async () => {
        dbAdapter.discoverSessionFile.mockResolvedValue([candA, candB]);
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

        try {
          const promise = listener.handleSessionStarted(sessionStartedPayload);
          await jest.advanceTimersByTimeAsync(0);
          await advanceAllDiscoveryRetries();
          await promise;

          expect(dbAdapter.discoverSessionFile).toHaveBeenCalledTimes(7);

          expect(mockEvents.publish).not.toHaveBeenCalled();

          const ambiguousCalls = warnSpy.mock.calls.filter(
            (call) =>
              call[1] ===
              'Ambiguous DB-backed session match (multiple unassigned candidates) — retrying instead of guessing',
          );
          const finalCalls = warnSpy.mock.calls.filter(
            (call) =>
              call[1] ===
              'DB-backed discovery still ambiguous after final attempt — left unassigned',
          );
          expect(ambiguousCalls.length).toBeGreaterThanOrEqual(1);
          expect(finalCalls).toHaveLength(1);
        } finally {
          warnSpy.mockRestore();
        }
      });

      it('retries with no candidates and warns on the final attempt', async () => {
        dbAdapter.discoverSessionFile.mockResolvedValue([]);
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

        try {
          const promise = listener.handleSessionStarted(sessionStartedPayload);
          await jest.advanceTimersByTimeAsync(0);
          await advanceAllDiscoveryRetries();
          await promise;

          expect(dbAdapter.discoverSessionFile).toHaveBeenCalledTimes(7);

          expect(mockEvents.publish).not.toHaveBeenCalled();

          const finalCalls = warnSpy.mock.calls.filter(
            (call) =>
              call[1] === 'No DB-backed session candidate found after final discovery attempt',
          );
          expect(finalCalls).toHaveLength(1);
        } finally {
          warnSpy.mockRestore();
        }
      });

      it('excludes candidates already assigned to another session', async () => {
        // candA is already owned by a different session row.
        mockAllAssignedDbCandidates.mockReturnValue([
          { transcript_path: candA.filePath, provider_session_id: candA.providerSessionId },
        ]);
        dbAdapter.discoverSessionFile.mockResolvedValue([candA, candB]);

        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        // Only the unassigned candB is persisted.
        expect(mockStore.bindDiscoveredTranscript).toHaveBeenCalledWith({
          transcriptPath: '/normalized/path/session.jsonl',
          providerSessionId: candB.providerSessionId,
          updatedAt: expect.any(String),
          sessionId: sessionStartedPayload.sessionId,
        });
        expect(mockEvents.publish).toHaveBeenCalledWith(
          'session.transcript.discovered',
          expect.objectContaining({ providerSessionId: candB.providerSessionId }),
        );
        expect(dbAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);
      });

      it('skips persist when the (providerSessionId, path) uniqueness guard fires', async () => {
        dbAdapter.discoverSessionFile.mockResolvedValue([candA]);
        mockStore.bindDiscoveredTranscript.mockResolvedValue({
          kind: 'providerSessionIdTaken',
          conflictingSessionId: 'other-session-id',
        });
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

        try {
          const promise = listener.handleSessionStarted(sessionStartedPayload);
          await jest.advanceTimersByTimeAsync(0);
          await promise;

          // The path-writing UPDATE never runs; discovery stops on the skipped outcome.

          expect(mockEvents.publish).not.toHaveBeenCalled();

          const conflictCalls = warnSpy.mock.calls.filter(
            (call) => call[1] === 'Provider session id already bound to another session — skipping',
          );
          expect(conflictCalls).toHaveLength(1);
          expect(dbAdapter.discoverSessionFile).toHaveBeenCalledTimes(1);
        } finally {
          warnSpy.mockRestore();
        }
      });

      it('exits early via the discovery gate when transcript metadata is already complete', async () => {
        dbAdapter.discoverSessionFile.mockResolvedValue([candA]);
        mockStore.getTranscriptMetadata.mockReturnValue({
          transcript_path: '/already/bound.db',
          provider_session_id: 'ses_already_bound',
        });

        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        expect(dbAdapter.discoverSessionFile).not.toHaveBeenCalled();

        expect(mockEvents.publish).not.toHaveBeenCalled();
      });
    });
  });

  // -------------------------------------------------------------------------
  // Provider-agnostic seam proof.
  //
  // These two fakes are NOT known to the listener; the provider-adapter factory
  // returns a bare `{ providerName }` (no discovery strategy → the 'all' file
  // path). They prove the presence-based opt-in with ZERO listener edits:
  //   - a fake that IMPLEMENTS extractCandidateMetadata drives the full metadata
  //     pipeline (30s window, cwd filter, content disambiguation) using its own
  //     non-Codex content format.
  //   - a fake that implements NEITHER optional method keeps generic content /
  //     short-id / timestamp matching (via the listener's default extractor).
  // -------------------------------------------------------------------------

  describe('handleSessionStarted (provider-agnostic seam proof)', () => {
    /** Non-Codex metadata line: `#fakemeta sid=… ts=… cwd=…` on the first line. */
    function fakeMetaContent(fields: {
      sid?: string;
      ts?: string;
      cwd?: string;
      body?: string;
    }): string {
      return `#fakemeta sid=${fields.sid ?? ''} ts=${fields.ts ?? ''} cwd=${fields.cwd ?? ''}\n${fields.body ?? ''}`;
    }

    function createFakeMetadataAdapter(): jest.Mocked<
      Pick<SessionReaderAdapter, 'discoverSessionFile' | 'extractCandidateMetadata'>
    > & { providerName: string } {
      return {
        providerName: 'fakeprov',
        discoverSessionFile: jest.fn().mockResolvedValue([]),
        extractCandidateMetadata: jest.fn(
          (content: string): TranscriptCandidateMetadata | undefined => {
            const firstLine = content.split('\n', 1)[0] ?? '';
            const sid = firstLine.match(/sid=(\S+)/)?.[1];
            const ts = firstLine.match(/ts=(\S+)/)?.[1];
            const cwd = firstLine.match(/cwd=(\S+)/)?.[1];
            if (!sid && !ts && !cwd) {
              return undefined;
            }
            return { providerSessionId: sid, timestamp: ts, workspacePath: cwd };
          },
        ),
      };
    }

    /** A fake implementing NEITHER optional metadata method. */
    function createNoMethodAdapter(): jest.Mocked<
      Pick<SessionReaderAdapter, 'discoverSessionFile'>
    > & {
      providerName: string;
    } {
      return {
        providerName: 'nometh',
        discoverSessionFile: jest.fn().mockResolvedValue([]),
      };
    }

    beforeEach(() => {
      mockStore.getTranscriptMetadata.mockReturnValue({
        transcript_path: null,
        provider_session_id: null,
      });
      mockGetStartedAt.mockReturnValue({ started_at: '2026-02-25T10:00:00.000Z' });
    });

    it('drives the metadata pipeline for a fake adapter — cwd filter narrows to the project root', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'fakeprov',
          binPath: null,
        }),
      );

      const fake = createFakeMetadataAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(fake as unknown as SessionReaderAdapter);
      fake.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/tmp/fake-wrong.jsonl', providerName: 'fakeprov' }),
        makeFileInfo({ filePath: '/tmp/fake-right.jsonl', providerName: 'fakeprov' }),
      ]);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/fake-wrong.jsonl'
          ? fakeMetaContent({
              sid: 'fake-wrong',
              ts: '2026-02-25T10:00:01.000Z',
              cwd: '/home/user/other-project',
            })
          : fakeMetaContent({
              sid: 'fake-right',
              ts: '2026-02-25T10:00:02.000Z',
              cwd: '/home/user/my-project',
            }),
      );

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(fake.extractCandidateMetadata).toHaveBeenCalled();
      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/fake-right.jsonl', 'fakeprov');
      expect(mockValidator.validateShape).not.toHaveBeenCalledWith(
        '/tmp/fake-wrong.jsonl',
        'fakeprov',
      );
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({ providerName: 'fakeprov', providerSessionId: 'fake-right' }),
      );
    });

    it('disambiguates tied fake-metadata matches by session-id content (metadata+content)', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'fakeprov',
          binPath: null,
        }),
      );

      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const fake = createFakeMetadataAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(fake as unknown as SessionReaderAdapter);
      fake.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/tmp/fake-a.jsonl', providerName: 'fakeprov' }),
        makeFileInfo({ filePath: '/tmp/fake-b.jsonl', providerName: 'fakeprov' }),
      ]);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/fake-a.jsonl'
          ? fakeMetaContent({
              sid: 'fake-a',
              ts: '2026-02-25T10:00:01.000Z',
              cwd: '/home/user/my-project',
            })
          : fakeMetaContent({
              sid: 'fake-b',
              ts: '2026-02-25T10:00:02.000Z',
              cwd: '/home/user/my-project',
              body: `session=${sessionStartedPayload.sessionId}`,
            }),
      );

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/fake-b.jsonl', 'fakeprov');
        expect(logSpy).toHaveBeenCalledWith(
          expect.objectContaining({ filePath: '/tmp/fake-b.jsonl', matchType: 'metadata+content' }),
          'Auto-discovered transcript via Codex metadata match',
        );
      } finally {
        logSpy.mockRestore();
      }
    });

    it('keeps generic content matching for a fake WITHOUT the optional methods', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'nometh',
          binPath: null,
        }),
      );

      const fake = createNoMethodAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(fake as unknown as SessionReaderAdapter);
      fake.discoverSessionFile.mockResolvedValue([
        makeFileInfo({
          filePath: '/tmp/nometh.jsonl',
          providerName: 'nometh',
          providerSessionId: 'nometh-1',
        }),
      ]);
      mockReadFileHead.mockResolvedValue(`session=${sessionStartedPayload.sessionId}`);

      const promise = listener.handleSessionStarted(sessionStartedPayload);
      await jest.advanceTimersByTimeAsync(0);
      await promise;

      expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/nometh.jsonl', 'nometh');
      expect(mockEvents.publish).toHaveBeenCalledWith(
        'session.transcript.discovered',
        expect.objectContaining({ providerName: 'nometh' }),
      );
    });

    it('keeps the default timestamp extractor for a no-method fake — ranks all in-window matches (no cwd filter)', async () => {
      mockStorage.getProvider.mockResolvedValue(
        createMockProvider({
          id: 'provider-1',
          name: 'nometh',
          binPath: null,
        }),
      );

      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const fake = createNoMethodAdapter();
      mockAdapterFactory.getAdapter.mockReturnValue(fake as unknown as SessionReaderAdapter);
      fake.discoverSessionFile.mockResolvedValue([
        makeFileInfo({ filePath: '/tmp/far.jsonl', providerName: 'nometh' }),
        makeFileInfo({ filePath: '/tmp/close.jsonl', providerName: 'nometh' }),
      ]);
      mockReadFileHead.mockImplementation(async (filePath: string) =>
        filePath === '/tmp/far.jsonl'
          ? `{"timestamp":"2026-02-25T10:00:20.000Z"}`
          : `{"timestamp":"2026-02-25T10:00:05.000Z"}`,
      );

      try {
        const promise = listener.handleSessionStarted(sessionStartedPayload);
        await jest.advanceTimersByTimeAsync(0);
        await advanceAllDiscoveryRetries();
        await promise;

        expect(mockValidator.validateShape).toHaveBeenCalledWith('/tmp/close.jsonl', 'nometh');
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: '/tmp/close.jsonl',
            matchType: 'timestamp-fallback',
          }),
          'Auto-discovered transcript via timestamp heuristic fallback',
        );
        // No workspacePath metadata ⇒ the pipeline must NOT resolve the project
        // root for cwd narrowing.
        expect(
          mockRealpath.mock.calls.filter((call) => call[0] === '/home/user/my-project'),
        ).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
