import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { LiveQuestion } from '@devchain/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createReviewInput } from '../../../test/factories/review';
import { createTrackCheckoutFixture, createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import {
  startTwoInstances,
  waitForValue,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import { PreflightService } from '../core/services/preflight.service';
import { CommittedEventStore } from '../events/services/committed-event.store';
import { RemoteBindingsService } from '../remotes/services/remote-bindings.service';
import type { PreparedEvent } from '../events/services/durable-event-registry.service';
import { EventsService } from '../events/services/events.service';
import { ProjectChangesWaitService } from '../projects/services/project-changes-wait.service';
import { HooksConfigService } from '../hooks/services/hooks-config.service';
import { PendingAskUserQuestionService } from '../hooks/services/pending-ask-user-question.service';
import type { SendMessageParams } from '../mcp/dtos/mcp.dto';
import { McpService } from '../mcp/services/mcp.service';
import type { ProjectChangeInput, ProjectFactEntry } from '../project-changes/project-change-entry';
import type {
  ProjectChangeActivityGroup,
  ProjectChangeBulkGroup,
  ProjectChangeGroup,
  ProjectChangeStep,
} from '../project-changes/project-change-groups';
import {
  EMPTY_JOURNAL_IDLE_MS,
  estimateEntryBytes,
  MAX_JOURNAL_BYTES,
  MAX_PROJECT_ENTRIES,
  ProjectChangeJournal,
  QUIET_AFTER_MS,
} from '../project-changes/project-change-journal';
import {
  MAX_RANGE_IDS,
  MAX_RESPONSE_BYTES,
  type ProjectChangesPage,
  type ProjectChangesReset,
  type ProjectChangesResult,
} from '../project-changes/project-changes-read.service';
import { ClaudeAdapter } from '../providers/adapters/claude.adapter';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { ProviderMcpEnsureService } from '../providers/services/provider-mcp-ensure.service';
import { RuntimeDirectoryService } from '../runtime-directory/runtime-directory.service';
import { TranscriptPersistenceListener } from '../session-reader/services/transcript-persistence.listener';
import { AgentReportStore } from '../sessions/services/agent-report.store';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { SessionsService } from '../sessions/services/sessions.service';
import { SettingsService } from '../settings/services/settings.service';
import { TransactionRunner } from '../storage/db/transaction-runner';
import { PtyService } from '../terminal/services/pty.service';
import { TerminalActivityService } from '../terminal/services/terminal-activity.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { VaultRequestStore } from '../vault-requests/vault-request.store';
import { WatcherRunnerService } from '../watchers/services/watcher-runner.service';
import { WatchersService } from '../watchers/services/watchers.service';
import { WorktreesService } from '../worktrees/worktrees.service';
import { OperatorMcpService, type ScopedOperatorCaller } from './operator-mcp.service';
import type { OperatorWorkspaceAuthority } from './operator-workspace-policy';

type Tool = 'read' | 'write' | 'destroy';
type EpicChanges = PreparedEvent<'epic.updated'>['payload']['changes'];
type Question = LiveQuestion;

/** Marks text that no journal entry and no changes response can hold. */
const PRIVATE = 'PRIVATE-MARKER';
/** The name of a secret takes no hyphen. */
const PRIVATE_SECRET = 'PRIVATE_MARKER_TOKEN';
/** The first 80 bytes of a title are public. */
const titled = (name: string) => `${name.padEnd(80, '.')}${PRIVATE}`;
const times = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));
const sha = (digit: string) => digit.repeat(40);
const compactBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function callTool(origin: string, tool: Tool, args: object): Promise<string> {
  const response = await fetch(new URL('/operator/mcp', origin), {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: `devchain_operations_${tool}`, arguments: args },
    }),
  });
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: [{ text: string }] };
  };
  const { text } = result.content[0];
  if (result.isError) throw new Error(`${JSON.stringify(args)} failed: ${text}`);
  return text;
}

