import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import { createProjectWriteGateStub } from '../../../storage/write-gate/testing/project-write-gate.stub';
import { TeamsStore } from '../../../teams/storage/teams.store';
import { AgentLifecycleService } from '../../../teams/services/agent-lifecycle.service';
import { TeamsService } from '../../../teams/services/teams.service';
import { resolveFamilyAgentTargets } from '../../../subscribers/actions/family-agent-targets';
import { EpicsService } from '../../../epics/services/epics.service';
import { EpicRelationsService } from '../../../epics/services/epic-relations.service';
import { ManagedProjectionLock } from '../../../external-integrations/subscribers/managed-projection-lock';
import { MobileChatRpcService } from '../../../cloud-tunnel/services/mobile-chat-rpc.service';
import { handleListAgents, handleGetAgentByName } from './agent-tools';
import { handleSendMessage } from './chat-tools';
import {
  handleAddEpicComment,
  handleCreateEpic,
  handleDeleteEpic,
  handleDeleteEpicRelation,
  handleGetEpicById,
  handleListAssignedEpicsTasks,
  handleListEpicRelationCandidates,
  handleListEpicRelations,
  handleListEpics,
  handleSetEpicRelation,
  handleUpdateEpic,
} from './epic-tools';
import {
  handleDevchainTeam,
  handleTeamsCreateAgent,
  handleTeamsDeleteAgent,
  handleTeamsList,
  handleTeamsMembersList,
} from './teams-tools';
import { createTrackInput } from '../../../../../test/factories/track';

/**
 * Real SQLite, storage, team store and service, epic service and mobile RPC service: the filter
 * lives in SQL, so only a real database shows that a disabled agent is hidden from agent-facing
 * tools and still found by the complete default read. Delivery and sessions are fakes.
 */
