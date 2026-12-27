import { randomUUID } from 'node:crypto';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { seedRemoteProject } from '../../../common/test/remote-project.fixture';
import { NotFoundError, ProjectRemoteError } from '../../../common/errors/error-types';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { ProjectChangesReset } from '../../project-changes/project-changes-read.service';
import { RemoteBindingsService } from '../../remotes/services/remote-bindings.service';
import { ProjectChangesWaitService } from './project-changes-wait.service';

// A wait that no test expects to reach: only a wake can end the read inside the test timeout.
const WAIT_MS = 60_000;

// Layer: application integration. The writers that delete or move a project must wake a parked
// read, and its checks must see the real rows. The timing rules are in the unit spec.
describe('Parked reads of project changes in the application', () => {
  let api: ApiTestApp;
  let waits: ProjectChangesWaitService;
  let journal: ProjectChangeJournal;
  let projectId: string;
  let after: string;

  beforeEach(async () => {
    api = await createApiTestApp();
    waits = api.app.get(ProjectChangesWaitService);
    journal = api.app.get(ProjectChangeJournal);
    ({ projectId } = seedRemoteProject(api.sqlite));
    ({ cursor: after } = (await waits.readOrWait(projectId, {}, 0, false)) as ProjectChangesReset);
  });

  afterEach(() => api.close());

  /** The outcome of a read that is parked when this resolves. */
  async function park() {
    const outcome = waits
      .readOrWait(projectId, { after }, WAIT_MS, true)
      .catch((error: unknown) => error);
    while (waits.stats.parked === 0) await new Promise((resolve) => setImmediate(resolve));
    return { outcome };
  }

  const expectReleased = () => {
    expect(waits.stats).toMatchObject({ parked: 0, deadlineReleases: 0 });
    expect(journal.listenerCount(projectId)).toBe(0);
  };

  it('reports a project that is deleted during the wait', async () => {
    const { outcome } = await park();
    const response = await api.app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` });
    expect(response.statusCode).toBeLessThan(300);
    expect(await outcome).toBeInstanceOf(NotFoundError);
    expectReleased();
  });

  it('reports a project that moves to a VM during the wait', async () => {
    const { outcome } = await park();
    const bindings = api.app.get(RemoteBindingsService);
    const remote = await api.storage.createRemote({
      name: randomUUID(),
      baseUrl: 'https://127.0.0.1:1',
      kind: 'address',
    });
    await bindings.create(projectId, remote.id);
    await bindings.update(projectId, { state: 'remote' });
    expect(await outcome).toBeInstanceOf(ProjectRemoteError);
    expectReleased();
  });

  it('answers a parked read when the application closes', async () => {
    const { outcome } = await park();
    await api.app.close();
    expect(await outcome).toEqual({ outcome: 'unchanged' });
    expectReleased();
  });
});
