import { Test } from '@nestjs/testing';
import {
  NotFoundError,
  TeamMemberCapReachedError,
  ValidationError,
} from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { EventsService } from '../../events/services/events.service';
import { readSettingValue, writeSettingValue } from '../../settings/local/project-settings-slices';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { AgentNameConflictError } from '../../storage/models/agent-errors';
import type { CreateAgent } from '../../storage/models/domain.models';
import { TeamsStore } from '../storage/teams.store';
import { AgentLifecycleService } from './agent-lifecycle.service';

// Real SQLite establishes which data and memberships are visible when event delivery begins.
describe('AgentLifecycleService', () => {
  let sqlite: ReturnType<typeof createTestDatabase>['sqlite'];
  let storage: LocalStorageService;
  let teams: TeamsStore;
  let lifecycle: AgentLifecycleService;
  let input: Omit<CreateAgent, 'name'>;
  let publish: jest.Mock;

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(database.db);
    teams = new TeamsStore(database.db);
    publish = jest.fn().mockResolvedValue('event-id');
    const module = await Test.createTestingModule({
      providers: [
        AgentLifecycleService,
        { provide: STORAGE_SERVICE, useValue: storage },
        { provide: TeamsStore, useValue: teams },
        { provide: EventsService, useValue: { publish } },
      ],
    }).compile();
    lifecycle = module.get(AgentLifecycleService);

    const project = await storage.createProject({
      name: 'Lifecycle Project',
      rootPath: '/tmp/lifecycle-project',
      description: null,
      isTemplate: false,
    });
    const profile = await storage.createAgentProfile({ name: 'Coder', projectId: project.id });
    const provider = await storage.createProvider({ name: 'claude' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: null,
      env: null,
    });
    input = { projectId: project.id, profileId: profile.id, providerConfigId: config.id };
  });

  afterEach(() => sqlite.close());

  function seedAgent(name: string) {
    return storage.createAgent({ ...input, name });
  }

  function seedTeam(
    name: string,
    teamLeadAgentId: string | null,
    memberAgentIds: string[],
    maxMembers = 5,
  ) {
    return teams.createTeam({
      projectId: input.projectId,
      name,
      teamLeadAgentId,
      memberAgentIds,
      maxMembers,
    });
  }

  it('trims names on create and update and refuses blank input', async () => {
    const created = await lifecycle.create({ ...input, name: '  Coder  ' }, { actor: null });
    expect(created.name).toBe('Coder');
    await expect(lifecycle.create({ ...input, name: '  ' }, { actor: null })).rejects.toThrow(
      ValidationError,
    );
    await expect(lifecycle.update(created.id, { name: '\t' })).rejects.toThrow(ValidationError);
    await expect(lifecycle.update(created.id, { name: '  Reviewer  ' })).resolves.toMatchObject({
      name: 'Reviewer',
    });
  });

  it('publishes agent.created once after the team membership commits', async () => {
    const lead = await seedAgent('Lead');
    const team = await seedTeam('Builders', lead.id, [lead.id]);
    const observations: unknown[] = [];
    publish.mockImplementation(async (event: string, payload: { agentId: string }) => {
      observations.push({
        event,
        inTransaction: sqlite.inTransaction,
        membership: sqlite
          .prepare('SELECT team_id FROM team_members WHERE agent_id = ?')
          .get(payload.agentId),
      });
    });

    const actor = { type: 'agent' as const, id: lead.id };
    const agent = await lifecycle.create({ ...input, name: 'Member' }, { team, actor });

    expect(observations).toEqual([
      {
        event: 'agent.created',
        inTransaction: false,
        membership: { team_id: team.id },
      },
    ]);
    expect(publish).toHaveBeenCalledWith('agent.created', {
      agentId: agent.id,
      agentName: 'Member',
      ...input,
      actor,
    });
  });

  it.each([
    ['  CODER  ', AgentNameConflictError],
    ['Reviewer', TeamMemberCapReachedError],
  ])('preserves independent writes when creating %j in a full team fails', async (name, error) => {
    const lead = await seedAgent('Lead');
    const member = await seedAgent('Coder');
    const team = await seedTeam('Full Team', lead.id, [lead.id, member.id], 1);
    if (false) {
      await teams.createTeamAgentAtomicCapped({
        teamId: team.id,
        maxMembers: 1,
        teamLeadAgentId: lead.id,
        // @ts-expect-error The owner requires a synchronous agent creation callback.
        createAgentFn: () => storage.createAgent({ ...input, name }),
      });
    }

    const failure = expect(
      lifecycle.create({ ...input, name }, { team, actor: null }),
    ).rejects.toThrow(error);
    await Promise.resolve();
    writeSettingValue(sqlite, 'independent', 'saved');

    await failure;
    expect(readSettingValue(sqlite, 'independent')).toBe(JSON.stringify('saved'));
    expect(
      (await storage.listAgents(input.projectId, 'main')).items.map(({ id }) => id).sort(),
    ).toEqual([lead.id, member.id].sort());
    expect((await teams.getTeam(team.id))?.members.map(({ agentId }) => agentId).sort()).toEqual(
      [lead.id, member.id].sort(),
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes one delete and notifies only surviving teams led by another agent', async () => {
    const target = await seedAgent('Deleted Agent');
    const lead = await seedAgent('Lead');
    const surviving = await seedTeam('Current Name', lead.id, [lead.id, target.id]);
    await seedTeam('Owned Team', target.id, [target.id, lead.id]);
    const disbanded = await seedTeam('Disbanded', null, [target.id]);
    const options = { actor: null, team: { id: surviving.id, name: 'Stale Name' } };

    await lifecycle.delete(target.id, options);

    expect(publish.mock.calls).toEqual([
      [
        'team.member.removed',
        {
          teamId: surviving.id,
          teamName: 'Current Name',
          projectId: input.projectId,
          teamLeadAgentId: lead.id,
          removedAgentId: target.id,
          removedAgentName: target.name,
          recipientIds: [lead.id],
          agentName: target.name,
          projectName: 'Lifecycle Project',
          teamLeadAgentName: lead.name,
        },
      ],
      [
        'agent.deleted',
        {
          agentId: target.id,
          agentName: target.name,
          projectId: input.projectId,
          trackId: null,
          actor: null,
          teamId: surviving.id,
          teamName: 'Current Name',
        },
      ],
    ]);
    expect(await teams.getTeam(disbanded.id)).toBeNull();

    publish.mockClear();
    await expect(lifecycle.delete(target.id, options)).rejects.toThrow(NotFoundError);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps a committed write when the event publisher fails', async () => {
    publish.mockRejectedValue(new Error('publisher unavailable'));

    const agent = await lifecycle.create({ ...input, name: 'New Agent' }, { actor: null });
    await expect(storage.getAgent(agent.id)).resolves.toEqual(agent);
    await expect(lifecycle.update(agent.id, { name: 'Renamed' })).resolves.toMatchObject({
      name: 'Renamed',
    });
    await expect(lifecycle.delete(agent.id, { actor: null })).resolves.toMatchObject({
      id: agent.id,
      name: 'Renamed',
    });
    await expect(storage.getAgent(agent.id)).rejects.toThrow(NotFoundError);
  });

  it('keeps the requested team ID when the delete transaction sees no matching membership', async () => {
    const target = await seedAgent('Moving Agent');
    const previouslySelectedTeam = { id: 'former-team', name: 'Former Name' };

    await lifecycle.delete(target.id, { actor: null, team: previouslySelectedTeam });

    expect(publish.mock.calls).toEqual([
      ['agent.deleted', expect.objectContaining({ teamId: 'former-team', teamName: null })],
    ]);
  });
});
