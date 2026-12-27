// Integration: real Codex session-reader adapter, directory scan, file-head read, path validator,
// SessionRowStore and migrated in-memory SQLite. A header longer than the content-search head is
// the case where the head has no newline, so only a separate bounded read can classify the file.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { CodexAdapter } from '../../providers/adapters/codex.adapter';
import { CodexSessionReaderAdapter } from '../adapters/codex-session-reader.adapter';
import { TranscriptPathValidator } from './transcript-path-validator.service';
import { TranscriptPersistenceListener } from './transcript-persistence.listener';

// The adapter and the validator resolve the provider root from the user's home directory.
jest.mock('node:os', () => ({
  ...jest.requireActual<typeof import('node:os')>('node:os'),
  homedir: () => process.env.HOME,
}));

const SESSION = '33333333-3333-4333-8333-333333333333';
const AGENT = '22222222-2222-4222-8222-222222222222';
const CHILD_THREAD = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ROOT_THREAD = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const STARTED_AT = '2026-02-25T10:00:00.000Z';
const BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000];

describe('Codex discovery with a header longer than the content-search head', () => {
  let home: string;
  let project: string;
  let previousHome: string | undefined;
  let sqlite: Database.Database;
  let listener: TranscriptPersistenceListener;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    home = mkdtempSync(join(tmpdir(), 'codex-long-header-'));
    project = join(home, 'project');
    mkdirSync(project);
    previousHome = process.env.HOME;
    process.env.HOME = home;

    ({ sqlite } = createTestDatabase());
    sqlite.pragma('foreign_keys = OFF');
    sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, provider_name_at_launch, started_at, created_at, updated_at)
         VALUES (?, ?, 'running', 'codex', ?, ?, ?)`,
      )
      .run(SESSION, AGENT, STARTED_AT, STARTED_AT, STARTED_AT);

    const codexReader = new CodexSessionReaderAdapter({} as never);
    const storage = {
      getAgent: async () => ({ id: AGENT, projectId: 'p1', providerConfigId: 'c1' }),
      getProfileProviderConfig: async () => ({ providerId: 'prov' }),
      getProvider: async () => ({ id: 'prov', name: 'codex' }),
      getProject: async () => ({ id: 'p1', rootPath: project, isTemplate: false }),
    };
    listener = new TranscriptPersistenceListener(
      drizzle(sqlite),
      new TranscriptPathValidator(),
      { publish: jest.fn().mockResolvedValue('event') } as never,
      { getAdapter: (name: string) => (name === 'codex' ? codexReader : null) } as never,
      storage as never,
      { getAdapter: () => new CodexAdapter() } as never,
      new SessionRowStore(drizzle(sqlite)),
      { firedBeforeFence: () => false } as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    sqlite.close();
    process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function writeRollout(
    threadId: string,
    opts: {
      subagent: boolean;
      padding: number;
      timestamp?: string;
      extra?: string;
      /** Write only this many characters of the header line, with no line end. */
      cutAt?: number;
    },
  ): string {
    const dir = join(home, '.codex', 'sessions', '2026', '02', '25');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-02-25T10-00-00-${threadId}.jsonl`);
    const timestamp = opts.timestamp ?? STARTED_AT;
    const header = {
      timestamp,
      type: 'session_meta',
      payload: {
        id: threadId,
        timestamp,
        cwd: project,
        ...(opts.subagent ? { source: { subagent: { thread_spawn: { depth: 1 } } } } : {}),
        base_instructions: { text: `${opts.extra ?? ''}${'x'.repeat(opts.padding)}` },
      },
    };
    const line = JSON.stringify(header);
    writeFileSync(file, opts.cutAt === undefined ? `${line}\n` : line.slice(0, opts.cutAt));
    const at = new Date(timestamp);
    utimesSync(file, at, at);
    return file;
  }

  const boundPath = () =>
    (
      sqlite.prepare('SELECT transcript_path FROM sessions WHERE id = ?').get(SESSION) as {
        transcript_path: string | null;
      }
    ).transcript_path;

  const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** Runs discovery; `afterAttempts` pauses at the retry delay that follows that attempt. */
  async function runDiscovery(afterAttempts = 7): Promise<void> {
    let done = false;
    const run = listener
      .handleSessionStarted({
        sessionId: SESSION,
        projectId: 'p1',
        epicId: null,
        agentId: AGENT,
        tmuxSessionName: 't',
      })
      .finally(() => (done = true));
    for (let attempt = 1; attempt <= afterAttempts && !done; attempt += 1) {
      while (!done && jest.getTimerCount() === 0) await nextTick();
      if (attempt === afterAttempts) return;
      await jest.advanceTimersByTimeAsync(BACKOFF_MS[attempt - 1]);
    }
    await run;
  }

  it('never binds a native child on the final timestamp fallback', async () => {
    writeRollout(CHILD_THREAD, { subagent: true, padding: 70_000 });
    await runDiscovery();
    expect(boundPath()).toBeNull();
  });

  it('never binds a native child through the full-session-id content match', async () => {
    writeRollout(CHILD_THREAD, { subagent: true, padding: 70_000, extra: `${SESSION} ` });
    await runDiscovery(1);
    expect(boundPath()).toBeNull();
  });

  it('keeps a file ineligible when its header is longer than the bounded read', async () => {
    writeRollout(CHILD_THREAD, { subagent: true, padding: 1_200_000 });
    await runDiscovery();
    expect(boundPath()).toBeNull();
  });

  it.each([
    ['a whole header without its line end', Infinity],
    ['a header cut after the sub-agent owner and the session id', -50],
  ])('never binds a short child file with %s', async (_kind, cutAt) => {
    writeRollout(CHILD_THREAD, { subagent: true, padding: 100, extra: `${SESSION} `, cutAt });
    await runDiscovery();
    expect(boundPath()).toBeNull();
  });

  it('binds an ordinary long root by its metadata on the first attempt', async () => {
    const root = writeRollout(ROOT_THREAD, { subagent: false, padding: 70_000 });
    writeRollout(CHILD_THREAD, { subagent: true, padding: 70_000 });
    await runDiscovery(1);
    expect(boundPath()).toBe(root);
  });
});