describe('Disabled agents in agent-facing MCP tools', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let teamsService: TeamsService;
  let projectId: string;
  let profileId: string;
  let configId: string;
  let teamId: string;
  let lead: { id: string; name: string };
  let alice: { id: string; name: string };
  let bob: { id: string; name: string };
  let carol: { id: string; name: string };
  let deliverAgentMessage: jest.Mock;
  let epicsService: EpicsService;
  let openStatusId: string;
  let autoCleanStatusId: string;

  const sessionContext = (agent = lead, trackId: string | null = null) => ({
    success: true,
    data: {
      type: 'agent',
      session: { id: 'sess-1', agentId: agent.id, status: 'active', startedAt: '' },
      agent: { id: agent.id, name: agent.name, projectId, trackId },
      project: { id: projectId, name: 'Test Project', rootPath: '/tmp/test' },
    },
  });
  const resolveSessionContext = jest.fn(async () => sessionContext());

  function seedAgent(name: string, disabled = false): { id: string; name: string } {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, disabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, profileId, configId, name, disabled ? 1 : 0, now, now);
    return { id, name };
  }

  const names = (rows: Array<{ agentName?: string; name?: string }>) =>
    rows.map((row) => row.agentName ?? row.name);

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite);
    storage = new LocalStorageService(db);
    deliverAgentMessage = jest.fn(async (descriptors: Array<{ agentId: string }>) => ({
      status: 'queued',
      results: descriptors.map((d) => ({ agentId: d.agentId, status: 'queued' })),
    }));
    const teamsStore = new TeamsStore(db);
    teamsService = new TeamsService(
      teamsStore,
      storage,
      {} as never,
      createProjectWriteGateStub() as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new AgentLifecycleService(storage, teamsStore, { publish: jest.fn() } as never),
    );

    projectId = randomUUID();
    const providerId = randomUUID();
    profileId = randomUUID();
    configId = randomUUID();
    teamId = randomUUID();
    const now = new Date().toISOString();
    sqlite.exec(`
      INSERT INTO projects (id, name, description, root_path, created_at, updated_at)
      VALUES ('${projectId}', 'Test Project', NULL, '/tmp/test', '${now}', '${now}');
      INSERT INTO providers (id, name, created_at, updated_at)
      VALUES ('${providerId}', 'test-provider', '${now}', '${now}');
      INSERT INTO agent_profiles (id, project_id, name, created_at, updated_at)
      VALUES ('${profileId}', '${projectId}', 'Test Profile', '${now}', '${now}');
      INSERT INTO profile_provider_configs (id, profile_id, provider_id, name, position, created_at, updated_at)
      VALUES ('${configId}', '${profileId}', '${providerId}', 'default', 0, '${now}', '${now}');
    `);

    lead = seedAgent('Lead');
    alice = seedAgent('Alice');
    bob = seedAgent('Bob', true);
    carol = seedAgent('Carol');
    sqlite
      .prepare(
        `INSERT INTO teams (id, project_id, name, team_lead_agent_id, max_members, created_at, updated_at)
         VALUES (?, ?, 'Builders', ?, 3, ?, ?)`,
      )
      .run(teamId, projectId, lead.id, now, now);
    for (const member of [lead, alice, bob, carol]) {
      sqlite
        .prepare('INSERT INTO team_members (team_id, agent_id, created_at) VALUES (?, ?, ?)')
        .run(teamId, member.id, now);
    }

    openStatusId = randomUUID();
    autoCleanStatusId = randomUUID();
    const insertStatus = sqlite.prepare(
      `INSERT INTO statuses (id, project_id, label, color, position, created_at, updated_at)
       VALUES (?, ?, ?, '#000', ?, ?, ?)`,
    );
    insertStatus.run(openStatusId, projectId, 'New', 0, now, now);
    insertStatus.run(autoCleanStatusId, projectId, 'Archived', 1, now, now);
    epicsService = new EpicsService(
      storage,
      {
        publish: jest.fn().mockResolvedValue('event-id'),
        publishHint: jest.fn(),
        prepareCommitted: jest.fn((name: string, payload: unknown) => ({
          id: randomUUID(),
          name,
          payload,
          requestId: null,
          publishedAt: now,
        })),
        emitCommitted: jest.fn(),
      } as never,
      { getAutoCleanStatusIds: () => [autoCleanStatusId] } as never,
      { emit: jest.fn() } as never,
      createProjectWriteGateStub() as never,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
  });

  const epicCount = () =>
    (sqlite.prepare('SELECT COUNT(*) AS count FROM epics').get() as { count: number }).count;
  const storedAssignee = (epicId: string) =>
    (sqlite.prepare('SELECT agent_id FROM epics WHERE id = ?').get(epicId) as { agent_id: string })
      .agent_id;

  afterEach(() => {
    sqlite.close();
  });

  const agentCtx = () =>
    ({
      storage,
      sessionsService: { getAgentPresence: jest.fn().mockResolvedValue(new Map()) },
      terminalIO: { listAllSessionNames: jest.fn().mockResolvedValue(new Set()) },
      instructionsResolver: {},
      teamsService,
      defaultInlineMaxBytes: 1000,
      resolveSessionContext,
    }) as never;
  const teamsCtx = () => ({ storage, teamsService, resolveSessionContext }) as never;
  const chatCtx = () =>
    ({
      storage,
      teamsService,
      agentMessageDelivery: { deliverAgentMessage, deliver: jest.fn() },
      settingsService: { getMessagePoolConfigForProject: () => ({ delayMs: 0 }) },
      projectCommunicationService: {},
      resolveSessionContext,
    }) as never;
  const epicCtx = () =>
    ({
      storage,
      epicsService,
      resolveSessionContext,
    }) as never;

  it('routes track chat, lookups, and team creation within the caller’s track', async () => {
    const track = await storage.createTrack(
      createTrackInput(projectId, 'feature', { name: 'Feature' }),
    );
    const agentFields = { projectId, profileId, providerConfigId: configId, trackId: track.id };
    const trackLead = await storage.createAgent({ ...agentFields, name: lead.name });
    const trackAlice = await storage.createAgent({ ...agentFields, name: alice.name });
    const team = await teamsService.createTeam({
      projectId,
      trackId: track.id,
      name: 'Builders',
      teamLeadAgentId: trackLead.id,
      memberAgentIds: [trackLead.id, trackAlice.id],
      allowTeamLeadCreateAgents: true,
      profileIds: [profileId],
      profileConfigSelections: [{ profileId, configIds: [configId] }],
    });
    await expect(
      teamsService.updateTeam(team.id, { memberAgentIds: [trackLead.id, alice.id] }),
    ).rejects.toThrow('different track');
    const asTrackLead = () =>
      resolveSessionContext.mockResolvedValueOnce(sessionContext(trackLead, track.id));

    asTrackLead();
    const agents = await handleListAgents(agentCtx(), { sessionId: 's' });
    expect(agents.data).toMatchObject({
      agents: [
        { id: trackAlice.id, name: alice.name },
        { id: trackLead.id, name: lead.name },
      ],
    });
    asTrackLead();
    const teams = await handleTeamsList(teamsCtx(), { sessionId: 's' });
    expect(teams.data).toMatchObject({ teams: [{ id: team.id, name: 'Builders' }] });
    asTrackLead();
    await expect(
      handleTeamsMembersList(teamsCtx(), { sessionId: 's', teamId }),
    ).resolves.toMatchObject({
      success: false,
      error: { code: 'TEAM_NOT_FOUND' },
    });

    asTrackLead();
    await expect(
      handleSendMessage(chatCtx(), {
        sessionId: 's',
        message: 'hi',
        recipientAgentNames: [alice.name],
      }),
    ).resolves.toMatchObject({ success: true });
    expect(deliverAgentMessage).toHaveBeenCalledWith(
      [expect.objectContaining({ agentId: trackAlice.id })],
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );

    asTrackLead();
    const created = await handleTeamsCreateAgent(teamsCtx(), {
      sessionId: 's',
      configName: 'default',
      name: carol.name,
      teamName: 'Builders',
    });
    const newAgent = await storage.getAgentByName(projectId, carol.name, { trackId: track.id });
    expect(created).toMatchObject({ success: true, data: { agentId: newAgent.id } });
    await storage.updateTrack(track.id, { ownerAgentId: trackAlice.id });
    asTrackLead();
    await expect(
      handleTeamsDeleteAgent(teamsCtx(), {
        sessionId: 's',
        name: alice.name,
        teamName: 'Builders',
      }),
    ).resolves.toMatchObject({ success: false, error: { code: 'AGENT_IS_TRACK_OWNER' } });
  });

  describe('rosters and lookups', () => {
    it('hides the disabled member from every roster tool', async () => {
      const list = await handleListAgents(agentCtx(), { sessionId: 's' });
      expect(names((list.data as { agents: never[] }).agents)).not.toContain('Bob');

      const members = await handleTeamsMembersList(teamsCtx(), { sessionId: 's' });
      const memberNames = names(
        (members.data as { teams: Array<{ members: never[] }> }).teams[0].members,
      );
      expect(memberNames.sort()).toEqual(['Alice', 'Carol', 'Lead']);

      const team = await handleDevchainTeam(teamsCtx(), { sessionId: 's' });
      expect(names((team.data as { members: never[] }).members)).not.toContain('Bob');

      const teams = await handleTeamsList(teamsCtx(), { sessionId: 's' });
      expect((teams.data as { teams: Array<{ memberCount: number }> }).teams[0].memberCount).toBe(
        3,
      );
    });

    it('answers a lookup of the disabled name like an unknown name', async () => {
      const disabled = await handleGetAgentByName(agentCtx(), { sessionId: 's', name: 'Bob' });
      const unknown = await handleGetAgentByName(agentCtx(), { sessionId: 's', name: 'Nobody' });

      expect(disabled.success).toBe(false);
      expect(disabled.error?.code).toBe('AGENT_NOT_FOUND');
      expect(disabled.error?.data).toEqual(unknown.error?.data);
      expect(disabled.error?.data).toEqual({ availableNames: ['Lead', 'Alice', 'Carol'] });
    });

    it('refuses to create an agent with the name of a disabled agent', async () => {
      sqlite.prepare('UPDATE teams SET allow_team_lead_create_agents = 1 WHERE id = ?').run(teamId);
      sqlite
        .prepare('INSERT INTO team_profiles (team_id, profile_id, created_at) VALUES (?, ?, ?)')
        .run(teamId, profileId, new Date().toISOString());
      const agentRows = () =>
        (sqlite.prepare('SELECT COUNT(*) AS count FROM agents').get() as { count: number }).count;
      const before = agentRows();

      const result = await handleTeamsCreateAgent(teamsCtx(), {
        sessionId: 's',
        name: 'bob',
        configName: 'default',
      });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('AGENT_NAME_EXISTS');
      expect(agentRows()).toBe(before);
    });
  });

  describe('devchain_send_message', () => {
    it('answers recipient-not-found for the disabled name', async () => {
      const result = await handleSendMessage(chatCtx(), {
        sessionId: 's',
        message: 'hi',
        recipientAgentNames: ['Bob'],
      });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('RECIPIENT_NOT_FOUND');
      expect(result.error?.message).not.toContain('Bob,');
      expect(deliverAgentMessage).not.toHaveBeenCalled();
    });

    it('skips the disabled member in a team fan-out and delivers to the others', async () => {
      // The sender is the lead, so the fan-out goes to the members.
      const result = await handleSendMessage(chatCtx(), {
        sessionId: 's',
        message: 'hi',
        teamName: 'Builders',
      });

      expect(result.error).toBeUndefined();
      const descriptors = deliverAgentMessage.mock.calls[0][0] as Array<{ agentName: string }>;
      expect(descriptors.map((d) => d.agentName).sort()).toEqual(['Alice', 'Carol']);
    });
  });

  describe('epic tools', () => {
    describe('track boundaries', () => {
      async function seedTrack(slug: string) {
        return storage.createTrack(createTrackInput(projectId, slug));
      }

      async function fixture() {
        const track = await seedTrack('feature');
        const other = await seedTrack('other');
        const trackAgent = await storage.createAgent({
          projectId,
          profileId,
          providerConfigId: configId,
          trackId: track.id,
          name: alice.name,
        });
        const main = await storage.createEpicForProject(projectId, {
          title: 'Main',
          agentId: alice.id,
        });
        const own = await storage.createEpicForProject(projectId, {
          title: 'Feature',
          trackId: track.id,
          agentId: trackAgent.id,
        });
        const outside = await storage.createEpicForProject(projectId, {
          title: 'Other',
          trackId: other.id,
        });
        const ctx: Parameters<typeof handleCreateEpic>[0] = {
          storage,
          epicsService,
          externalTaskResolver: {} as never,
          admitExternalTasks: () => false,
          epicRelationsService: new EpicRelationsService(storage, {
            publishHint: jest.fn(),
          } as never),
          resolveSessionContext: async (id: string) =>
            id === 'track' ? sessionContext(trackAgent, track.id) : sessionContext(lead),
        };
        return { track, trackAgent, own, main, outside, ctx };
      }

      it('creates and lists only the caller track, including its assigned and nested epics', async () => {
        const { track, trackAgent, own, main, outside, ctx } = await fixture();
        const child = await handleCreateEpic(ctx, {
          sessionId: 'track',
          title: 'Feature child',
          parentId: own.id,
          agentName: alice.name,
        });
        expect(child.success).toBe(true);
        const childId = (child.data as { id: string }).id;
        expect(await storage.getEpic(childId)).toMatchObject({
          trackId: track.id,
          agentId: trackAgent.id,
        });
        await expect(
          handleCreateEpic(ctx, {
            sessionId: 'track',
            title: 'Feature root',
            agentName: alice.name,
          }),
        ).resolves.toMatchObject({ success: true });
        await expect(
          handleCreateEpic(ctx, {
            sessionId: 'track',
            title: 'Wrong parent',
            parentId: main.id,
          }),
        ).resolves.toMatchObject({ success: false });
        await expect(
          handleUpdateEpic(ctx, {
            sessionId: 'track',
            id: childId,
            version: 1,
            parentId: main.id,
          }),
        ).resolves.toMatchObject({ success: false, error: { code: 'PARENT_INVALID' } });
        await expect(
          handleUpdateEpic(ctx, {
            sessionId: 'track',
            id: childId,
            version: 1,
            assignment: { agentName: carol.name },
          }),
        ).resolves.toMatchObject({ success: false, error: { code: 'AGENT_NOT_FOUND' } });
        const listed = await handleListEpics(ctx, { sessionId: 'track' });
        const assigned = await handleListAssignedEpicsTasks(ctx, {
          sessionId: 'track',
          agentName: alice.name,
        });
        expect(listed).toMatchObject({ success: true, data: { total: 2 } });
        expect(assigned).toMatchObject({ success: true, data: { total: 3 } });
        for (const result of [listed, assigned]) {
          const payload = JSON.stringify(result.data);
          expect(payload).toContain(own.id);
          expect(payload).toContain(childId);
          expect(payload).not.toContain(main.id);
          expect(payload).not.toContain(outside.id);
        }
      });

      // Queue a real transfer after the handler has resolved the Main epic but before the write.
      it.each(['delete', 'update', 'guest comment'])(
        'rejects an in-flight Main %s after a move',
        async (operation) => {
          const { track, main, ctx } = await fixture();
          const move = () =>
            epicsService.transferEpicGroup({
              parentId: main.id,
              targetTrackId: track.id,
              updates: [{ id: main.id, version: main.version, agentId: null }],
            });
          if (operation === 'delete') {
            const remove = storage.deleteEpic.bind(storage);
            jest.spyOn(storage, 'deleteEpic').mockImplementationOnce(async (...args) => {
              await move();
              return remove(...args);
            });
            await expect(
              handleDeleteEpic(ctx, { sessionId: 'main', id: main.id }),
            ).resolves.toMatchObject({
              success: false,
              error: { code: 'EPIC_NOT_FOUND' },
            });
          } else if (operation === 'update') {
            const update = storage.updateEpic.bind(storage);
            jest.spyOn(storage, 'updateEpic').mockImplementationOnce(async (...args) => {
              await move();
              return update(...args);
            });
            // A matching version isolates the transaction's track check from optimistic locking.
            await expect(
              handleUpdateEpic(ctx, {
                sessionId: 'main',
                id: main.id,
                version: main.version + 1,
                title: 'Stale',
              }),
            ).resolves.toMatchObject({ success: false, error: { code: 'EPIC_NOT_FOUND' } });
          } else {
            const guest = await storage.createGuest(
              {
                projectId,
                name: 'Visitor',
                description: null,
                tmuxSessionId: 'guest',
                lastSeenAt: new Date().toISOString(),
              },
              '123 $0 1700000000',
            );
            const guestCtx = {
              ...ctx,
              resolveSessionContext: async () => ({
                success: true,
                data: { type: 'guest', guest, project: sessionContext().data.project },
              }),
            };
            const create = storage.createEpicComment.bind(storage);
            jest.spyOn(storage, 'createEpicComment').mockImplementationOnce(async (...args) => {
              await move();
              return create(...args);
            });
            await expect(
              handleAddEpicComment(guestCtx, {
                sessionId: 'guest',
                epicId: main.id,
                content: 'Stale',
              }),
            ).resolves.toMatchObject({ success: false, error: { code: 'EPIC_NOT_FOUND' } });
          }
          expect(await storage.getEpic(main.id)).toMatchObject({
            title: main.title,
            trackId: track.id,
            version: main.version + 1,
          });
          expect(await storage.listEpicComments(main.id)).toMatchObject({ total: 0 });
          expect(sqlite.prepare('SELECT name FROM events').pluck().all()).toEqual(['epic.updated']);
          await expect(
            handleDeleteEpic(ctx, { sessionId: 'track', id: main.id }),
          ).resolves.toMatchObject({ success: true });
        },
      );

      it('refuses full IDs and prefixes outside both Main and track sessions', async () => {
        const { own, main, outside, ctx } = await fixture();
        for (const [sessionId, target] of [
          ['track', main],
          ['track', outside],
          ['main', own],
        ] as const) {
          for (const id of [target.id, target.id.slice(0, 8)]) {
            const responses = await Promise.all([
              handleGetEpicById(ctx, { sessionId, id }),
              handleUpdateEpic(ctx, { sessionId, id, version: target.version, title: 'Blocked' }),
              handleAddEpicComment(ctx, { sessionId, epicId: id, content: 'Blocked' }),
              handleDeleteEpic(ctx, { sessionId, id }),
              handleListEpicRelations(ctx, { sessionId, epicId: id }),
              handleListEpicRelationCandidates(ctx, { sessionId, epicId: id }),
            ]);
            for (const response of responses) {
              expect(response).toMatchObject({ success: false, error: { code: 'EPIC_NOT_FOUND' } });
            }
          }
        }
        expect(await storage.getEpic(own.id)).toEqual(own);
      });

      it('hides and refuses cross-track relation targets while preserving human relations', async () => {
        const { track, own, main, outside, ctx } = await fixture();
        const peer = await storage.createEpicForProject(projectId, {
          title: 'Track peer',
          trackId: track.id,
        });
        await expect(
          handleSetEpicRelation(ctx, {
            sessionId: 'track',
            epicId: own.id,
            relatedEpicId: peer.id.slice(0, 8),
            relation: 'blocks',
          }),
        ).resolves.toMatchObject({ success: true });
        await storage.setEpicRelation({ epicId: own.id, relatedEpicId: main.id, type: 'blocks' });
        await expect(
          handleListEpicRelations(ctx, { sessionId: 'track', epicId: own.id }),
        ).resolves.toMatchObject({
          success: true,
          data: { items: [{ relatedEpic: { id: peer.id } }], total: 1 },
        });
        await expect(
          handleListEpicRelationCandidates(ctx, { sessionId: 'track', epicId: own.id }),
        ).resolves.toMatchObject({ success: true, data: { items: [], total: 0 } });
        for (const [sessionId, focal, target] of [
          ['track', own, main],
          ['track', own, outside],
          ['main', main, own],
        ] as const) {
          for (const relatedEpicId of [target.id, target.id.slice(0, 8)]) {
            await expect(
              handleSetEpicRelation(ctx, {
                sessionId,
                epicId: focal.id,
                relatedEpicId,
                relation: 'blocks',
              }),
            ).resolves.toMatchObject({ success: false, error: { code: 'RELATED_EPIC_NOT_FOUND' } });
            await expect(
              handleDeleteEpicRelation(ctx, { sessionId, epicId: focal.id, relatedEpicId }),
            ).resolves.toMatchObject({ success: false, error: { code: 'RELATED_EPIC_NOT_FOUND' } });
          }
        }
        await expect(
          handleCreateEpic(ctx, {
            sessionId: 'track',
            title: 'Relation create',
            relation: { relatedEpicId: main.id, relation: 'blocks' },
          }),
        ).resolves.toMatchObject({ success: false, error: { code: 'RELATED_EPIC_NOT_FOUND' } });
        expect(await storage.listEpicRelations(own.id)).toMatchObject({ total: 2 });
        const summaries = await storage.summarizeEpicRelationsBatch([own.id, main.id], {
          trackScope: { trackId: track.id },
        });
        expect([...summaries.keys()]).toEqual([own.id]);
        expect(summaries.get(own.id)).toMatchObject({ total: 1 });
        expect(epicCount()).toBe(4);
      });
    });

    it('refuses to create an epic for the disabled name and creates nothing', async () => {
      const result = await handleCreateEpic(epicCtx(), {
        sessionId: 's',
        title: 'T',
        agentName: 'Bob',
      });

      expect(result.error?.code).toBe('AGENT_NOT_FOUND');
      expect(epicCount()).toBe(0);
    });

    it.each([
      ['an open status', 'New'],
      ['an auto-clean status', 'Archived'],
    ])('assigns an enabled name on create in %s', async (_label, statusName) => {
      const result = await handleCreateEpic(epicCtx(), {
        sessionId: 's',
        title: 'T',
        agentName: 'alice',
        statusName,
      });

      expect(result.error).toBeUndefined();
      expect(storedAssignee((result.data as { id: string }).id)).toBe(alice.id);
    });

    describe('update', () => {
      let epicId: string;
      beforeEach(async () => {
        epicId = (
          await storage.createEpicForProject(projectId, {
            title: 'Assigned',
            statusId: openStatusId,
            agentId: bob.id,
          })
        ).id;
      });

      it('refuses an assignment to the disabled name and lists only enabled agents', async () => {
        sqlite.prepare('UPDATE epics SET agent_id = ? WHERE id = ?').run(alice.id, epicId);

        const result = await handleUpdateEpic(epicCtx(), {
          sessionId: 's',
          id: epicId,
          version: 1,
          assignment: { agentName: 'Bob' },
        });

        expect(result.error?.code).toBe('AGENT_NOT_FOUND');
        const available = (result.error?.data as { availableAgents: Array<{ name: string }> })
          .availableAgents;
        expect(available.map((a) => a.name)).not.toContain('Bob');
        expect(storedAssignee(epicId)).toBe(alice.id);
      });

      it('edits another field of an epic already assigned to the disabled agent', async () => {
        const result = await handleUpdateEpic(epicCtx(), {
          sessionId: 's',
          id: epicId,
          version: 1,
          title: 'New title',
        });

        expect(result.error).toBeUndefined();
        const row = sqlite.prepare('SELECT title, agent_id FROM epics WHERE id = ?').get(epicId);
        expect(row).toEqual({ title: 'New title', agent_id: bob.id });
      });
    });

    it('answers agent-not-found when listing the assigned epics of the disabled name', async () => {
      const result = await handleListAssignedEpicsTasks(epicCtx(), {
        sessionId: 's',
        agentName: 'Bob',
      });

      expect(result.error?.code).toBe('AGENT_NOT_FOUND');
    });
  });

  describe('mobile chat RPC', () => {
    it('omits the disabled agent from chat.listAgents and from chat.listTeams', async () => {
      const mobile = new MobileChatRpcService(
        storage,
        { listActiveSessions: async () => [] } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        teamsService,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const agents = await mobile.listAgents({ projectId });
      const teams = await mobile.listTeams({ projectId });

      expect(agents.map((agent) => agent.name).sort()).toEqual(['Alice', 'Carol', 'Lead']);
      expect(teams).toHaveLength(1);
      expect(teams[0].memberAgentIds).not.toContain(bob.id);
      expect(teams[0].memberAgentIds.sort()).toEqual([lead.id, alice.id, carol.id].sort());
      expect(teams[0].memberCount).toBe(3);
    });
  });

  describe('family automation', () => {
    it('skips the disabled agent and still acts on the enabled agents of the family', async () => {
      sqlite
        .prepare('UPDATE agent_profiles SET family_slug = ? WHERE id = ?')
        .run('coders', profileId);

      const targets = await resolveFamilyAgentTargets(storage, projectId, 'coders', 'main');

      expect(targets.map((agent) => agent.name)).toEqual(['Alice', 'Carol', 'Lead']);
    });
  });

  describe('team capacity', () => {
    it('reports the enabled members and keeps the seat of the disabled one', async () => {
      const result = await handleDevchainTeam(teamsCtx(), { sessionId: 's' });

      expect(result.data).toMatchObject({ maxMembers: 3, currentMemberCount: 2, freeSeats: 0 });
    });
  });
});
