import { randomUUID } from 'node:crypto';
import { createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import type { AnalyticsOpenReviewsDto } from '../analytics/analytics.dto';
import type { SendMessageParams } from '../mcp/dtos/mcp.dto';
import { McpService } from '../mcp/services/mcp.service';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import type { ProjectChangeEntityGroup } from '../project-changes/project-change-groups';
import type {
  ProjectChangesPage,
  ProjectChangesReset,
} from '../project-changes/project-changes-read.service';
import { TranscriptPersistenceListener } from '../session-reader/services/transcript-persistence.listener';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { OperatorMcpService, type ScopedOperatorCaller } from './operator-mcp.service';
import type { OperatorWorkspaceAuthority } from './operator-workspace-policy';

type Review = NonNullable<SendMessageParams['review']>;
type Reply = NonNullable<Review['reply']>;
interface Reviewer {
  name: string;
  id: string;
  sessionId: string;
}

/** Marks text that no entry can hold. */
const PRIVATE = 'PRIVATE-MARKER';

// Layer: the whole app over SQLite. The review tool, the storage transaction, the journal and
// the scoped operator read decide together who gets an entry. The terminal is replaced.
describe('review requests in the project changes', () => {
  let api: ApiTestApp;
  let journal: ProjectChangeJournal;
  let seed: SeededRemoteProject;
  let sender: Reviewer;
  let reviewer: Reviewer;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      // Fixture terminals create no transcript files. Discovery would retry past teardown.
      builder.overrideProvider(TranscriptPersistenceListener).useValue({}),
    );
    journal = api.app.get(ProjectChangeJournal);
  });
  afterAll(() => api.close());

  beforeEach(() => {
    seed = seedRemoteProject(api.sqlite);
    // The fixture reuses one workspace name, which must be unique in an instance.
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(seed.workspaceId);
    sender = online('Lead', seed.leadAgentId);
    reviewer = online('Member', seed.memberAgentId);
    const terminal = api.app.get(TerminalIOService);
    jest.spyOn(terminal, 'checkSession').mockResolvedValue('alive');
    jest
      .spyOn(terminal, 'deliver')
      .mockResolvedValue({ confirmed: true, nonce: 'n', retryCount: 0 });
  });
  afterEach(async () => {
    await api.app.get(SessionsMessagePoolService).flushAll();
    const { generation, floor } = journal.readAfter(seed.projectId, null, 0);
    const { entries } = journal.readAfter(seed.projectId, generation, floor);
    expect(JSON.stringify(entries)).not.toContain(PRIVATE);
    journal.forget(seed.projectId);
    api.sqlite.exec("UPDATE sessions SET status = 'stopped' WHERE status = 'running'");
    jest.restoreAllMocks();
  });

  /** Gives the agent a running session with a terminal, as a launch leaves it. */
  function online(name: string, id: string): Reviewer {
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(sessionId, id, sessionId, now, now, now);
    api.app.get(TerminalSessionRegistry).create(sessionId, sessionId);
    return { name, id, sessionId };
  }
  async function addAgent(name: string, trackId: string | null = null) {
    const { projectId, profileId, configId: providerConfigId } = seed;
    const input = { projectId, profileId, providerConfigId, name, trackId };
    return online(name, (await api.storage.createAgent(input)).id);
  }
  const createTrack = async () =>
    (await api.storage.createTrack(createTrackInput(seed.projectId))).id;
  /** A phase, or a remediation of `remediatesEpicId`. */
  const createPhase = async (remediatesEpicId?: string) =>
    (
      await api.storage.createEpic({
        projectId: seed.projectId,
        statusId: seed.statusIds[0],
        title: `${PRIVATE} title`,
        description: null,
        tags: [],
        data: {},
        kind: remediatesEpicId ? 'remediation' : 'phase',
        remediatesEpicId,
      })
    ).id;
  const moveTo = (trackId: string | null, epicId: string) =>
    api.sqlite.prepare('UPDATE epics SET track_id = ? WHERE id = ?').run(trackId, epicId);

  async function send(from: Reviewer, to: Reviewer, review: Review) {
    return (await api.app.get(McpService).handleToolCall('devchain_send_message', {
      sessionId: from.sessionId,
      message: `${PRIVATE} message`,
      recipientAgentNames: [to.name],
      review,
    })) as { success: boolean; error?: { code: string }; data?: { review: { ref: string } } };
  }
  /** Sends a request and gives its short ref with its row ID. */
  async function request(...epicIds: string[]) {
    const result = await send(sender, reviewer, { request: { epicIds } });
    expect(result).toMatchObject({ success: true });
    const { ref } = result.data!.review;
    return { ref, id: api.storage.getGateRequestByRef(seed.projectId, ref)!.id };
  }
  const reply = (to: string, input: Omit<Reply, 'to'>) =>
    send(reviewer, sender, { reply: { to, ...input } });
  const accepted = async (...args: Parameters<typeof reply>) =>
    expect(await reply(...args)).toMatchObject({ success: true });

  /** An operator read of a caller that is limited to the workspace of the project. */
  async function operatorRead<T>(args: object): Promise<T> {
    const workspaces = { kind: 'selected' as const, workspaceIds: [seed.workspaceId] };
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
    const { isError, content } = await api.app
      .get(OperatorMcpService)
      .callTool('devchain_operations_read', args, caller);
    const { text } = content[0] as { text: string };
    expect({ text, isError }).toEqual({ text, isError: undefined });
    return JSON.parse(text) as T;
  }
  const readChanges = <T>(query: Record<string, string>) =>
    operatorRead<T>({
      operation: 'projects.get-changes',
      params: { id: seed.projectId },
      query,
    });
  const bootstrap = (track = 'all') => readChanges<ProjectChangesReset>({ track });
  /** The review groups after a cursor for one track filter. */
  async function reviewsAfter({ cursor }: ProjectChangesReset, track = 'all') {
    const page = await readChanges<Partial<ProjectChangesPage>>({ after: cursor, track });
    expect(page.hasMore ?? false).toBe(false);
    return (page.groups ?? []).filter(
      (group): group is ProjectChangeEntityGroup => group.kind === 'review_request',
    );
  }
  /** The bootstrap of a reader of each filter, by filter. */
  const bootstrapEach = async (tracks: string[]) =>
    new Map(await Promise.all(tracks.map(async (t) => [t, await bootstrap(t)] as const)));

  it('gives a request and its decision once in one group, also after identical retries', async () => {
    const start = await bootstrap();
    const phase = await createPhase();
    const { ref, id } = await request(phase);
    await request(phase);
    const findings = Array.from({ length: 20 }, (_, i) => `D${i + 1}`);
    const decision = { decision: 'changes_requested' as const, findings };
    await accepted(ref, decision);
    await accepted(ref, decision);

    const step = {
      seq: expect.any(Number),
      requestRef: ref,
      recipients: 1,
      phases: 1,
      phaseIds: [phase],
    };
    expect(await reviewsAfter(start)).toEqual([
      {
        kind: 'review_request',
        ref: id,
        track: 'main',
        steps: [
          { ...step, code: 'requested', agentId: sender.id },
          {
            ...step,
            code: 'decided',
            reason: 'changes_requested',
            agentId: reviewer.id,
          },
        ],
      },
    ]);
  });

  it('gives nothing for a refused request or reply', async () => {
    const { ref } = await request(await createPhase());
    await accepted(ref, { decision: 'changes_requested', findings: ['D1'] });
    const start = await bootstrap();

    expect(await reply(ref, { decision: 'approved' })).toMatchObject({
      error: { code: 'REVIEW_ALREADY_ANSWERED' },
    });
    expect(await send(sender, reviewer, { request: { epicIds: [randomUUID()] } })).toMatchObject({
      error: { code: 'EPIC_NOT_FOUND' },
    });
    expect(await reviewsAfter(start)).toEqual([]);
  });

  it('gives a decision once to the readers of each track that holds a phase', async () => {
    const [track, other] = [
      await createTrack(),
      (await api.storage.createTrack(createTrackInput(seed.projectId, 'other'))).id,
    ];
    const [p, q] = [await createPhase(), await createPhase()];
    const { ref, id } = await request(p, q);
    moveTo(track, p);
    const starts = await bootstrapEach(['main', track, 'all', other]);
    await accepted(ref, { decision: 'approved' });

    const decided = [{ ref: id, steps: [{ code: 'decided', reason: 'approved', phases: 2 }] }];
    for (const filter of ['main', track, 'all'])
      expect(await reviewsAfter(starts.get(filter)!, filter)).toMatchObject(decided);
    expect(await reviewsAfter(starts.get(other)!, other)).toEqual([]);
  });

  it('follows a live remediation whose original phase was deleted', async () => {
    const track = await createTrack();
    const original = await createPhase();
    const fix = await createPhase(original);
    await api.storage.deleteEpic(original);
    const { ref, id } = await request(fix);
    moveTo(track, fix);
    const starts = await bootstrapEach(['main', track]);
    await accepted(ref, { decision: 'approved' });

    for (const [filter, start] of starts) {
      expect(await reviewsAfter(start, filter)).toMatchObject([
        { ref: id, track: 'main', steps: [{ code: 'decided', phaseIds: [original] }] },
      ]);
    }
  });

  it('keeps the track of the request when an agent of another track replies', async () => {
    const track = await createTrack();
    const { id: requestId } = await request(await createPhase());
    const { id: agentId } = await addAgent('Track agent', track);
    const starts = await bootstrapEach(['main', track]);
    // The tool invites only agents of the sender's track, so this writes the reply itself.
    await api.storage.runInSyncTransaction(() =>
      api.storage.appendGateReplyInTransaction({
        projectId: seed.projectId,
        requestId,
        agentId,
        decision: 'approved',
      }),
    );
    expect(await reviewsAfter(starts.get('main')!, 'main')).toMatchObject([
      { track: 'main', steps: [{ code: 'decided', agentId }] },
    ]);
    expect(await reviewsAfter(starts.get(track)!, track)).toEqual([]);
  });

  it('recovers an old open request for each filter, and from Main for a removed track', async () => {
    const track = await createTrack();
    const [p, q] = [await createPhase(), await createPhase()];
    const { id } = await request(p, q);
    moveTo(track, p);
    const recovered = async (filter: string) => {
      const { recover } = await bootstrap(filter);
      const reads = recover.filter(({ operation }) => operation.startsWith('analytics.'));
      expect(reads).toHaveLength(1);
      expect(reads[0].operation).toBe('analytics.list-open-reviews');
      const { items } = await operatorRead<AnalyticsOpenReviewsDto>(reads[0]);
      return [reads[0].query, items.map(({ requestId, epicIds }) => [requestId, epicIds])];
    };
    const { projectId } = seed;
    const both = expect.arrayContaining([p, q]);
    expect(await recovered('all')).toEqual([{ projectId, track: 'all' }, [[id, both]]]);
    expect(await recovered(track)).toEqual([{ projectId, track }, [[id, [p]]]]);

    await api.storage.updateTrack(track, { status: 'removing' });
    await api.storage.runInSyncTransaction(() => api.storage.deleteTrackStackInTransaction(track));
    expect(await recovered(track)).toEqual([{ projectId, track: 'main' }, [[id, both]]]);
  });
});
