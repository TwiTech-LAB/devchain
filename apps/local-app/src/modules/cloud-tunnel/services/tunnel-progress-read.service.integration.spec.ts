import { QuestionAnswerService } from '../../hooks/services/question-answer.service';
import { createHash, randomUUID } from 'node:crypto';
import {
  createOperatorProgressPolicy,
  operatorProgressProof,
  type ProgressRead,
} from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createTrackInput } from '../../../../test/factories/track';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import type { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { QuestionsService } from '../../questions/questions.service';
import * as hostApiKey from '../../remotes/host-api-key';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import { operatorPublicSettingsRevision } from '../../remotes/host/host-operator-public-settings-revision';
import { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import { SettingsService } from '../../settings/services/settings.service';
import { writeAbandonedProjects } from '../../storage/local/helpers/host-abandoned-projects';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import type { TunnelKeypairService } from './tunnel-keypair.service';
import { TunnelProgressReadService } from './tunnel-progress-read.service';

// Migrated SQLite and the hook store exercise ownership filtering and live counts together.
describe('TunnelProgressReadService', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let reader: TunnelProgressReadService;
  let host: HostOperatorPublicSettingsService;
  let tunnel: OperatorMcpTunnelStatus;
  let rows: SessionRowStore;
  let questions: PendingAskUserQuestionService;
  let terminals: TerminalSessionRegistry;
  let claimed: boolean;
  const remoteId = randomUUID();
  const instanceId = randomUUID();
  const homeInstanceId = randomUUID();
  const baseVersion = 'a'.repeat(64);
  const allowlist = ['192.0.2.0/24'];
  const common = {
    type: 'operator_progress_read',
    v: 2,
    clientIp: '::ffff:192.0.2.9',
    homeInstanceId,
    baseVersion,
  } as const;
  const request = () => ({ ...common, id: randomUUID(), expiresAt: Date.now() + 10000 });
  const read = async (input: ProgressRead) => (await reader.handle(input, () => true)).result;
  const digest = (...ids: string[]) =>
    createHash('sha256').update(JSON.stringify(ids.sort())).digest('hex');
  const create = (isTemplate = false) =>
    storage.createProject({
      name: 'Twin',
      rootPath: '/projects/' + randomUUID(),
      description: null,
      isTemplate,
    });

  beforeEach(async () => {
    claimed = true;
    jest.spyOn(hostApiKey, 'isClaimedHost').mockImplementation(() => claimed);
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    rows = new SessionRowStore(database.db);
    questions = new PendingAskUserQuestionService(rows);
    terminals = new TerminalSessionRegistry();
    const settings = new SettingsService(database.db, new EventEmitter2());
    await settings.updateOperatorMcpSettings((s) => ({
      ...s,
      publicEnabled: true,
      publicAllowlist: allowlist,
    }));
    tunnel = new OperatorMcpTunnelStatus();
    host = new HostOperatorPublicSettingsService(
      settings,
      { getInstanceId: () => instanceId } as TunnelKeypairService,
      { getStatus: () => ({ connected: true }) } as CloudSessionManagerService,
      {} as E2eeKeypairService,
    );
    const waiting = new QuestionsService(
      storage,
      {} as never,
      { getActiveSessionForAgent: (id: string) => rows.getActiveSessionForAgent(id) } as never,
      terminals,
      questions,
      {} as never,
      new ProjectChangeJournal(),
      new QuestionAnswerService(questions),
    );
    reader = new TunnelProgressReadService(
      storage,
      new ActiveSessionLookup(rows),
      waiting,
      new OperatorMcpAccessService(settings, tunnel),
      tunnel,
      host,
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    database.sqlite.close();
  });

  async function assign(projectIds: string[]) {
    const assignment = { remoteId, instanceId, projectIds: [...projectIds].sort() };
    const policy = createOperatorProgressPolicy({
      v: 2,
      homeInstanceId,
      baseVersion,
      allowlist,
      assignments: [assignment],
    });
    const settings = {
      publicEnabled: true,
      tokenAccessEnabled: false,
      linkHash: null,
      version: baseVersion,
      allowlist,
      remoteId,
      confirmDestructive: true,
      name: 'VM',
    };
    const revision = operatorPublicSettingsRevision(settings);
    const proof = operatorProgressProof(policy, assignment);
    await host.accept({
      settings,
      revision,
      progress: {
        ...assignment,
        ...proof,
        baseVersion,
        baseRevision: revision,
        confirmedAt: new Date().toISOString(),
      },
    });
    return { ...request(), ...proof, instanceId };
  }

  it('keeps mirrored names separate and never reports a remote zero on Home', async () => {
    claimed = false;
    const local = await create();
    const mirror = await create();
    const remote = await storage.createRemote({
      name: 'VM',
      kind: 'address',
      baseUrl: 'https://vm.example',
    });
    await storage.createRemoteProjectBinding({ projectId: mirror.id, remoteId: remote.id });
    await storage.updateRemoteProjectBinding(mirror.id, { state: 'remote' });
    const policy = createOperatorProgressPolicy({
      v: 2,
      homeInstanceId,
      baseVersion,
      allowlist,
      assignments: [],
    });
    jest
      .spyOn(tunnel, 'getAcceptedProgress')
      .mockReturnValue({ policy, confirmedAt: new Date().toISOString() });
    const page = {
      ...request(),
      revision: policy.revision,
      op: 'home-page' as const,
      offset: 0,
      limit: 2,
    };
    const items = [
      { projectId: local.id, name: 'Twin', remoteId: null, waitingQuestions: 0 },
      { projectId: mirror.id, name: 'Twin', remoteId: remote.id, waitingQuestions: null },
    ].sort((a, b) => a.projectId.localeCompare(b.projectId));
    const roster = digest(local.id, mirror.id);
    expect(await read(page)).toEqual({
      op: 'home-page',
      asOf: expect.any(String),
      total: 2,
      roster,
      items,
    });
    expect(await read({ ...page, offset: 1, limit: 1 })).toMatchObject({
      total: 2,
      roster,
      items: items.slice(1),
    });
    await storage.updateProject(local.id, { name: 'Renamed' });
    expect(await read(page)).toMatchObject({ roster });
    await storage.updateProject(local.id, { isTemplate: true });
    expect(await read(page)).toMatchObject({ total: 1, roster: digest(mirror.id) });
    await storage.deleteProject(local.id);
    const replacement = await create();
    expect(await read(page)).toMatchObject({ total: 2, roster: digest(mirror.id, replacement.id) });
    const pending = reader.handle(page, () => true);
    claimed = true;
    expect((await pending).result).toEqual({ op: 'error', code: 'forbidden' });
  });

  it('uses only current assignments for totals, slices and selected live counts', async () => {
    const empty = await assign([]);
    const waiting = await create();
    const zero = await create();
    const moved = await create();
    const template = await create(true);
    const missing = randomUUID();
    expect(await read({ ...empty, op: 'vm-total' })).toEqual({
      op: 'vm-total',
      total: 0,
      roster: digest(),
    });
    const ids = [waiting.id, zero.id, template.id, missing];
    const vm = await assign(ids);
    const total = { ...vm, op: 'vm-total' as const };
    const roster = digest(waiting.id, zero.id);
    expect(await read(total)).toEqual({ op: 'vm-total', total: 2, roster });
    expect(
      await storage.listProgressProjects({ projectIds: ids, countOnly: true, limit: 0 }),
    ).toEqual({ items: [], total: 2, limit: 0, offset: 0, roster });
    const { id: providerId } = await storage.createProvider({ name: 'claude' });
    const { id: profileId } = await storage.createAgentProfile({
      projectId: waiting.id,
      name: 'Agent',
    });
    const { id: providerConfigId } = await storage.createProfileProviderConfig({
      profileId,
      providerId,
      name: 'Default',
      options: null,
      env: null,
    });
    const { id: agentId } = await storage.createAgent({
      name: 'Agent',
      profileId,
      providerConfigId,
      projectId: waiting.id,
    });
    const sessionId = randomUUID();
    await rows.insertSession({
      sessionId,
      agentId,
      epicId: null,
      tmuxSessionName: 'agent',
      providerName: 'claude',
      now: new Date().toISOString(),
      admit: () => undefined,
    });
    terminals.create(sessionId, 'agent');
    questions.set({
      projectId: waiting.id,
      sessionId,
      agentId,
      claudeSessionId: 'claude',
      toolUseId: 'ask',
      questions: [],
      now: Date.now(),
    });
    // A second prompt of the same agent counts, and a question of a track agent does not.
    const prompt = questions.requestPermission({
      sessionId,
      subagent: { id: 'sub-1', type: 'Explore' },
      tool: 'Bash',
    })!;
    questions.openPermission(sessionId, prompt.requestId);
    const track = await storage.createTrack(createTrackInput(waiting.id, 'inbox'));
    const copy = storage.runInSyncTransaction(() =>
      storage.createAgentInTransaction({
        projectId: waiting.id,
        trackId: track.id,
        name: 'Agent',
        profileId,
        providerConfigId,
      }),
    );
    const trackSessionId = randomUUID();
    await rows.insertSession({
      sessionId: trackSessionId,
      agentId: (await copy).id,
      epicId: null,
      tmuxSessionName: 'copy',
      providerName: 'claude',
      now: new Date().toISOString(),
      admit: () => undefined,
    });
    terminals.create(trackSessionId, 'copy');
    questions.set({
      projectId: waiting.id,
      sessionId: trackSessionId,
      agentId: (await copy).id,
      claudeSessionId: 'claude-copy',
      toolUseId: 'ask-copy',
      questions: [],
      now: Date.now(),
    });
    const items = [
      { projectId: waiting.id, waitingQuestions: 2 },
      { projectId: zero.id, waitingQuestions: 0 },
    ].sort((a, b) => a.projectId.localeCompare(b.projectId));
    const counts = { ...vm, op: 'vm-counts' as const, projectIds: ids };
    const batch = jest.spyOn(rows, 'listRunningMainSessions');
    expect(await read(counts)).toEqual({ op: 'vm-counts', asOf: expect.any(String), items });
    expect(batch.mock.calls).toEqual([[items.map((item) => item.projectId)]]);
    for (const offset of [0, 1, 2]) {
      expect(await read({ ...vm, op: 'vm-page', offset, limit: 1 })).toEqual({
        op: 'vm-page',
        asOf: expect.any(String),
        total: 2,
        roster,
        items: items.slice(offset, offset + 1).map((item) => ({ ...item, name: 'Twin' })),
      });
    }
    questions.clearBySession(sessionId);
    expect(await read(total)).toEqual({ op: 'vm-total', total: 2, roster });
    expect(await read({ ...counts, projectIds: [waiting.id] })).toMatchObject({
      items: [{ projectId: waiting.id, waitingQuestions: 0 }],
    });
    expect(await read({ ...counts, projectIds: [zero.id, moved.id] })).toEqual({
      op: 'error',
      code: 'forbidden',
    });
    expect(await read({ ...total, clientIp: '203.0.113.1' })).toEqual({
      op: 'error',
      code: 'forbidden',
    });
    for (const mismatch of [
      { remoteId: randomUUID() },
      { instanceId: randomUUID() },
      { homeInstanceId: randomUUID() },
      { digest: 'f'.repeat(64) },
    ]) {
      expect(await read({ ...total, ...mismatch })).toEqual({ op: 'error', code: 'stale' });
    }
    const next = await assign([zero.id]);
    expect(await read(total)).toEqual({ op: 'error', code: 'stale' });
    expect(await read({ ...next, op: 'vm-total' })).toEqual({
      op: 'vm-total',
      total: 1,
      roster: digest(zero.id),
    });
    writeAbandonedProjects(database.sqlite, [zero.id]);
    expect(await read({ ...next, op: 'vm-total' })).toEqual({ op: 'error', code: 'stale' });
    expect(
      await storage.listProgressProjects({ projectIds: [zero.id], countOnly: true }),
    ).toMatchObject({ items: [], total: 0, roster: digest() });
  });
});
