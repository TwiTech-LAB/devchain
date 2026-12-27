import { createTestDatabase } from '../../../common/test/test-database.helper';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NotFoundError } from '../../../common/errors/error-types';
import { LocalStorageService } from './local-storage.service';
import { importProjectWithHelper } from '../../projects/helpers/project-import';
import { TeamsStore } from '../../teams/storage/teams.store';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';

/**
 * Integration tests verifying that destructive flows (deleteAgent, deleteProject,
 * importProject) work correctly when teams and team_members exist.
 *
 * Uses real in-memory SQLite with migrations applied — no mocks.
 */
describe('Teams Regression – Destructive Flows', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let service: LocalStorageService;
  let projectId: string;
  let providerId: string;
  let profileId: string;
  let configId: string;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite);

    service = new LocalStorageService(db);

    // Seed shared prerequisite data
    projectId = randomUUID();
    providerId = randomUUID();
    profileId = randomUUID();
    configId = randomUUID();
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

      INSERT INTO statuses (id, project_id, label, color, position, created_at, updated_at)
      VALUES ('${randomUUID()}', '${projectId}', 'New', '#6c757d', 0, '${now}', '${now}');
    `);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedAgent(name: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite.exec(`
      INSERT INTO agents (id, project_id, profile_id, provider_config_id, name, created_at, updated_at)
      VALUES ('${id}', '${projectId}', '${profileId}', '${configId}', '${name}', '${now}', '${now}')
    `);
    return id;
  }

  function seedTeam(name: string, leadAgentId: string | null, memberAgentIds: string[]): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    const serializedLead = leadAgentId === null ? 'NULL' : `'${leadAgentId}'`;
    sqlite.exec(`
      INSERT INTO teams (id, project_id, name, team_lead_agent_id, created_at, updated_at)
      VALUES ('${id}', '${projectId}', '${name}', ${serializedLead}, '${now}', '${now}')
    `);
    for (const agentId of memberAgentIds) {
      sqlite.exec(`
        INSERT INTO team_members (team_id, agent_id, created_at)
        VALUES ('${id}', '${agentId}', '${now}')
      `);
    }
    return id;
  }

  describe('deleteAgent', () => {
    it('reports the agent and affected teams, disbands the empty team, and refuses a repeat delete', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      const teamId = seedTeam('Leadless Team', null, [agentA]);
      const survivingTeamId = seedTeam('Shared Team', agentB, [agentA, agentB]);

      const team = sqlite
        .prepare('SELECT id, team_lead_agent_id FROM teams WHERE id = ?')
        .get(teamId) as { id: string; team_lead_agent_id: string | null };
      expect(team).toEqual({ id: teamId, team_lead_agent_id: null });

      const deletion = await service.deleteAgent(agentA, { presets: 'remove' });
      expect(deletion.agent).toEqual({ id: agentA, name: 'Agent-A', projectId });
      expect(deletion.memberTeams).toHaveLength(2);
      expect(deletion.memberTeams).toEqual(
        expect.arrayContaining([
          { id: teamId, name: 'Leadless Team', teamLeadAgentId: null, survived: false },
          { id: survivingTeamId, name: 'Shared Team', teamLeadAgentId: agentB, survived: true },
        ]),
      );
      await expect(service.deleteAgent(agentA, { presets: 'remove' })).rejects.toThrow(
        NotFoundError,
      );

      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toBeUndefined();
      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(survivingTeamId)).toEqual({
        id: survivingTeamId,
      });
      expect(sqlite.prepare('SELECT * FROM team_members WHERE team_id = ?').all(teamId)).toEqual(
        [],
      );
    });

    it('rejects an agent that becomes Team Lead before a protected delete transaction', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      const teamId = seedTeam('Protected Team', agentA, [agentA, agentB]);

      const preflight = sqlite
        .prepare('SELECT team_lead_agent_id FROM teams WHERE id = ?')
        .get(teamId) as { team_lead_agent_id: string | null };
      expect(preflight.team_lead_agent_id).toBe(agentA);
      sqlite.prepare('UPDATE teams SET team_lead_agent_id = ? WHERE id = ?').run(agentB, teamId);

      await expect(
        service.deleteAgent(agentB, { presets: 'remove', protectTeamLead: true }),
      ).rejects.toMatchObject({
        details: {
          code: 'AGENT_IS_TEAM_LEAD',
          agentId: agentB,
          projectId,
          teamId,
          teamName: 'Protected Team',
        },
      });

      expect(sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(agentB)).toBeDefined();
      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toBeDefined();
      expect(
        sqlite.prepare('SELECT agent_id FROM team_members WHERE agent_id = ?').get(agentB),
      ).toBeDefined();
    });

    it('succeeds and removes team membership when agent is NOT a lead', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      seedTeam('Backend Team', agentA, [agentA, agentB]);

      // Deleting agentB (member, not lead) should succeed
      await expect(service.deleteAgent(agentB, { presets: 'remove' })).resolves.not.toThrow();

      // Verify team still exists and agentB membership is gone (cascade)
      const members = sqlite.prepare('SELECT * FROM team_members').all();
      expect(members).toHaveLength(1);
      expect((members[0] as { agent_id: string }).agent_id).toBe(agentA);
    });

    it('retains empty-team cleanup when both deletion protections allow the target', async () => {
      const agentA = seedAgent('Protected Non-Lead');
      const teamId = seedTeam('Protected Leadless Team', null, [agentA]);

      await expect(
        service.deleteAgent(agentA, {
          presets: 'remove',
          protectProjectOwner: true,
          protectTeamLead: true,
        }),
      ).resolves.not.toThrow();

      expect(sqlite.prepare('SELECT id FROM agents WHERE id = ?').get(agentA)).toBeUndefined();
      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toBeUndefined();
      expect(sqlite.prepare('SELECT * FROM team_members WHERE team_id = ?').all(teamId)).toEqual(
        [],
      );
    });

    it('clears only the deleted agent lead when agent leads one team but is member of another', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      const alphaTeamId = seedTeam('Alpha Team', agentA, [agentA, agentB]);
      const betaTeamId = seedTeam('Beta Team', agentB, [agentA, agentB]);

      await expect(service.deleteAgent(agentA, { presets: 'remove' })).resolves.not.toThrow();

      const teams = sqlite
        .prepare('SELECT id, team_lead_agent_id FROM teams WHERE id IN (?, ?) ORDER BY id')
        .all(alphaTeamId, betaTeamId) as Array<{ id: string; team_lead_agent_id: string | null }>;
      expect(teams).toEqual(
        expect.arrayContaining([
          { id: alphaTeamId, team_lead_agent_id: null },
          { id: betaTeamId, team_lead_agent_id: agentB },
        ]),
      );
      const members = sqlite
        .prepare('SELECT agent_id FROM team_members WHERE team_id = ?')
        .all(alphaTeamId);
      expect(members).toEqual([{ agent_id: agentB }]);
    });

    it('disbands teams when a lead is also the final member', async () => {
      const agentA = seedAgent('Agent-A');
      const teamId = seedTeam('Solo Team', agentA, [agentA]);

      await expect(service.deleteAgent(agentA, { presets: 'remove' })).resolves.not.toThrow();

      expect(sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId)).toBeUndefined();
      expect(sqlite.prepare('SELECT * FROM team_members WHERE team_id = ?').all(teamId)).toEqual(
        [],
      );
    });
  });

  describe('deleteProject', () => {
    it('succeeds with teams present — cleans up team_members and teams before agents', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      seedTeam('Backend Team', agentA, [agentA, agentB]);
      seedTeam('Frontend Team', agentB, [agentA, agentB]);

      // deleteProject should not throw any FK constraint errors
      await expect(service.deleteProject(projectId)).resolves.not.toThrow();

      // Verify everything is cleaned up
      const teams = sqlite.prepare('SELECT * FROM teams').all();
      const members = sqlite.prepare('SELECT * FROM team_members').all();
      const agents = sqlite.prepare('SELECT * FROM agents').all();
      const projects = sqlite.prepare('SELECT * FROM projects').all();

      expect(teams).toHaveLength(0);
      expect(members).toHaveLength(0);
      expect(agents).toHaveLength(0);
      expect(projects).toHaveLength(0);
    });
  });

  describe('importProject (replace flow)', () => {
    it('succeeds with existing teams — cleanupTeamsForProject runs before agent deletion', async () => {
      const agentA = seedAgent('Agent-A');
      const agentB = seedAgent('Agent-B');
      seedTeam('Backend Team', agentA, [agentA, agentB]);

      // Verify teams exist before import
      expect(sqlite.prepare('SELECT * FROM teams').all()).toHaveLength(1);
      expect(sqlite.prepare('SELECT * FROM team_members').all()).toHaveLength(2);

      const journal = new ProjectChangeJournal();
      const none = undefined;
      const teamsStore = new TeamsStore(db, none, journal);
      const storage = new LocalStorageService(db, none, none, none, none, none, none, journal);
      const { id: statusId } = await storage.createStatus({
        projectId,
        label: 'New',
        color: '#000000',
        position: 99,
      });
      await storage.createEpicForProject(projectId, {
        title: 'Assigned',
        statusId,
        agentId: agentA,
      });
      const { generation, head: seeded } = journal.readAfter(projectId, null, 0);

      // Call importProjectWithHelper with an empty payload (replace flow)
      // This exercises the clearExistingProjectData path which must clean up teams first
      const result = await importProjectWithHelper(
        { vaultAccess: 'apply', projectId, payload: {} },
        {
          storage,
          settings: {
            setProjectSettingsInTransaction: jest.fn(),
            readTemplatePlanSettings: jest.fn().mockReturnValue({}),
            assertProjectMapsReadable: jest.fn(),
            readStoredProjectPresets: jest.fn(),
            setProjectTemplateMetadataInTransaction: jest.fn(),
            mergeProjectTemplatePresetsInTransaction: jest.fn(),
          } as never,
          gate: { assertWritable: jest.fn() },
          watchersService: {
            createWatcherInTransaction: jest.fn(),
            deleteWatcherInTransaction: jest.fn(),
          },
          sessions: { getActiveSessionsForProject: () => [] },
          journal,
          teamsService: {
            listTeams: async (pid) => ({ ...(await teamsStore.listTeams(pid, 'main')), items: [] }),
            getTeam: teamsStore.getTeam.bind(teamsStore),
            listTeamsSync: teamsStore.listTeamsSync.bind(teamsStore),
            getTeamSync: teamsStore.getTeamSync.bind(teamsStore),
            deleteTeamsByIdsInTransaction:
              teamsStore.deleteTeamsByIdsInTransaction.bind(teamsStore),
            createTeamInTransaction: teamsStore.createTeamInTransaction.bind(teamsStore),
            createTeam: teamsStore.createTeam.bind(teamsStore),
            deleteTeamsByIds: teamsStore.deleteTeamsByIds.bind(teamsStore),
            applyPresetTeamSelectionsInTransaction: jest.fn(),
            replaceTeamProfileLinksInTransaction: jest.fn(),
          },
          unifiedTemplateService: {
            hasVersion: () => false,
            getBundledTemplate: () => {
              throw new Error('not bundled');
            },
          },
          computeFamilyAlternatives: async () => ({
            alternatives: [],
            missingProviders: [],
            canImport: true,
          }),
          getImportErrorMessage: (e) => (e instanceof Error ? e.message : String(e)),
        },
      );

      // Import should succeed without FK constraint errors
      expect(result).toHaveProperty('success', true);

      // The deleted teams and agents have no entries of their own.
      const entries = journal.readAfter(projectId, generation, seeded).entries;
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'track',
          code: 'board_and_roster_invalidated',
          ref: projectId,
          trackId: null,
          counters: { epics: 1, agents: 0, teams: 0 },
        }),
      ]);

      // Verify teams and team_members are cleaned up
      expect(sqlite.prepare('SELECT * FROM teams').all()).toHaveLength(0);
      expect(sqlite.prepare('SELECT * FROM team_members').all()).toHaveLength(0);

      // Verify agents were deleted (replaced with empty set)
      expect(sqlite.prepare('SELECT * FROM agents').all()).toHaveLength(0);
    });
  });
});