/** The operator tools of one app, with the checks that hold for every changes response. */
function operator(origin: string) {
  const run = async <T>(tool: Tool, args: object) =>
    JSON.parse(await callTool(origin, tool, args)) as T;

  async function changesText(projectId: string, query: Record<string, string> = {}) {
    const text = await callTool(origin, 'read', {
      operation: 'projects.get-changes',
      params: { id: projectId },
      query,
    });
    expect(text).not.toContain(PRIVATE);
    expect(text).not.toContain(PRIVATE_SECRET);
    const result = JSON.parse(text) as ProjectChangesResult;
    expect(compactBytes(result)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    return { text, result };
  }
  const changes = async (projectId: string, query?: Record<string, string>) =>
    (await changesText(projectId, query)).result;
  const bootstrap = async (projectId: string, track?: string) => {
    const result = await changes(projectId, track ? { track } : {});
    expect(result).toMatchObject({ outcome: 'reset', reason: 'bootstrap' });
    return result as ProjectChangesReset;
  };

  /** Reads page after page to the head. Every page must advance, and a reset fails. */
  async function drain(projectId: string, after: string, track?: string, limit?: number) {
    const pages: Array<{ text: string; page: ProjectChangesPage }> = [];
    const seen = new Set([after]);
    let cursor = after;
    for (let hasMore = true; hasMore; ) {
      const query = {
        after: cursor,
        ...(track && { track }),
        ...(limit && { limit: String(limit) }),
      };
      const { text, result } = await changesText(projectId, query);
      if (result.outcome === 'unchanged') break;
      if (result.outcome !== 'changes') throw new Error(`Unexpected result: ${text}`);
      expect(seen.has(result.cursor)).toBe(false);
      if (limit) expect(result.groups.length).toBeLessThanOrEqual(limit);
      seen.add(result.cursor);
      ({ cursor, hasMore } = result);
      pages.push({ text, page: result });
    }
    return { pages, cursor, groups: pages.flatMap(({ page }) => page.groups) };
  }

  async function rangeIds(projectId: string, handle: string): Promise<string[]> {
    const ids: string[] = [];
    for (let range: string | undefined = handle; range; ) {
      const result = await changes(projectId, { range });
      if (result.outcome !== 'range' || 'unavailable' in result) throw new Error('unavailable');
      expect(result.ids.length).toBeLessThanOrEqual(MAX_RANGE_IDS);
      ids.push(...result.ids);
      range = result.next;
    }
    return ids;
  }
  return { run, changes, changesText, bootstrap, drain, rangeIds };
}

const isBulk = (group: ProjectChangeGroup): group is ProjectChangeBulkGroup =>
  group.kind === 'epic_bulk';
const stepsOf = (groups: ProjectChangeGroup[]): ProjectChangeStep[] =>
  groups
    .flatMap((group) => ('steps' in group ? group.steps : []))
    .sort((left, right) => left.seq - right.seq);

/** Only the provider, the terminal and Git are replaced. */
async function startApp() {
  const folders = createTrackCheckoutFixture();
  /** The checkout folder of each track. A launch checks its Git registration. */
  const checkouts = new Map<string, string>();
  const worktrees = {
    planTrackCheckout: async () => ({ baseBranch: 'main', baseSha: sha('a') }),
    createTrackCheckout: async (projectId: string, trackId: string) => {
      const track = await api.storage.getTrack(trackId);
      const path = checkouts.get(trackId) ?? (await folders.create());
      checkouts.set(trackId, path);
      return (
        (await api.storage.getWorktreeByName(projectId, track.slug)) ??
        api.storage.createWorktree({
          projectId,
          trackId,
          name: track.slug,
          path,
          branch: track.branch,
          baseBranch: track.baseBranch,
          baseSha: track.baseSha,
          createdByType: 'user',
        })
      );
    },
    inspectTrackCheckout: async (_projectId: string, trackId: string) => {
      const track = await api.storage.getTrack(trackId);
      const present = checkouts.has(trackId);
      return {
        status: present ? 'clean' : 'missing',
        path: checkouts.get(trackId) ?? join(api.rootDir, track.slug),
        expectedBranch: track.branch,
        registered: present,
        setupIncomplete: false,
        directoryPresent: present,
        currentBranch: present ? track.branch : null,
        headSha: present ? sha('b') : null,
        ahead: 1,
        behind: 0,
        dirtyFiles: [],
        mergeInProgress: false,
        differingEnvFiles: [],
        unsavedWork: [],
      };
    },
    mergeTrackCheckout: async () => ({
      baseBranch: 'main',
      oldSha: sha('a'),
      newSha: sha('b'),
    }),
    removeTrackCheckout: async (_projectId: string, trackId: string) => {
      checkouts.delete(trackId);
    },
  };
  const api: ApiTestApp = await createApiTestApp((builder) =>
    builder
      .overrideProvider(WorktreesService)
      .useValue(worktrees)
      // Fixture terminals create no transcript files. Discovery would retry past teardown.
      .overrideProvider(TranscriptPersistenceListener)
      .useValue({}),
  );
  await api.app.listen(0, '127.0.0.1');
  const close = async () => {
    await api.close();
    await folders.cleanup();
  };
  return { api, close, operator: operator(await api.app.getUrl()) };
}

function seedProject(api: ApiTestApp): SeededRemoteProject {
  const seed = seedRemoteProject(api.sqlite);
  // The fixture reuses one workspace name, which must be unique in an instance.
  api.sqlite.prepare('UPDATE project_workspaces SET name = id WHERE id = ?').run(seed.workspaceId);
  api.sqlite
    .prepare('UPDATE projects SET root_path = ? WHERE id = ?')
    .run(join(api.rootDir, seed.projectId), seed.projectId);
  return seed;
}

const journalOf = (app: NestFastifyApplication) => app.get(ProjectChangeJournal);

/** Every retained entry of a project. */
function journalEntries(journal: ProjectChangeJournal, projectId: string) {
  const { generation, floor, head } = journal.readAfter(projectId, null, 0);
  const entries = [];
  for (let seq = floor; seq < head; seq = entries[entries.length - 1].seq) {
    entries.push(...journal.readAfter(projectId, generation, seq).entries);
  }
  // No tick runs here, so there is no quiet notice.
  return entries as ProjectFactEntry[];
}

interface Asker {
  projectId: string;
  agentId: string;
  sessionId: string;
}

/** The hook call of a provider that shows its own question, or that got the answer to it. */
async function promptHook(
  app: NestFastifyApplication,
  asker: Asker,
  hookEventName: 'PreToolUse' | 'PostToolUse',
) {
  const question = {
    question: `${PRIVATE} question`,
    header: PRIVATE,
    multiSelect: false,
    options: [{ label: `${PRIVATE} option`, description: PRIVATE }],
  };
  const response = await app.inject({
    method: 'POST',
    url: '/api/hooks/events',
    payload: {
      ...asker,
      hookEventName,
      toolName: 'AskUserQuestion',
      toolUseId: `${PRIVATE}-tool-use`,
      claudeSessionId: 'claude-session',
      tmuxSessionName: asker.sessionId,
      toolInput: { questions: [question] },
    },
  });
  expect(response.json()).toMatchObject({ ok: true, handled: true });
}

const requestSecret = (app: NestFastifyApplication, asker: Asker) =>
  app.get(VaultRequestStore).add({
    ...asker,
    agentName: 'Agent',
    familySlug: null,
    type: 'create',
    name: PRIVATE_SECRET,
    description: `${PRIVATE} description`,
    kind: 'secret',
    entryId: null,
  });

// Opt-in: DEVCHAIN_CHANGES_REPORT=<file> and DEVCHAIN_O200K=<module with encode()>. The
// repository has no o200k_base tokenizer, so the caller names one.
const { DEVCHAIN_CHANGES_REPORT: reportFile, DEVCHAIN_O200K: tokenizer } = process.env;
const report = (line: string) => {
  if (reportFile) appendFileSync(reportFile, `${line}\n`);
};
/** Reports the size of the responses of one read as the caller gets them, and as compact JSON. */
function reportSize(name: string, texts: string[]) {
  if (!reportFile || !tokenizer) return;
  const { encode } = jest.requireActual<{ encode(text: string): number[] }>(tokenizer);
  const size = (text: string) => `${Buffer.byteLength(text)} | ${encode(text).length}`;
  const compact = texts.map((text) => JSON.stringify(JSON.parse(text))).join('');
  report(`| ${name} | ${texts.length} | ${size(texts.join(''))} | ${size(compact)} |`);
}

/** The whole text of a read whose result can arrive in parts. */
async function wholeText(
  origin: string,
  args: { operation: string; params?: object; query?: object },
) {
  const parts: string[] = [];
  let next: object | null = args;
  while (next) {
    const text = await callTool(origin, 'read', next);
    const [body, trailer] = text.split('\n===== result part =====\n');
    parts.push(body);
    const part = trailer
      ? (JSON.parse(trailer) as { resultId: string; nextOffset: number | null })
      : null;
    next =
      part && part.nextOffset !== null
        ? {
            operation: args.operation,
            resultId: part.resultId,
            resultOffset: part.nextOffset,
          }
        : null;
  }
  return parts.join('');
}

describe('project changes from the feeders to the operator', () => {
  let api: ApiTestApp;
  let op: ReturnType<typeof operator>;
  let journal: ProjectChangeJournal;
  let close: () => Promise<void>;
  let seed: SeededRemoteProject;

  beforeAll(async () => {
    ({ api, close, operator: op } = await startApp());
    journal = journalOf(api.app);
    report('| Read | Responses | Formatted bytes | tokens | Compact bytes | tokens |');
    report('| --- | --- | --- | --- | --- | --- |');
  });
  afterAll(() => close());
  beforeEach(() => {
    seed = seedProject(api);
    const terminal = api.app.get(TerminalIOService);
    jest.spyOn(terminal, 'checkSession').mockResolvedValue('alive');
    jest
      .spyOn(terminal, 'deliver')
      .mockResolvedValue({ confirmed: true, nonce: 'fixture', retryCount: 0 });
  });
  afterEach(async () => {
    await api.app.get(SessionsMessagePoolService).flushAll();
    const recorded = JSON.stringify(journalEntries(journal, seed.projectId));
    expect(recorded).not.toContain(PRIVATE);
    expect(recorded).not.toContain(PRIVATE_SECRET);
    // The tests share one app. Above 16 projects with changes, each one gets a smaller share.
    journal.forget(seed.projectId);
    const terminals = api.app.get(TerminalSessionRegistry);
    for (const id of terminals.list()) terminals.dispose(id);
    api.sqlite.exec("UPDATE sessions SET status = 'stopped' WHERE status = 'running'");
    jest.restoreAllMocks();
  });

  const createEpic = (input: Record<string, unknown>, projectId = seed.projectId) =>
    op.run<{ id: string; version: number }>('write', {
      operation: 'epics.create',
      body: { projectId, statusId: seed.statusIds[0], ...input },
    });
  const updateEpic = async (id: string, body: Record<string, unknown>) =>
    op.run<{ id: string }>('write', {
      operation: 'epics.update',
      target: { projectId: seed.projectId },
      params: { id },
      body: { ...body, version: (await api.storage.getEpic(id)).version },
    });

  /** A running session with a terminal, as a launch leaves it. */
  async function runningSession(agentId: string): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(id, agentId, id, now, now, now);
    api.app.get(TerminalSessionRegistry).create(id, id);
    return id;
  }

  /** A tool call of an agent that must succeed. */
  async function callAgentTool<T>(name: string, params: Record<string, unknown>): Promise<T> {
    const result = await api.app.get(McpService).handleToolCall(name, params);
    expect(result).toMatchObject({ success: true });
    return (result as { data: T }).data;
  }

  const ask = async (sessionId: string, requestKey = 'one') =>
    (
      (await api.app.get(McpService).handleToolCall('devchain_ask_user', {
        sessionId,
        requestKey,
        text: `${PRIVATE} question`,
        choices: [{ id: 'yes', label: `${PRIVATE} choice` }],
      })) as { data: Question }
    ).data;

  describe('coverage walk', () => {
    let clock: jest.SpyInstance;
    let terminal: jest.Mocked<TerminalIOService>;
    let preflight: jest.SpiedFunction<PreflightService['runChecks']>;

    beforeEach(async () => {
      const get = api.app.get.bind(api.app);
      api.sqlite.exec("UPDATE providers SET bin_path = '/bin/true' WHERE name = 'claude'");
      jest.mocked(get(ProviderAdapterFactory).getAdapter).mockReturnValue(new ClaudeAdapter());
      jest
        .spyOn(get(RuntimeDirectoryService), 'resolve')
        .mockResolvedValue({ path: api.rootDir, protection: 'disk', lingerHint: false });
      const { providerId } = await api.storage.getProfileProviderConfig(seed.configId);
      preflight = jest.spyOn(get(PreflightService), 'runChecks').mockResolvedValue({
        overall: 'pass',
        timestamp: new Date().toISOString(),
        checks: [],
        supportedMcpProviders: ['claude'],
        providers: [
          {
            id: providerId,
            name: 'claude',
            status: 'pass',
            message: 'ok',
            binPath: '/bin/true',
            binaryStatus: 'pass',
            binaryMessage: 'ok',
            mcpStatus: 'pass',
          },
        ],
      });
      jest
        .spyOn(get(ProviderMcpEnsureService), 'ensureProjectProvisioning')
        .mockResolvedValue({ success: true, warnings: [] });
      jest.spyOn(get(HooksConfigService), 'ensureHooksConfig').mockResolvedValue();
      jest.spyOn(get(PtyService), 'startStreaming').mockResolvedValue();
      terminal = jest.mocked(get(TerminalIOService));
      terminal.startHealthCheck = jest.fn();
      terminal.checkSession.mockResolvedValue('alive');
      terminal.deliver.mockResolvedValue({ confirmed: true, nonce: 'fixture', retryCount: 0 });
      // A launch waits for a minimum time after the first output.
      const now = Date.now;
      let elapsed = 0;
      clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
      terminal.waitForOutput.mockImplementation(async () => {
        elapsed += 7000;
        return true;
      });
    });
    afterEach(() => clock.mockRestore());

    it('gives every fact once and in order', async () => {
      const { projectId, statusIds, leadAgentId, memberAgentId } = seed;
      const [todo, progress, done] = statusIds;
      const review = (
        await api.storage.createStatus({ projectId, label: 'Review', color: '#000', position: 3 })
      ).id;
      const names = new Map<string | null, string>([
        [null, '-'],
        [todo, 'New'],
        [progress, 'In Progress'],
        [done, 'Done'],
        [review, 'Review'],
        [leadAgentId, 'lead'],
        [memberAgentId, 'member'],
      ]);
      const nameOf = (id: string | null) => names.get(id) ?? id ?? '-';
      const { cursor: start } = await op.bootstrap(projectId);
      let cursor = start;
      const walked: string[] = [];

      /** One line for each step and each counter, for example `epic task updated status:New>Done`. */
      const linesOf = (groups: ProjectChangeGroup[]) => {
        const lines: Array<{ seq: number; line: string }> = [];
        for (const group of groups) {
          if (!('steps' in group)) throw new Error(`Unexpected ${group.kind} group`);
          for (const { seq, code, reason, agentId, ...step } of group.steps) {
            const pairs = (['kind', 'status', 'assignee', 'parent', 'track'] as const).flatMap(
              (field) => {
                const pair = step[field];
                return pair ? [`${field}:${nameOf(pair.from)}>${nameOf(pair.to)}`] : [];
              },
            );
            const counts = (['epics', 'agents', 'reviews', 'revision'] as const).flatMap((field) =>
              step[field] === undefined ? [] : [`${field}:${step[field]}`],
            );
            lines.push({
              seq,
              line: [
                group.kind,
                nameOf(group.ref),
                code,
                ...(reason ? [reason] : []),
                ...pairs,
                ...counts,
                ...(group.kind !== 'epic' && agentId ? [`by:${nameOf(agentId)}`] : []),
                ...(group.track === 'main' ? [] : [`in:${nameOf(group.track)}`]),
              ].join(' '),
            });
          }
          for (const counter of ['edits', 'comments'] as const) {
            if (group[counter]) {
              const line = `epic ${nameOf(group.ref)} ${counter}:${group[counter]}`;
              lines.push({ seq: Number.MAX_SAFE_INTEGER, line });
            }
          }
        }
        return lines.sort((left, right) => left.seq - right.seq).map(({ line }) => line);
      };

      /** Runs one step of the walk and reads until its facts arrived. Launches are asynchronous. */
      async function stage<T>(act: () => Promise<T>, wanted: string[]): Promise<T> {
        const result = await act();
        const lines: string[] = [];
        for (let attempt = 0; attempt < 200 && lines.length < wanted.length; attempt++) {
          const next = await op.drain(projectId, cursor);
          cursor = next.cursor;
          lines.push(...linesOf(next.groups));
          if (lines.length < wanted.length) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        expect(lines).toEqual(wanted);
        walked.push(...lines);
        return result;
      }
      /** Names the newest session of an agent, so that later lines can show it. */
      const nameSession = (agentId: string, name: string) => {
        const { id } = api.sqlite
          .prepare('SELECT id FROM sessions WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(agentId) as { id: string };
        names.set(id, name);
        return id;
      };
      const waitForSession = async (agentId: string, name: string) => {
        for (let attempt = 0; attempt < 200; attempt++) {
          const row = api.sqlite
            .prepare("SELECT 1 FROM sessions WHERE agent_id = ? AND status = 'running'")
            .get(agentId);
          if (row) return nameSession(agentId, name);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`No session of ${name}`);
      };
      const create = async (name: string, input: Record<string, unknown> = {}) => {
        const { id } = await createEpic({ title: titled(name), ...input });
        names.set(id, name);
        return id;
      };
      const destroy = (operation: string, id: string, query?: object) =>
        op.run('destroy', {
          operation,
          target: { projectId },
          params: { id },
          ...(query && { query }),
        });
      const session = (operation: string, id: string) =>
        op.run('write', { operation, target: { projectId }, params: { id }, body: { projectId } });

      // Board work. An assignment also starts the agent.
      const phase = await stage(
        () => create('phase', { kind: 'phase', description: `${PRIVATE} description` }),
        ['epic phase created kind:->phase status:->New'],
      );
      const task = await stage(
        () => create('task', { parentId: phase }),
        ['epic task created status:->New parent:->phase'],
      );
      const second = await stage(
        () => create('second', { parentId: phase }),
        ['epic second created status:->New parent:->phase'],
      );
      await stage(async () => {
        await updateEpic(task, { agentId: memberAgentId });
        await waitForSession(memberAgentId, 'member-run');
      }, [
        'epic task updated assignee:->member',
        'session member-run starting by:member',
        'session member-run started by:member',
      ]);
      await stage(
        () => updateEpic(task, { statusId: progress }),
        ['epic task updated status:New>In Progress'],
      );
      const handToReview = () => updateEpic(task, { statusId: review, agentId: leadAgentId });
      const handoff = 'epic task updated status:In Progress>Review assignee:member>lead';
      await stage(async () => {
        await handToReview();
        await waitForSession(leadAgentId, 'lead-run');
      }, [handoff, 'session lead-run starting by:lead', 'session lead-run started by:lead']);
      await stage(
        () => updateEpic(task, { statusId: progress, agentId: memberAgentId }),
        ['epic task updated status:Review>In Progress assignee:lead>member'],
      );
      await stage(handToReview, [handoff]);
      await stage(
        () => updateEpic(task, { statusId: done }),
        ['epic task updated status:Review>Done'],
      );
      await stage(
        () => updateEpic(second, { agentId: memberAgentId }),
        ['epic second updated assignee:->member'],
      );
      await api.app.get(SettingsService).setAutoCleanStatusIds(projectId, [done]);
      const cleared = [
        { id: task, line: 'epic task updated assignee:lead>-' },
        { id: second, line: 'epic second updated assignee:member>-' },
      ].sort((left, right) => (left.id < right.id ? -1 : 1));
      await stage(
        () => updateEpic(phase, { statusId: done }),
        ['epic phase updated status:New>Done', ...cleared.map(({ line }) => line)],
      );
      await stage(
        () =>
          op.run('write', {
            operation: 'comments.create',
            target: { projectId },
            params: { id: task },
            body: { authorName: 'User', content: `${PRIVATE} comment` },
          }),
        ['epic task comments:1'],
      );
      await stage(
        () => updateEpic(task, { description: `${PRIVATE} text` }),
        ['epic task edits:1'],
      );
      await stage(() => destroy('epics.delete', second), ['epic second deleted']);

      // A track with an epic and a working agent.
      const track = await stage(async () => {
        const { id } = await op.run<{ id: string }>('write', {
          operation: 'tracks.create',
          body: { projectId, name: 'Side Work' },
        });
        names.set(id, 'track');
        const copies = await api.storage.listAgents(projectId, { trackId: id });
        for (const { id: agentId, name } of copies.items) {
          names.set(agentId, name === 'Member' ? 'copy' : 'copy-lead');
        }
        const team = api.sqlite.prepare('SELECT id FROM teams WHERE track_id = ?').get(id);
        names.set((team as { id: string }).id, 'copy-team');
        return id;
      }, [
        'track track created in:track',
        'agent copy-lead created in:track',
        'agent copy created in:track',
        'team copy-team created in:track',
        'owner track changed in:track',
      ]);
      const copy = [...names].find(([, name]) => name === 'copy')![0]!;
      await stage(async () => {
        await create('side', { trackId: track, agentId: copy });
        await waitForSession(copy, 'copy-run');
      }, [
        'epic side created status:->New assignee:->copy in:track',
        'session copy-run starting by:copy in:track',
        'session copy-run started by:copy in:track',
      ]);
      const onTrack = (operation: string, body: object = {}) =>
        op.run('write', { operation, params: { id: track }, body: { projectId, ...body } });
      await stage(() => onTrack('tracks.restore'), ['track track updated restored in:track']);
      await stage(
        () => onTrack('tracks.apply-merge', { expectedHead: sha('b') }),
        ['track track updated merged in:track'],
      );
      await stage(
        () => destroy('tracks.delete', track, { projectId }),
        [
          'track track updated status status:active>removing in:track',
          'session copy-run ended stopped by:copy in:track',
          'message copy failed in:track',
          'track track board_and_roster_invalidated epics:1 agents:2 reviews:0',
          'track track removed in:track',
        ],
      );

      // One session through its whole life.
      const first = nameSession(memberAgentId, 'member-run');
      await stage(
        () => destroy('sessions.terminate', first),
        ['session member-run ended stopped by:member'],
      );
      const launch = () =>
        op.run<{ id: string }>('write', {
          operation: 'sessions.launch',
          body: { projectId, agentId: memberAgentId },
        });
      const run = await stage(async () => {
        const { id } = await launch();
        names.set(id, 'run');
        return id;
      }, ['session run starting by:member', 'session run started by:member']);
      await stage(
        () =>
          api.app
            .get(EventsService)
            .publish('session.crashed', { sessionId: run, sessionName: run }),
        ['session run ended crashed by:member'],
      );
      api.sqlite
        .prepare("UPDATE sessions SET provider_session_id = 'native' WHERE id = ?")
        .run(run);
      await stage(async () => {
        terminal.typeCommand.mockRejectedValueOnce(new Error('no pane'));
        await expect(session('sessions.restore', run)).rejects.toThrow('sessions.restore');
      }, ['session run starting by:member', 'session run ended restore_rolled_back by:member']);
      await stage(
        () => session('sessions.restore', run),
        ['session run starting by:member', 'session run restored by:member'],
      );
      await stage(
        () => destroy('sessions.terminate', run),
        ['session run ended stopped by:member'],
      );
      await stage(async () => {
        terminal.typeCommand.mockRejectedValueOnce(new Error('no pane'));
        await expect(launch()).rejects.toThrow('sessions.launch');
        nameSession(memberAgentId, 'failed-run');
      }, [
        'session failed-run starting by:member',
        'session failed-run ended launch_failed by:member',
      ]);
      await stage(async () => {
        preflight.mockRejectedValueOnce(new Error('no provider'));
        await expect(launch()).rejects.toThrow('sessions.launch');
      }, ['session member ended launch_failed by:member']);

      // The owner replies and asks.
      const leadRun = nameSession(leadAgentId, 'lead-run');
      const reports = api.app.get(AgentReportStore);
      await stage(async () => {
        const reportId = reports.capture(reports.owner(leadRun)!, {
          turnId: 'turn-1',
          completedAt: new Date().toISOString(),
          text: `${PRIVATE} report`,
        })!;
        names.set(reportId, 'reply');
      }, ['report reply captured by:lead']);
      const asked = await stage(async () => {
        const question = await ask(leadRun);
        names.set(question.requestId, 'question');
        return question;
      }, ['question question opened revision:1 by:lead']);
      const decide = ({ requestId, sessionId, runId, revision }: Question, input: object) => ({
        requestId,
        body: { sessionId, runId, revision, actionKey: randomUUID(), ...input },
      });
      const asUser = async (question: Question, input: object) => {
        const { requestId, body } = decide(question, input);
        const response = await api.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/questions/${requestId}/action`,
          payload: body,
        });
        expect(response.statusCode).toBe(200);
        return response.json<Question>();
      };
      const delegated = await stage(
        () => asUser(asked, { action: 'delegate' }),
        ['question question delegated revision:2 by:lead'],
      );
      await stage(async () => {
        const { requestId, body } = decide(delegated, {
          action: 'answer',
          text: `${PRIVATE} answer`,
        });
        await op.run('write', {
          operation: 'questions.apply-action',
          params: { projectId, requestId },
          body,
        });
      }, [
        'question question answered revision:3 by:lead',
        'question question delivery sent revision:3 by:lead',
      ]);
      const open = await stage(async () => {
        const question = await ask(leadRun, 'two');
        names.set(question.requestId, 'open');
        return question;
      }, ['question open opened revision:1 by:lead']);
      const granted = await stage(
        () => asUser(open, { action: 'delegate' }),
        ['question open delegated revision:2 by:lead'],
      );
      await stage(
        () => asUser(granted, { action: 'revoke' }),
        ['question open revoked revision:3 by:lead'],
      );
      await stage(
        () => destroy('sessions.terminate', leadRun),
        ['question open gone revision:3 by:lead', 'session lead-run ended stopped by:lead'],
      );

      // Changes that no event reports.
      const temp = await stage(async () => {
        const { id } = await api.storage.createAgent({
          projectId,
          profileId: seed.profileId,
          providerConfigId: seed.configId,
          name: 'Temp',
        });
        names.set(id, 'temp');
        return id;
      }, ['agent temp created']);
      const spare = await stage(() => create('spare'), ['epic spare created status:->New']);
      await stage(async () => {
        preflight.mockRejectedValue(new Error('no provider'));
        await updateEpic(spare, { agentId: temp });
      }, [
        'epic spare updated assignee:->temp',
        'session temp ended launch_failed by:temp',
        'message temp failed',
      ]);
      await stage(
        () => destroy('agents.delete', temp),
        ['epic spare updated assignee:temp>-', 'agent temp deleted'],
      );
      await stage(
        () => updateEpic(task, { statusId: progress }),
        ['epic task updated status:Done>In Progress'],
      );
      // A template import replaces a status this way. No operation does.
      await stage(
        () => api.storage.updateEpicsStatus(done, review),
        ['epic phase updated status:Done>Review'],
      );

      // Nothing came late or twice: one pass over the whole walk gives the same facts.
      expect(await op.changes(projectId, { after: cursor })).toEqual({ outcome: 'unchanged' });
      const whole = await op.drain(projectId, start);
      expect(linesOf(whole.groups).sort()).toEqual([...walked].sort());
      expect(journalEntries(journal, projectId)).toHaveLength(walked.length);
    }, 60_000);
  });

  it('loses no change that happens while the baseline is read, nor with a lost response', async () => {
    const { projectId, statusIds, memberAgentId } = seed;
    const epics = await Promise.all(
      times(6, (i) => createEpic({ title: titled(`Epic ${i}`) }).then(({ id }) => id)),
    );
    const sessionId = await runningSession(memberAgentId);
    const { cursor, recover } = await op.bootstrap(projectId);

    const writes = async () => {
      for (const id of epics) await updateEpic(id, { statusId: statusIds[1] });
      return ask(sessionId);
    };
    const reads = async () => {
      const results: unknown[] = [];
      for (const read of recover) results.push(await op.run('read', read));
      return results;
    };
    const [question, baseline] = await Promise.all([writes(), reads()]);
    expect(baseline).toHaveLength(6);

    const { groups } = await op.drain(projectId, cursor);
    const seen = groups.map((group) => ('ref' in group ? group.ref : ''));
    expect(seen).toEqual([...epics, question.requestId]);
    for (const group of groups.slice(0, epics.length)) {
      expect(group).toMatchObject({
        steps: [{ code: 'updated', status: { from: statusIds[0], to: statusIds[1] } }],
      });
    }
    // The caller did not get the first response, so it reads with the old cursor again.
    expect((await op.drain(projectId, cursor)).groups).toEqual(groups);
  });

  it('serves two readers at their own positions and keeps nothing for one that stops', async () => {
    const { projectId, statusIds } = seed;
    const slow = (await op.bootstrap(projectId)).cursor;
    const { id: first } = await createEpic({ title: titled('First') });
    const early = await op.drain(projectId, slow);
    const { id: second } = await createEpic({ title: titled('Second') });
    await updateEpic(first, { statusId: statusIds[1] });

    const fast = await op.drain(projectId, early.cursor);
    const refs = (groups: ProjectChangeGroup[]) =>
      groups.map((group) => ('ref' in group ? group.ref : group.kind));
    expect(refs(fast.groups)).toEqual([second, first]);
    const size = JSON.stringify(journalEntries(journal, projectId));
    for (let read = 0; read < 20; read++) {
      expect((await op.changes(projectId, { after: fast.cursor })).outcome).toBe('unchanged');
    }
    // The journal is the only state, and reads do not change it.
    expect(JSON.stringify(journalEntries(journal, projectId))).toBe(size);
    expect(refs((await op.drain(projectId, slow)).groups)).toEqual([first, second]);
  });

  /** Reads the changes as an OAuth caller that may see only one workspace. */
  function selectedReader(projectId: string, workspaceId: string) {
    const workspaces = { kind: 'selected' as const, workspaceIds: [workspaceId] };
    const authority: OperatorWorkspaceAuthority = {
      owner: { kind: 'home' },
      context: {
        accountId: 'user',
        homeInstanceId: 'home',
        connectionTag: 'connection',
        permission: 'operator.read',
        policy: { v: 1, approved: workspaces, effective: workspaces, revision: 1 },
      },
    };
    const caller: ScopedOperatorCaller = {
      kind: 'oauth',
      authority,
      currentAuthority: () => authority,
    };
    return async (query: Record<string, string> = {}) => {
      const { isError, content } = await api.app
        .get(OperatorMcpService)
        .callTool(
          'devchain_operations_read',
          { operation: 'projects.get-changes', params: { id: projectId }, query },
          caller,
        );
      expect(isError).toBeUndefined();
      return (content[0] as { text: string }).text;
    };
  }

  it('gives a selected workspace no status of another project', async () => {
    const { projectId, workspaceId, statusIds, spareEpicId } = seed;
    const foreign = seedProject(api);
    const read = selectedReader(projectId, workspaceId);
    const { cursor } = JSON.parse(await read()) as ProjectChangesReset;

    const [from, to] = foreign.statusIds;
    await expect(updateEpic(spareEpicId, { statusId: from })).rejects.toThrow(
      'Status must belong to the target project.',
    );
    api.sqlite.prepare('UPDATE epics SET status_id = ? WHERE id = ?').run(from, spareEpicId);
    await api.storage.updateEpicsStatus(from, to);
    await updateEpic(spareEpicId, { statusId: statusIds[1] });

    const text = await read({ after: cursor });
    expect((JSON.parse(text) as ProjectChangesPage).groups).toMatchObject([
      {
        ref: spareEpicId,
        edits: 1,
        steps: [{ code: 'updated', status: { from: null, to: statusIds[1] } }],
      },
    ]);
    for (const id of [foreign.projectId, ...foreign.statusIds]) expect(text).not.toContain(id);
  });

  it('gives each project its own side of a relation and a failed message, and no ID of the other', async () => {
    const other = seedProject(api);
    api.sqlite
      .prepare('UPDATE projects SET workspace_id = ? WHERE id = ?')
      .run(seed.workspaceId, other.projectId);
    const sides = [
      { own: seed, foreign: other, relation: 'blocks' },
      { own: other, foreign: seed, relation: 'blocked_by' },
    ].map((side) => ({
      ...side,
      read: selectedReader(side.own.projectId, seed.workspaceId),
      cursor: '',
    }));
    for (const side of sides) {
      side.cursor = (JSON.parse(await side.read()) as ProjectChangesReset).cursor;
    }

    const params = { epicId: seed.spareEpicId, relatedEpicId: other.spareEpicId };
    const target = { projectId: seed.projectId };
    await op.run('write', {
      operation: 'epics.set-relation',
      target,
      params,
      body: { type: 'blocks' },
    });
    await op.run('destroy', { operation: 'epics.delete-relation', target, params });
    const foreignSession = await runningSession(other.leadAgentId);
    jest.mocked(api.app.get(TerminalIOService).deliver).mockRejectedValue(new Error(PRIVATE));
    await callAgentTool('devchain_send_message', {
      sessionId: await runningSession(seed.leadAgentId),
      message: `${PRIVATE} message`,
      recipientProjectId: other.projectId,
    });
    const pool = api.app.get(SessionsMessagePoolService);
    await pool.flushNow(other.leadAgentId);
    const [{ id: messageId }] = pool.getMessageLog({ agentId: other.leadAgentId });

    for (const { own, foreign, relation, read, cursor } of sides) {
      const text = await read({ after: cursor });
      const seq = expect.any(Number);
      const step = { code: 'relation_changed', relation, blocks: true, peer: 'other_project' };
      const failure = {
        seq,
        code: 'failed',
        sender: seed.leadAgentId,
        recipient: 'other_project',
        failure: 'project_delivery_failed',
      };
      expect((JSON.parse(text) as ProjectChangesPage).groups).toEqual([
        ...['set', 'removed'].map((reason) => ({
          kind: 'relation',
          ref: own.spareEpicId,
          track: 'main',
          steps: [{ seq, reason, ...step }],
        })),
        // Only the sender can act on the failure.
        ...(own === seed
          ? [{ kind: 'message', ref: 'other_project', track: 'main', steps: [failure] }]
          : []),
      ]);
      const foreignIds = [foreign.projectId, foreign.spareEpicId, foreign.leadAgentId];
      if (own === seed) foreignIds.push(foreignSession, messageId);
      for (const id of foreignIds) expect(text).not.toContain(id);
    }
    journal.forget(other.projectId);
  });

  it('hides a live ID of another project in every field, whoever wrote the entry', async () => {
    const other = seedProject(api);
    const idsOf = async (project: SeededRemoteProject) => {
      const { projectId, leadAgentId, spareEpicId, statusIds, teamId, sessionId } = project;
      const now = new Date().toISOString();
      const epicSession = randomUUID();
      api.sqlite
        .prepare(
          `INSERT INTO sessions (id, epic_id, status, started_at, created_at, updated_at)
           VALUES (?, ?, 'stopped', ?, ?, ?)`,
        )
        .run(epicSession, spareEpicId, now, now, now);
      const name = `Guest ${projectId}`;
      const guest = await api.storage.createGuest(
        { projectId, name, description: null, tmuxSessionId: name, lastSeenAt: now },
        '123 $0 1700000000',
      );
      const track = await api.storage.createTrack(createTrackInput(projectId));
      const review = await api.storage.createReview(createReviewInput(projectId));
      const ids = [leadAgentId, spareEpicId, statusIds[0], teamId, sessionId];
      return [...ids, epicSession, guest.id, track.id, review.id];
    };
    const [own, foreign] = [await idsOf(seed), await idsOf(other)];
    const read = selectedReader(seed.projectId, seed.workspaceId);
    let { cursor } = JSON.parse(await read()) as ProjectChangesReset;

    const deleted = randomUUID();
    const kept = [...own, deleted, 'operator'];
    const { memberAgentId: after, rootEpicId: phase } = seed;
    for (const id of [...kept, ...foreign]) {
      journal.append(seed.projectId, {
        kind: 'epic',
        code: 'updated',
        ref: id,
        trackId: id,
        changes: {
          status: { before: id, after: seed.statusIds[1] },
          assignee: { before: id, after },
        },
        related: { peer: id },
        phaseIds: [id, phase],
      });
    }

    let text = '';
    const groups: ProjectChangeGroup[] = [];
    const labels: Record<string, string> = {};
    for (let hasMore = true; hasMore; ) {
      const answer = await read({ after: cursor });
      const page = JSON.parse(answer) as ProjectChangesPage;
      ({ cursor, hasMore } = page);
      groups.push(...page.groups);
      Object.assign(labels, page.labels);
      text += answer;
    }
    const steps = (id: string) => [
      {
        seq: expect.any(Number),
        code: 'updated',
        status: { from: id, to: seed.statusIds[1] },
        assignee: { from: id, to: after },
        peer: id,
        phaseIds: [id, phase],
      },
    ];
    const group = (id: string) => ({ kind: 'epic', ref: id, track: id, steps: steps(id) });
    const byRef = (id: string) => groups.filter((group) => 'ref' in group && group.ref === id);
    expect(kept.flatMap(byRef)).toMatchObject(kept.map(group));
    expect(byRef('other_project')).toEqual(foreign.map(() => group('other_project')));
    expect(groups).toHaveLength(kept.length + foreign.length);
    expect(Object.keys(labels).sort()).toEqual(
      [seed.leadAgentId, after, seed.statusIds[0], seed.statusIds[1]].sort(),
    );
    for (const id of [...foreign, other.projectId]) expect(text).not.toContain(id);
    journal.forget(other.projectId);
  });

  it('records nothing for the native prompt of a session that it does not know', async () => {
    const foreign = seedProject(api);
    const sessionId = randomUUID();
    const asker = { projectId: seed.projectId, sessionId, agentId: foreign.leadAgentId };
    const pending = () => api.app.get(PendingAskUserQuestionService).getBySession(sessionId);

    await promptHook(api.app, asker, 'PreToolUse');
    expect(pending()).toHaveLength(1);
    await promptHook(api.app, asker, 'PostToolUse');
    expect(pending()).toEqual([]);
    expect(journalEntries(journal, seed.projectId)).toEqual([]);
  });

  it('gives a native prompt and a Vault request to the readers of their track, without text', async () => {
    const { projectId, profileId, configId: providerConfigId } = seed;
    const track = await api.storage.createTrack(createTrackInput(projectId));
    const agent = await api.storage.createAgent({
      projectId,
      profileId,
      providerConfigId,
      name: 'Track worker',
      trackId: track.id,
    });
    const sessionId = await runningSession(agent.id);
    const { cursor } = await op.bootstrap(projectId, track.id);

    const asker = { projectId, sessionId, agentId: agent.id };
    await promptHook(api.app, asker, 'PreToolUse');
    await promptHook(api.app, asker, 'PostToolUse');
    const { request } = await requestSecret(api.app, asker);
    await api.app
      .get(VaultRequestStore)
      .resolve(request.requestId, 'denied', { reason: `${PRIVATE} reason` });

    const { groups } = await op.drain(projectId, cursor, track.id);
    const prompt = { kind: 'native_prompt', ref: sessionId, track: track.id };
    const vaultRequest = { kind: 'vault_request', ref: request.requestId, track: track.id };
    const ids = { agentId: agent.id };
    expect(groups).toMatchObject([
      { ...prompt, steps: [{ code: 'pending', ...ids }] },
      { ...prompt, steps: [{ code: 'cleared', reason: 'answered', ...ids }] },
      { ...vaultRequest, steps: [{ code: 'pending', sessionId, ...ids }] },
      { ...vaultRequest, steps: [{ code: 'resolved', reason: 'denied', sessionId, ...ids }] },
    ]);
  });

  const appendMove = (
    projectId: string,
    trackId: string | null = null,
    ref: string = randomUUID(),
  ) =>
    journal.append(projectId, {
      kind: 'epic',
      code: 'updated',
      ref,
      trackId,
      changes: { status: { before: seed.statusIds[0], after: seed.statusIds[1] } },
    });
  /** One change of each domain. */
  const mixedChanges = (): ProjectChangeInput[] => {
    const entity = { ref: randomUUID(), trackId: null };
    const [before, after] = seed.statusIds;
    const agentId = seed.leadAgentId;
    const sessionId = randomUUID();
    return [
      { ...entity, kind: 'epic', code: 'updated', changes: { status: { before, after } } },
      { ...entity, kind: 'track', code: 'updated', reason: 'merged' },
      { ...entity, kind: 'session', code: 'started', related: { agentId } },
      { ...entity, kind: 'report', code: 'captured', related: { agentId, sessionId } },
      { ...entity, kind: 'question', code: 'opened', counters: { revision: 1 } },
      { ...entity, kind: 'agent', code: 'created' },
      { ...entity, kind: 'owner', code: 'changed', changes: { owner: { before, after } } },
      { ...entity, kind: 'team', code: 'member_added', related: { agentId } },
      { ...entity, kind: 'activity', code: 'busy', related: { sessionId } },
      { ...entity, kind: 'native_prompt', code: 'pending', related: { agentId, sessionId } },
      { ...entity, kind: 'vault_request', code: 'pending', related: { agentId, sessionId } },
      { ...entity, kind: 'message', code: 'failed', details: { failure: 'tmux_error' } },
      { ...entity, kind: 'review', code: 'comment_added', related: { commentId: sessionId } },
      { ...entity, kind: 'relation', code: 'relation_changed', reason: 'set' },
      { ...entity, kind: 'ownership', code: 'frozen' },
      { ...entity, kind: 'automation', code: 'watcher_matched', related: { sessionId } },
      { ...entity, kind: 'review_request', code: 'requested', counters: { phases: 1 } },
    ];
  };

  it('keeps a quiet project readable while another one has 10,000 changes of all domains', async () => {
    const quiet = seed;
    const noisy = seedProject(api);
    const quietStart = (await op.bootstrap(quiet.projectId)).cursor;
    const noisyStart = (await op.bootstrap(noisy.projectId)).cursor;
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    const startedAt = performance.now();
    const refs: string[] = [];
    const mixed = mixedChanges();
    let refused = 0;
    for (let burst = 0; burst < 10; burst++) {
      for (let i = 0; i < 1_000; i++) {
        if (journal.append(noisy.projectId, mixed[i % mixed.length]) === null) refused++;
      }
      if (burst % 2 === 0) {
        refs.push(randomUUID());
        appendMove(quiet.projectId, null, refs[refs.length - 1]);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    const elapsed = performance.now() - startedAt;
    delay.disable();
    expect(refused).toBe(0);

    const { groups } = await op.drain(quiet.projectId, quietStart);
    expect(groups.map((group) => ('ref' in group ? group.ref : ''))).toEqual(refs);
    const reset = await op.changes(noisy.projectId, { after: noisyStart });
    expect(reset).toMatchObject({ outcome: 'reset', reason: 'evicted' });
    const retained = journalEntries(journal, noisy.projectId);
    expect(retained.length).toBeLessThanOrEqual(MAX_PROJECT_ENTRIES);
    const domains = (changes: ProjectChangeInput[]) => new Set(changes.map(({ kind }) => kind));
    expect(domains(retained)).toEqual(domains(mixedChanges()));
    const bytes = retained.reduce((sum, entry) => sum + estimateEntryBytes(entry), 0);
    expect(bytes).toBeLessThanOrEqual(MAX_JOURNAL_BYTES);
    // The noisy reader goes on from the reset.
    appendMove(noisy.projectId);
    const { cursor } = reset as ProjectChangesReset;
    expect((await op.drain(noisy.projectId, cursor)).groups).toHaveLength(1);
    report(
      `burst: 10,000 changes in ${elapsed.toFixed(1)} ms, event loop delay max ` +
        `${(delay.max / 1e6).toFixed(1)} ms, mean ${(delay.mean / 1e6).toFixed(1)} ms; ` +
        `retained ${retained.length} entries, ${bytes} estimated bytes`,
    );
  });

  it('keeps the changes of 320 projects and drops only idle empty journals', async () => {
    const quietStart = (await op.bootstrap(seed.projectId)).cursor;
    const empty = seedProject(api);
    const emptyStart = (await op.bootstrap(empty.projectId)).cursor;
    const ref = randomUUID();
    appendMove(seed.projectId, null, ref);
    const busy = times(20, () => randomUUID());
    const small = times(300, () => randomUUID());
    // With more than 256 projects, about 66 of these changes fit in the share of one project.
    for (let i = 0; i < 50; i++) for (const id of busy) expect(appendMove(id)).toBe(i + 1);
    for (const id of small) expect(appendMove(id)).toBe(1);

    for (const id of busy) expect(journalEntries(journal, id)).toHaveLength(50);
    for (const id of small) expect(journalEntries(journal, id)).toHaveLength(1);

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + EMPTY_JOURNAL_IDLE_MS + 1);
    appendMove(randomUUID());
    // The quiet project was idle for as long, but it holds a change.
    const { groups } = await op.drain(seed.projectId, quietStart);
    expect(groups).toMatchObject([{ ref }]);
    expect(await op.changes(empty.projectId, { after: emptyStart })).toMatchObject({
      outcome: 'reset',
      reason: 'continuity_lost',
    });
    for (const id of [...busy, ...small]) journal.forget(id);
  });

  it('keeps parked reads apart from 10,000 changes of another project', async () => {
    const quiet = seed;
    const noisy = seedProject(api);
    const waits = api.app.get(ProjectChangesWaitService);
    const starts = new Map<string, string>();
    for (const { projectId } of [quiet, noisy]) {
      starts.set(projectId, (await op.bootstrap(projectId)).cursor);
    }
    const wait = async (projectId: string) => {
      const after = starts.get(projectId)!;
      const result = await op.changes(projectId, { after, waitMs: '20000' });
      return { result, at: performance.now() };
    };
    const calls = [quiet, noisy].flatMap(({ projectId }) => times(4, () => wait(projectId)));
    await waitForValue(async () => waits.stats.parked === 8 || null, 5_000);

    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    const startedAt = performance.now();
    const mixed = mixedChanges();
    for (let burst = 0; burst < 100; burst++) {
      for (let i = 0; i < 100; i++) journal.append(noisy.projectId, mixed[i % mixed.length]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const elapsed = performance.now() - startedAt;
    delay.disable();

    const answers = await Promise.all(calls.slice(4));
    for (const { result, at } of answers) {
      expect(['changes', 'reset']).toContain(result.outcome);
      expect(at - startedAt).toBeLessThan(1_500);
    }
    expect(waits.stats.parked).toBe(4);
    const ref = randomUUID();
    appendMove(quiet.projectId, null, ref);
    for (const { result } of await Promise.all(calls.slice(0, 4))) {
      expect(result).toMatchObject({ outcome: 'changes', groups: [{ ref }] });
    }
    journal.forget(noisy.projectId);
    report(
      `burst with 8 parked reads: 10,000 changes in ${elapsed.toFixed(0)} ms, event loop delay ` +
        `max ${(delay.max / 1e6).toFixed(1)} ms, mean ${(delay.mean / 1e6).toFixed(1)} ms`,
    );
  }, 30_000);

  it('gives a waiting reader 1,000 changes once and in order, also between its calls', async () => {
    const { projectId } = seed;
    let { cursor } = await op.bootstrap(projectId);
    const sent: string[] = [];
    // A fixed seed keeps a failure reproducible.
    let state = 11;
    const random = (bound: number) => (state = (state * 48_271) % 2_147_483_647) % bound;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const send = () => {
      sent.push(randomUUID());
      appendMove(projectId, null, sent[sent.length - 1]);
    };
    // Bursts of random size, and pauses that are shorter and longer than the fold window.
    const writer = (async () => {
      while (sent.length < 1_000) {
        const size = Math.min(1 + random(60), 1_000 - sent.length);
        for (let i = 0; i < size; i++) send();
        await pause(random(12) === 0 ? 400 : random(80));
      }
    })();
    const seen: string[] = [];
    while (seen.length < 1_000) {
      const result = await op.changes(projectId, { after: cursor, waitMs: '5000' });
      if (result.outcome !== 'changes') throw new Error(JSON.stringify(result));
      seen.push(...result.groups.flatMap((group) => ('ref' in group && group.ref) || []));
      ({ cursor } = result);
      // The reader handles its page here, while changes go on.
      await pause(random(30));
    }
    await writer;
    expect(seen).toEqual(sent);
    expect(await op.changes(projectId, { after: cursor })).toEqual({ outcome: 'unchanged' });
  }, 30_000);

  describe('workloads', () => {
    let archive: string;

    beforeEach(async () => {
      archive = (
        await api.storage.createStatus({
          projectId: seed.projectId,
          label: 'Archive',
          color: '#000',
          position: 3,
        })
      ).id;
    });

    /** Rows without entries, so the workload is the only content of the feed. */
    const storedEpics = (count: number, statusId: string) =>
      Promise.all(
        times(count, (i) =>
          api.storage.createEpic({
            projectId: seed.projectId,
            statusId,
            title: titled(`Feeders: Record epic and track changes ${i}`),
            description: null,
            tags: [],
            data: null,
          }),
        ),
      );

    /** 1,000 busy observations of a live session and 7 edges. The first one is not in the play. */
    async function busyDay() {
      const { projectId, leadAgentId, statusIds } = seed;
      const [epic, blocker] = await storedEpics(2, statusIds[1]);
      const reviewer = await api.storage.createAgent({
        projectId,
        profileId: seed.profileId,
        providerConfigId: seed.configId,
        name: 'Reviewer',
      });
      await runningSession(reviewer.id);
      const sessionId = await runningSession(leadAgentId);
      const activity = api.app.get(TerminalActivityService);
      const terminal = api.app.get(TerminalSessionRegistry).get(sessionId)!;
      activity.watchSession(sessionId);
      const observeBusy = (count: number) =>
        times(count, (i) => terminal.pushFrame(`${PRIVATE} output ${i}`));
      const endTurn = () =>
        activity.handleTurnHook({
          sessionId,
          providerName: 'claude',
          kind: 'stopped',
          firedAtMs: Date.now(),
        });
      const reports = api.app.get(AgentReportStore);
      let question: Question;
      const edges: Array<() => unknown> = [
        () =>
          op.run('write', {
            operation: 'epics.set-relation',
            target: { projectId },
            params: { epicId: epic.id, relatedEpicId: blocker.id },
            body: { type: 'blocked_by' },
          }),
        async () => (question = await ask(sessionId)),
        endTurn, // the agent waits for the answer
        () =>
          api.app.get(McpService).handleToolCall('devchain_question_resolve', {
            sessionId,
            requestId: question.requestId,
            runId: question.runId,
            revision: question.revision,
            actionKey: randomUUID(),
            action: 'resolve',
          }),
        () => observeBusy(500), // resumed
        () => updateEpic(epic.id, { statusId: statusIds[2], agentId: reviewer.id }),
        endTurn,
        () =>
          reports.capture(reports.owner(sessionId)!, {
            turnId: 'turn-1',
            completedAt: new Date().toISOString(),
            text: `${PRIVATE} report`,
          }),
      ];
      observeBusy(1);
      return async () => {
        observeBusy(499);
        for (const edge of edges) await edge();
        activity.clearSession(sessionId);
      };
    }

    it('W1: shows 7 edges once and in order among 1,000 busy observations, at every limit', async () => {
      const play = await busyDay();
      const { cursor } = await op.bootstrap(seed.projectId);
      await play();
      const isActivity = (group: ProjectChangeGroup): group is ProjectChangeActivityGroup =>
        group.kind === 'activity';
      for (let limit = 1; limit <= 30; limit++) {
        const { groups } = await op.drain(seed.projectId, cursor, undefined, limit);
        expect(groups.length).toBeLessThanOrEqual(8);
        const steps = stepsOf(groups);
        expect(steps).toMatchObject([
          { code: 'relation_changed', reason: 'set', relation: 'blocked_by', blocks: true },
          { code: 'opened' },
          { code: 'resolved' },
          { code: 'updated', status: { to: seed.statusIds[2] }, assignee: { from: null } },
          { code: 'captured' },
        ]);
        const activity = groups.filter(isActivity);
        expect(activity.reduce((sum, { transitions }) => sum + transitions, 0)).toBe(3);
        const last = activity[activity.length - 1];
        expect(last).toMatchObject({ ref: seed.leadAgentId, state: 'idle' });
        // The agent went idle after the handoff and before its report.
        expect(last.seq).toBeGreaterThan(steps[3].seq);
        expect(last.seq).toBeLessThan(steps[4].seq);
        if (limit === 1) {
          expect(activity.map(({ state }) => state)).toEqual(['idle', 'busy', 'idle']);
          const order = [steps[1], activity[0], steps[2], activity[1], steps[3], last, steps[4]];
          const seqs = order.map(({ seq }) => seq);
          expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
        }
      }
    });

    /** 659 updates: 270 change status and assignee, 294 only the status, 40 only the assignee. */
    async function boardWeek() {
      const [backlog, progress, done] = seed.statusIds;
      const review = archive;
      const epics = await storedEpics(120, backlog);
      const pair = (previous: string, current: string) => ({ previous, current });
      const swap = pair(seed.memberAgentId, seed.leadAgentId);
      const same = pair(seed.memberAgentId, seed.memberAgentId);
      const changesAt = (i: number): EpicChanges => {
        if (i < 84) return { statusId: pair(progress, review), agentId: swap };
        if (i < 270) return { statusId: pair(backlog, progress), agentId: swap };
        if (i < 526) return { statusId: pair(review, done), agentId: same };
        if (i < 564) return { statusId: pair(review, done) };
        if (i < 604) return { agentId: swap };
        return { agentId: same };
      };
      // `review` must not be an archived status here.
      api.sqlite.prepare("UPDATE statuses SET label = 'Review' WHERE id = ?").run(archive);
      const events = api.app.get(EventsService);
      const store = api.app.get(CommittedEventStore);
      return () =>
        api.app.get(TransactionRunner).runImmediateQueued(() => {
          for (let i = 0; i < 659; i++) {
            const epic = epics[i % epics.length];
            store.appendInCurrentTransaction(
              events.prepareCommitted('epic.updated', {
                epicId: epic.id,
                projectId: seed.projectId,
                parentId: null,
                version: 2,
                epicTitle: epic.title,
                changes: changesAt(i),
              }),
            );
          }
        });
    }

    it('W2: shows 604 steps of 659 updates with 84 handoffs and no unchanged field', async () => {
      const play = await boardWeek();
      const { cursor } = await op.bootstrap(seed.projectId);
      await play();
      const steps = stepsOf((await op.drain(seed.projectId, cursor)).groups);
      expect(steps).toHaveLength(604);
      expect(new Set(steps.map(({ seq }) => seq)).size).toBe(604);
      const [, progress] = seed.statusIds;
      const handoffs = steps.filter(
        ({ status, assignee }) => status?.from === progress && status.to === archive && assignee,
      );
      expect(handoffs).toHaveLength(84);
      expect(
        steps.filter(({ status, assignee }) =>
          [status, assignee].some((change) => change && change.from === change.to),
        ),
      ).toEqual([]);
    });

    it('W3: answers an idle read with at most 40 bytes', async () => {
      const { cursor } = await op.bootstrap(seed.projectId);
      const { text, result } = await op.changesText(seed.projectId, { after: cursor });
      expect(result).toEqual({ outcome: 'unchanged' });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40);
    });

    /** 154 epics from Done and 94 from In Progress go to Archive, with a question in between. */
    async function archiveBurst() {
      const [, fromBacklog, fromDone] = seed.statusIds;
      const [done, backlog] = [
        await storedEpics(154, fromDone),
        await storedEpics(94, fromBacklog),
      ];
      const sessionId = await runningSession(seed.memberAgentId);
      const moves = done.flatMap((epic, i) => (backlog[i] ? [epic, backlog[i]] : [epic]));
      const move = ({ id }: { id: string }) => updateEpic(id, { statusId: archive });
      return { moves, move, ask: () => ask(sessionId), fromDone, fromBacklog };
    }

    it('W4a: shows 248 archive moves and a question in one page', async () => {
      const { moves, move, ask: askNow, fromDone, fromBacklog } = await archiveBurst();
      const { cursor } = await op.bootstrap(seed.projectId);
      for (const epic of moves.slice(0, 100)) await move(epic);
      const question = await askNow();
      for (const epic of moves.slice(100)) await move(epic);

      const { pages, groups, cursor: after } = await op.drain(seed.projectId, cursor);
      expect(pages).toHaveLength(1);
      expect(groups.length).toBeLessThanOrEqual(4);
      expect(groups.filter((group) => !isBulk(group))).toMatchObject([
        { kind: 'question', ref: question.requestId },
      ]);
      const bulk = groups.filter(isBulk);
      const count = (from: string) =>
        bulk
          .flatMap((block) => block.moves)
          .filter((row) => row.from === from)
          .reduce((sum, row) => sum + row.count, 0);
      expect([count(fromDone), count(fromBacklog)]).toEqual([154, 94]);
      const ids: string[] = [];
      for (const { handle } of bulk) ids.push(...(await op.rangeIds(seed.projectId, handle)));
      expect(ids).toHaveLength(248);
      expect(new Set(ids)).toEqual(new Set(moves.map(({ id }) => id)));

      // A move into another hidden status can need attention, so it is never in a block.
      const parked = await api.storage.createStatus({
        projectId: seed.projectId,
        label: 'Parked',
        color: '#000',
        position: 4,
        mcpHidden: true,
      });
      const more = await storedEpics(11, fromDone);
      for (const epic of more.slice(0, 5)) await move(epic);
      await updateEpic(more[5].id, { statusId: parked.id });
      for (const epic of more.slice(6)) await move(epic);
      const next = (await op.drain(seed.projectId, after)).groups;
      expect(next).toMatchObject([
        { kind: 'epic_bulk', moves: [{ count: 10 }] },
        { kind: 'epic', ref: more[5].id, steps: [{ status: { to: parked.id } }] },
      ]);
    }, 30_000);

    it.each([
      ['description', { description: `${PRIVATE} description` }],
      ['tags', { tags: ['reviewed'] }],
      ['required skills', { skillsRequired: ['source/skill'] }],
    ])('keeps an archive move with new %s out of the bulk row', async (_name, edit) => {
      const epics = await storedEpics(6, seed.statusIds[2]);
      const { cursor } = await op.bootstrap(seed.projectId);
      for (const [index, { id }] of epics.entries()) {
        await updateEpic(id, { statusId: archive, ...(index === 2 && edit) });
      }
      const { groups } = await op.drain(seed.projectId, cursor);
      const [plain, edited] = [epics.filter((_, index) => index !== 2), epics[2]];
      expect(groups).toMatchObject([
        { kind: 'epic_bulk', moves: [{ from: seed.statusIds[2], to: archive, count: 5 }] },
        { kind: 'epic', ref: edited.id, edits: 1, steps: [{ status: { to: archive } }] },
      ]);
      const [bulk] = groups.filter(isBulk);
      expect(await op.rangeIds(seed.projectId, bulk.handle)).toEqual(plain.map(({ id }) => id));
    });

    it('W4b: counts every move once while the burst still arrives', async () => {
      const { moves, move, ask: askNow } = await archiveBurst();
      let { cursor } = await op.bootstrap(seed.projectId);
      const groups: ProjectChangeGroup[] = [];
      let arriving = true;
      const burst = (async () => {
        for (const epic of moves.slice(0, 100)) await move(epic);
        await askNow();
        for (const epic of moves.slice(100)) await move(epic);
      })().finally(() => (arriving = false));
      let reads = 0;
      for (let last = false; !last; reads++) {
        last = !arriving;
        const next = await op.drain(seed.projectId, cursor);
        cursor = next.cursor;
        groups.push(...next.groups);
      }
      await burst;
      expect(reads).toBeGreaterThan(2);
      const inBlocks = groups.filter(isBulk).flatMap((block) => block.moves);
      const single = stepsOf(groups).filter(({ code }) => code === 'updated');
      expect(inBlocks.reduce((sum, { count }) => sum + count, 0) + single.length).toBe(248);
      expect(groups.filter(({ kind }) => kind === 'question')).toHaveLength(1);
    }, 30_000);

    it('W5: leads a Main reader over 1,500 track entries to the next Main change', async () => {
      const { projectId } = seed;
      const track = await api.storage.createTrack(createTrackInput(projectId));
      const { cursor } = await op.bootstrap(projectId, 'main');
      for (let i = 0; i < 1_500; i++) appendMove(projectId, track.id);
      const { id } = await createEpic({ title: titled('Main work') });

      const { pages, groups } = await op.drain(projectId, cursor, 'main');
      expect(pages).toHaveLength(3);
      expect(pages.slice(0, 2).map(({ page }) => [page.groups, page.hasMore])).toEqual([
        [[], true],
        [[], true],
      ]);
      expect(groups).toMatchObject([{ ref: id, steps: [{ code: 'created' }] }]);
    });

    (reportFile && tokenizer ? it : it.skip)(
      'reports the sizes beside projects.get-progress',
      async () => {
        const { projectId, statusIds } = seed;
        const origin = await api.app.getUrl();
        const progress = () =>
          wholeText(origin, { operation: 'projects.get-progress', params: { id: projectId } });
        for (let i = 0; i < 7; i++) {
          await api.storage.createAgent({
            projectId,
            profileId: seed.profileId,
            providerConfigId: seed.configId,
            name: `Coder (${i})`,
          });
        }
        await storedEpics(45, statusIds[1]);
        reportSize('projects.get-progress, 9 agents', [await progress()]);

        const first = await op.changesText(projectId);
        reportSize('bootstrap', [first.text]);
        let { cursor } = first.result as ProjectChangesReset;
        reportSize('W3 idle read', [(await op.changesText(projectId, { after: cursor })).text]);
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now + QUIET_AFTER_MS + 1_000);
        journal.appendQuietNotices();
        reportSize('quiet notice', [(await op.changesText(projectId, { after: cursor })).text]);
        clock.mockRestore();
        ({ cursor } = await op.bootstrap(projectId));
        const workload = async (name: string, play: () => unknown, track?: string) => {
          const after = track ? (await op.bootstrap(projectId, track)).cursor : cursor;
          await play();
          const texts = (await op.drain(projectId, after, track)).pages.map(({ text }) => text);
          reportSize(`${name}, first page`, texts.slice(0, 1));
          if (texts.length > 1) reportSize(`${name}, all pages`, texts);
          ({ cursor } = await op.bootstrap(projectId));
        };
        await workload('W1', await busyDay());
        const { moves, move, ask: askNow } = await archiveBurst();
        await workload('W4a', async () => {
          for (const epic of moves.slice(0, 100)) await move(epic);
          await askNow();
          for (const epic of moves.slice(100)) await move(epic);
        });
        const track = await api.storage.createTrack(createTrackInput(projectId));
        await workload(
          'W5',
          async () => {
            for (let i = 0; i < 1_500; i++) appendMove(projectId, track.id);
            await createEpic({ title: titled('Main work') });
          },
          'main',
        );
        await workload('W2', await boardWeek());
        reportSize('projects.get-progress after the workloads', [await progress()]);
      },
      60_000,
    );
  });

  describe('flows across domains', () => {
    const pool = () => api.app.get(SessionsMessagePoolService);
    const paneGone = () =>
      jest.mocked(api.app.get(TerminalIOService).deliver).mockRejectedValue(new Error(PRIVATE));
    const write = <T>(operation: string, id: string, body: object) =>
      op.run<T>('write', {
        operation,
        target: { projectId: seed.projectId },
        params: { id },
        body,
      });
    /** The retained entries as short lines, for example `epic phase updated New>Review`. */
    const lines = (names: Record<string, string>) =>
      journalEntries(journal, seed.projectId).map((entry) => {
        const { before, after } = entry.changes?.status ?? {};
        return [
          entry.kind,
          names[entry.ref] ?? entry.ref,
          entry.code,
          ...('reason' in entry ? [entry.reason] : []),
          ...(entry.changes?.status ? [`${names[before!] ?? '-'}>${names[after!]}`] : []),
        ].join(' ');
      });

    it('shows an assignment and then the failure of its notice', async () => {
      const { projectId, spareEpicId, memberAgentId } = seed;
      await runningSession(memberAgentId);
      const { cursor } = await op.bootstrap(projectId);
      paneGone();
      await updateEpic(spareEpicId, { agentId: memberAgentId });
      const notices = () => pool().getMessageLog({ agentId: memberAgentId });
      await waitForValue(async () => notices().length > 0, 5_000);
      await pool().flushNow(memberAgentId);

      const [{ id: messageId }] = notices();
      expect((await op.drain(projectId, cursor)).groups).toMatchObject([
        { ref: spareEpicId, steps: [{ code: 'updated', assignee: { to: memberAgentId } }] },
        {
          kind: 'message',
          ref: memberAgentId,
          steps: [{ code: 'failed', sender: 'system', messageId, failure: 'tmux_error' }],
        },
      ]);
    });

    it('keeps a delegation, a new Main owner and the revocation apart', async () => {
      const { projectId, leadAgentId, memberAgentId } = seed;
      const { requestId, sessionId, runId, revision } = await ask(
        await runningSession(leadAgentId),
      );
      const { cursor } = await op.bootstrap(projectId);
      const act = async (action: 'delegate' | 'revoke', current: number) => {
        const response = await api.app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/questions/${requestId}/action`,
          payload: { action, sessionId, runId, revision: current, actionKey: randomUUID() },
        });
        expect(response.statusCode).toBe(200);
        return response.json<Question>();
      };
      const delegated = await act('delegate', revision);
      await write('agents.update', memberAgentId, { isProjectOwner: true });
      await act('revoke', delegated.revision);

      const { groups } = await op.drain(projectId, cursor);
      expect(groups).toMatchObject([
        { kind: 'question', ref: requestId, steps: [{ code: 'delegated' }] },
        { kind: 'owner', steps: [{ code: 'changed', owner: { to: memberAgentId } }] },
        { kind: 'question', ref: requestId, steps: [{ code: 'revoked' }] },
      ]);
    });

    it('shows a diff review as its status changes and one counter group', async () => {
      const { projectId } = seed;
      const { cursor } = await op.bootstrap(projectId);
      let review = await op.run<{ id: string; version: number }>('write', {
        operation: 'reviews.create',
        body: {
          projectId,
          title: `${PRIVATE} review`,
          status: 'pending',
          baseRef: 'HEAD',
          headRef: 'HEAD',
        },
      });
      const { id } = review;
      const comments: Array<{ id: string; version: number }> = [];
      for (let i = 0; i < 3; i++) {
        const content = `${PRIVATE} comment ${i}`;
        comments.push(await write('reviews.create-comment', id, { content }));
      }
      const setStatus = async (status: string) => {
        const { version } = review;
        review = await write('reviews.update', id, { status, version });
      };
      await setStatus('changes_requested');
      await op.run('write', {
        operation: 'reviews.resolve-comment',
        target: { projectId },
        params: { id, commentId: comments[0].id },
        body: { status: 'resolved', version: comments[0].version },
      });
      await setStatus('approved');

      const { groups } = await op.drain(projectId, cursor);
      const group = { kind: 'review', ref: id };
      const status = (code: string, from: string | null, to: string) => ({
        ...group,
        steps: [{ code, status: { from, to } }],
      });
      expect(groups).toMatchObject([
        status('created', null, 'pending'),
        { ...group, steps: [], commentsAdded: 3, commentsResolved: 1 },
        status('status_changed', 'pending', 'changes_requested'),
        status('status_changed', 'changes_requested', 'approved'),
      ]);
    });

    it('records nothing for sync cursors, transcript updates and terminal output', async () => {
      const { projectId, leadAgentId } = seed;
      const sessionId = await runningSession(leadAgentId);
      const activity = api.app.get(TerminalActivityService);
      const terminal = api.app.get(TerminalSessionRegistry).get(sessionId)!;
      activity.watchSession(sessionId);
      terminal.pushFrame(`${PRIVATE} output`);
      const bindings = api.app.get(RemoteBindingsService);
      const remote = await api.storage.createRemote({
        name: randomUUID(),
        baseUrl: 'https://127.0.0.1:1',
        kind: 'address',
      });
      await bindings.create(projectId, remote.id);
      const before = journalEntries(journal, projectId);
      // The feeders of this project do record, so an empty result means something.
      expect(before.map(({ kind }) => kind)).toEqual(['activity', 'ownership']);

      const events = api.app.get(EventsService);
      for (let i = 0; i < 20; i++) {
        const hostCursor = new Date(Date.UTC(2030, 0, 1, 0, i)).toISOString();
        expect(await bindings.update(projectId, { hostCursor })).toMatchObject({ hostCursor });
      }
      for (let i = 0; i < 50; i++) {
        await events.publish('session.transcript.updated', {
          sessionId,
          transcriptPath: `/${PRIVATE}`,
          kind: 'full-refetch-required',
          sourceChangeKind: 'same-file-append',
        });
      }
      for (let i = 0; i < 500; i++) terminal.pushFrame(`${PRIVATE} output ${i}`);
      expect(journalEntries(journal, projectId)).toEqual(before);

      activity.clearSession(sessionId);
      await bindings.delete(projectId);
      await api.storage.deleteRemote(remote.id);
    });

    // `afterEach` scans the journal, and the operator harness scans every response.
    it('shows changes with private text in five domains without the text', async () => {
      const { projectId, leadAgentId: agentId, memberAgentId } = seed;
      const sessionId = await runningSession(agentId);
      await runningSession(memberAgentId);
      const asker = { projectId, agentId, sessionId };
      const { cursor } = await op.bootstrap(projectId);

      paneGone();
      await callAgentTool('devchain_send_message', {
        sessionId,
        message: `${PRIVATE} message`,
        recipientAgentNames: ['Member'],
      });
      await pool().flushNow(memberAgentId);
      const review = await op.run<{ id: string }>('write', {
        operation: 'reviews.create',
        body: { projectId, title: `${PRIVATE} review`, baseRef: 'HEAD', headRef: 'HEAD' },
      });
      await write('reviews.create-comment', review.id, { content: `${PRIVATE} comment` });
      await promptHook(api.app, asker, 'PreToolUse');
      await requestSecret(api.app, asker);
      const watcher = await api.app.get(WatchersService).createWatcher({
        projectId,
        name: `${PRIVATE} watcher`,
        description: null,
        enabled: false,
        scope: 'all',
        scopeFilterId: null,
        pollIntervalMs: 60_000,
        viewportLines: 50,
        idleAfterSeconds: 0,
        condition: { type: 'contains', pattern: PRIVATE },
        cooldownMs: 1_000,
        cooldownMode: 'time',
        eventName: 'watcher.match',
      });
      const terminal = api.app.get(TerminalIOService);
      terminal.captureHistory = jest
        .fn()
        .mockResolvedValue({ ok: true, output: `${PRIVATE} viewport` });
      const session = api.app.get(SessionsService).getSession(sessionId)!;
      const runner = api.app.get(WatcherRunnerService);
      expect(await runner.checkSession(watcher, session)).toMatchObject({ triggered: true });

      const { groups } = await op.drain(projectId, cursor);
      expect(groups.map(({ kind }) => kind)).toEqual([
        'message',
        'review',
        'review',
        'native_prompt',
        'vault_request',
        'automation',
      ]);
    });

    describe('review workflow', () => {
      type Review = NonNullable<SendMessageParams['review']>;
      let owner: string;
      let reviewer: string;
      let review: string;

      beforeEach(async () => {
        const { projectId, leadAgentId, memberAgentId } = seed;
        owner = await runningSession(leadAgentId);
        reviewer = await runningSession(memberAgentId);
        const status = { projectId, label: 'Review', color: '#000', position: 3 };
        review = (await api.storage.createStatus(status)).id;
      });

      /** Sends the message twice, as a caller that lost the first answer. */
      async function send(from: string, to: string, input: Review): Promise<string> {
        const refs: string[] = [];
        for (let attempt = 0; attempt < 2; attempt++) {
          const { review: accepted } = await callAgentTool<{ review: { ref: string } }>(
            'devchain_send_message',
            {
              sessionId: from,
              message: `${PRIVATE} message`,
              recipientAgentNames: [to],
              review: input,
            },
          );
          refs.push(accepted.ref);
        }
        expect(refs[1]).toBe(refs[0]);
        return refs[0];
      }
      const request = (...epicIds: string[]) => send(owner, 'Member', { request: { epicIds } });
      const reply = (input: NonNullable<Review['reply']>) =>
        send(reviewer, 'Lead', { reply: input });
      const requestId = (ref: string) => api.storage.getGateRequestByRef(seed.projectId, ref)!.id;
      const createByAgent = async (input: Record<string, unknown>) =>
        (
          await callAgentTool<{ id: string }>('devchain_create_epic', {
            sessionId: owner,
            title: titled('Fix'),
            ...input,
          })
        ).id;

      it('shows each status step, request and decision once, and no finding', async () => {
        const { projectId, statusIds } = seed;
        const [, progress, done] = statusIds;
        const { id: phase } = await createEpic({
          title: titled('Phase'),
          kind: 'phase',
          statusId: progress,
        });
        const { cursor } = await op.bootstrap(projectId);
        const { length: earlier } = journalEntries(journal, projectId);

        await updateEpic(phase, { statusId: review });
        const first = await request(phase);
        await reply({ to: first, decision: 'changes_requested', findings: ['D1', 'D2'] });
        await updateEpic(phase, { statusId: progress });
        const fix = await createByAgent({
          kind: 'remediation',
          relation: { relatedEpicId: phase, relation: 'related' },
        });
        const task = await createByAgent({ parentId: fix });
        for (const epicId of [phase, fix]) await updateEpic(epicId, { statusId: review });
        const second = await request(fix);
        await reply({ to: second, decision: 'approved', statusName: 'Done' });
        await pool().flushAll();

        const names = {
          [statusIds[0]]: 'New',
          [progress]: 'In Progress',
          [review]: 'Review',
          [done]: 'Done',
          [phase]: 'phase',
          [fix]: 'fix',
          [task]: 'task',
          [requestId(first)]: 'first',
          [requestId(second)]: 'second',
        };
        const shown = lines(names).slice(earlier);
        // The approval moves the epics in the order of their IDs, which are random here.
        expect([...shown.slice(0, -2), ...shown.slice(-2).sort()]).toEqual([
          'epic phase updated In Progress>Review',
          'review_request first requested',
          'review_request first decided changes_requested',
          'epic phase updated Review>In Progress',
          // The relation is recorded inside the transaction and the epic after its commit.
          'relation fix relation_changed set',
          'epic fix created ->New',
          'epic task created ->New',
          'epic phase updated In Progress>Review',
          'epic fix updated New>Review',
          'review_request second requested',
          'review_request second decided approved',
          'epic fix updated Review>Done',
          'epic phase updated Review>Done',
        ]);
        const { pages, groups } = await op.drain(projectId, cursor);
        expect(stepsOf(groups).filter(({ code }) => code === 'decided')).toHaveLength(2);
        reportSize(
          'Review workflow, two rounds',
          pages.map(({ text }) => text),
        );
      });

      it('shows one failure with its request when a request does not arrive', async () => {
        const { projectId, rootEpicId, memberAgentId } = seed;
        const { cursor } = await op.bootstrap(projectId);
        paneGone();
        const { review: accepted } = await callAgentTool<{ review: { ref: string } }>(
          'devchain_send_message',
          {
            sessionId: owner,
            message: `${PRIVATE} message`,
            recipientAgentNames: ['Member'],
            review: { request: { epicIds: [rootEpicId] } },
          },
        );
        await pool().flushAll();
        const reviewRequestId = requestId(accepted.ref);
        expect((await op.drain(projectId, cursor)).groups).toMatchObject([
          { kind: 'review_request', ref: reviewRequestId, steps: [{ code: 'requested' }] },
          { kind: 'message', ref: memberAgentId, steps: [{ code: 'failed', reviewRequestId }] },
        ]);
      });

      it('recovers one old open request among 249 closed ones, and its decision after that', async () => {
        const { projectId, rootEpicId, peerEpicId, leadAgentId, memberAgentId } = seed;
        const open = await request(rootEpicId);
        await pool().flushAll();
        await api.storage.runInSyncTransaction(() => {
          for (let i = 0; i < 249; i++) {
            const { id } = api.storage.appendGateRequestInTransaction({
              projectId,
              agentId: leadAgentId,
              attemptId: 'one',
              recipientIds: [memberAgentId],
              epics: [{ epicId: peerEpicId, phaseRootId: peerEpicId }],
            });
            api.storage.appendGateReplyInTransaction({
              projectId,
              requestId: id,
              agentId: memberAgentId,
              decision: 'approved',
            });
          }
        });
        const origin = await api.app.getUrl();
        const { cursor, recover } = await op.bootstrap(projectId);
        const recovery = async () => {
          const texts = new Map<string, string>();
          for (const read of recover) texts.set(read.operation, await wholeText(origin, read));
          return texts;
        };

        const before = (await recovery()).get('analytics.list-open-reviews')!;
        expect(before).not.toContain(PRIVATE);
        expect(JSON.parse(before)).toMatchObject({
          items: [{ requestId: requestId(open), ref: open }],
          nextCursor: null,
        });
        const gates = await wholeText(origin, {
          operation: 'analytics.get-gates',
          query: { projectId },
        });
        reportSize('analytics.list-open-reviews, 250 requests', [before]);
        reportSize('analytics.get-gates, 250 requests', [gates]);

        // The reader can get the request as open or not at all, but never misses the decision.
        await Promise.all([reply({ to: open, decision: 'approved' }), recovery()]);
        expect((await op.drain(projectId, cursor)).groups).toMatchObject([
          {
            kind: 'review_request',
            ref: requestId(open),
            steps: [{ code: 'decided', reason: 'approved' }],
          },
        ]);
      });
    });
  });
});

