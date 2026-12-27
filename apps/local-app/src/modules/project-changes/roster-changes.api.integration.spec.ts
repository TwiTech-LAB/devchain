import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { TeamsStore } from '../teams/storage/teams.store';
import { ProjectChangeJournal } from './project-change-journal';

// The routes and the module wiring need the application. The other roster writes are in
// teams/services/roster-changes.integration.spec.ts, which needs only SQLite and the services.
describe('Roster changes through the application', () => {
  let api: ApiTestApp;
  let journal: ProjectChangeJournal;
  let seed: SeededRemoteProject;
  let generation: string;

  beforeAll(async () => {
    api = await createApiTestApp();
    journal = api.app.get(ProjectChangeJournal);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    seed = seedRemoteProject(api.sqlite);
    // The fixture reuses one workspace name, which must be unique in an instance.
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(seed.workspaceId);
    generation = journal.readAfter(seed.projectId, null, 0).generation;
  });

  const remove = async (path: string) =>
    (await api.app.inject({ method: 'DELETE', url: `/api/${path}` })).statusCode;

  function recorded() {
    const { position, entries } = journal.readAfter(seed.projectId, generation, 0);
    expect(position).toBe('ok');
    return entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
  }

  const entry = (kind: string, code: string, ref: string, rest: object = {}) => ({
    kind,
    code,
    ref,
    trackId: null,
    ...rest,
  });

  it('records one deletion for two requests that delete a team at the same time', async () => {
    const path = `teams/${seed.teamId}`;
    expect(await Promise.all([remove(path), remove(path)])).toEqual([200, 200]);
    expect(recorded()).toEqual([entry('team', 'deleted', seed.teamId)]);
  });

  it('records the loss of the Main owner before the deletion of its agent', async () => {
    const { projectId, teamId, rootEpicId, leadAgentId } = seed;
    expect(await remove(`agents/${leadAgentId}`)).toBe(200);
    expect(recorded()).toEqual([
      entry('epic', 'updated', rootEpicId, {
        changes: { assignee: { before: leadAgentId, after: null } },
      }),
      entry('owner', 'changed', projectId, {
        changes: { owner: { before: leadAgentId, after: null } },
      }),
      entry('agent', 'deleted', leadAgentId),
      entry('team', 'member_removed', teamId, { related: { agentId: leadAgentId } }),
    ]);
  });

  it('records no owner change for the deletion of another agent', async () => {
    const { memberAgentId, teamId } = seed;
    expect(await remove(`agents/${memberAgentId}`)).toBe(200);
    expect(recorded()).toEqual([
      entry('agent', 'deleted', memberAgentId),
      entry('team', 'member_removed', teamId, { related: { agentId: memberAgentId } }),
    ]);
  });

  it('records nothing for a refused deletion of the Main owner', async () => {
    api.sqlite.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(seed.sessionId);
    expect(await remove(`agents/${seed.leadAgentId}`)).toBe(409);
    expect(recorded()).toEqual([]);
  });

  it('gives every TeamsStore of the application the shared journal', async () => {
    const stores = api.app.get<TeamsStore, TeamsStore>(TeamsStore, { strict: false, each: true });
    expect(new Set(stores).size).toBeGreaterThan(1);
    const created: string[] = [];
    for (const [index, store] of stores.entries()) {
      const { id } = await store.createTeam({
        projectId: seed.projectId,
        name: `Team ${index}`,
        memberAgentIds: [seed.memberAgentId],
      });
      created.push(id);
    }
    expect(recorded()).toEqual(created.map((id) => entry('team', 'created', id)));
  });
});