// Only a second boot on the same data shows what a restart keeps.
it('resets a cursor from before a restart, invents no end of a pending request, and goes on', async () => {
  const pair: TwoInstances = await startTwoInstances({
    syncIntervalMs: 600_000,
    healthIntervalMs: 600_000,
  });
  try {
    const { projectId, statusIds, leadAgentId: agentId } = seedRemoteProject(pair.home.sqlite);
    const create = (title: string) =>
      operator(pair.home.url).run<{ id: string }>('write', {
        operation: 'epics.create',
        body: { projectId, statusId: statusIds[0], title },
      });
    const before = operator(pair.home.url);
    const { cursor } = await before.bootstrap(projectId);
    await create('Before the restart');
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    pair.home.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(sessionId, agentId, sessionId, now, now, now);
    const asker = { projectId, agentId, sessionId };
    await promptHook(pair.home.app, asker, 'PreToolUse');
    await requestSecret(pair.home.app, asker);
    const read = await before.drain(projectId, cursor);
    expect(read.groups).toMatchObject([
      { kind: 'epic' },
      { kind: 'native_prompt', steps: [{ code: 'pending' }] },
      { kind: 'vault_request', steps: [{ code: 'pending' }] },
    ]);

    const home = await pair.restartHome();
    const after = operator(home.url);
    const reset = (await after.changes(projectId, { after: read.cursor })) as ProjectChangesReset;
    expect(reset).toMatchObject({ outcome: 'reset', reason: 'restart' });
    for (const baseline of reset.recover) await after.run('read', baseline);
    const { id } = await create('After the restart');
    expect((await after.drain(projectId, reset.cursor)).groups).toMatchObject([
      { ref: id, title: 'After the restart' },
    ]);
    // Both requests ended with the process. The baseline shows that, and no entry claims a reason.
    const kinds = journalEntries(journalOf(home.app), projectId).map(({ kind }) => kind);
    expect(kinds).not.toContain('native_prompt');
    expect(kinds).not.toContain('vault_request');
  } finally {
    await pair.close();
  }
}, 30_000);
