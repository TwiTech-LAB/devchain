import { randomUUID } from 'node:crypto';
import {
  createOperatorPermissionPolicy,
  TUNNEL_OPERATOR_SCOPED_REQUEST,
  type OperatorScopedAnswer,
  type OperatorScopedRequest,
} from '@devchain/shared';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import {
  startTwoInstances,
  waitForValue,
  type TestInstance,
} from '../../common/test/two-instance.fixture';
import { TunnelOperatorService } from '../cloud-tunnel/services/tunnel-operator.service';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import type { ProjectChangesReset } from '../project-changes/project-changes-read.service';
import {
  MAX_WAIT_MS,
  ProjectChangesWaitService,
} from '../projects/services/project-changes-wait.service';
import { generateHostApiKey } from '../remotes/host-api-key';
import { RemoteHealthService } from '../remotes/services/remote-health.service';
import { OperatorWaitPermits } from './operator-wait-permits';

export type WaitTool = 'read' | 'write';
export type WaitAnswer = { isError: boolean; data: unknown };
export type Invoke = (tool: WaitTool, args: object) => Promise<WaitAnswer>;
export interface OwnedProject {
  owner: TestInstance;
  projectId: string;
}

export const CHANGES = 'projects.get-changes';
export const UNCHANGED = { outcome: 'unchanged' };
export const REFUSED = { ...UNCHANGED, waited: false, retryAfterMs: expect.any(Number) as number };
export const mcpHeaders = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

export const toolCall = (tool: WaitTool, args: object) => ({
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'tools/call',
  params: { name: `devchain_operations_${tool}`, arguments: args },
});

export const changesArgs = (
  { projectId }: OwnedProject,
  query: { after?: string; waitMs?: number | string } = {},
) => ({ operation: CHANGES, params: { id: projectId }, query });

export function readAnswer(text: string): WaitAnswer {
  const { result } = JSON.parse(text) as {
    result: { isError?: boolean; content: [{ text: string }] };
  };
  return { isError: result.isError ?? false, data: JSON.parse(result.content[0].text) as unknown };
}

/** Home and two VMs. Home has one project, the first VM has two and the second VM has one. */
export async function startWaitInstances() {
  const instances = await startTwoInstances({
    claimedHost: { key: generateHostApiKey() },
    healthIntervalMs: 600_000,
    syncIntervalMs: 600_000,
    reconcileIntervalMs: 600_000,
  });
  const { home } = instances;
  const vms = [instances.host, await instances.startAdditionalHost()];
  const seed = (owner: TestInstance): OwnedProject & { rootEpicId: string } => {
    const { projectId, workspaceId, rootEpicId } = seedRemoteProject(owner.sqlite);
    // The fixture reuses one workspace name, which must be unique in an instance.
    owner.sqlite.prepare('UPDATE project_workspaces SET name = id WHERE id = ?').run(workspaceId);
    return { owner, projectId, rootEpicId };
  };
  const atHome = seed(home);
  const [onVm, alsoOnVm, onOtherVm] = [seed(vms[0]), seed(vms[0]), seed(vms[1])];
  const homeWorkspaceId = (await home.storage.getProject(atHome.projectId)).workspaceId;
  const remotes = [
    await instances.registerRemote('first', vms[0]),
    await instances.registerRemote('second', vms[1]),
  ];
  /** Gives home its copy of a VM project and binds it to that VM. */
  const bind = async ({ owner, projectId }: OwnedProject) => {
    const row = owner.sqlite.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    const copy = { ...(row as Record<string, unknown>), workspace_id: homeWorkspaceId };
    const columns = Object.keys(copy);
    home.sqlite
      .prepare(`INSERT INTO projects (${columns}) VALUES (${columns.map((name) => `@${name}`)})`)
      .run(copy);
    await instances.bindProject(projectId, remotes[vms.indexOf(owner)].id);
  };
  for (const project of [onVm, alsoOnVm, onOtherVm]) await bind(project);
  for (const { id } of remotes) {
    const health = await home.app.get(RemoteHealthService).refresh(id);
    expect(health).toMatchObject({ online: true, versionMatches: true });
  }
  const all = [home, ...vms];
  return {
    instances,
    home,
    vms,
    all,
    remotes,
    atHome,
    onVm,
    alsoOnVm,
    onOtherVm,
    homeWorkspaceId,
    /** One more bound project, for a test that moves its project away from the VM. */
    async addProject(vm: TestInstance) {
      const project = seed(vm);
      await bind(project);
      return project;
    },
    /** Every permit and every parked read is free again. */
    async expectFree(open = all) {
      for (const instance of open) {
        await waitForValue(async () => parked(instance) === 0 || null, 5_000);
        expect(permits(instance)).toBe(0);
      }
    },
  };
}
export type WaitInstances = Awaited<ReturnType<typeof startWaitInstances>>;

export const permits = ({ app }: TestInstance) => app.get(OperatorWaitPermits).inUse;
const stats = ({ app }: TestInstance) => app.get(ProjectChangesWaitService).stats;
export const parked = (instance: TestInstance) => stats(instance).parked;
export const parkedPeak = (instance: TestInstance) => stats(instance).parkedPeak;

/** Records a change on the owner, which wakes the reads of that project. Returns its epic ID. */
export function change({ owner, projectId }: OwnedProject): string {
  const ref = randomUUID();
  const seq = owner.app
    .get(ProjectChangeJournal)
    .append(projectId, { kind: 'epic', code: 'edited', trackId: null, ref });
  expect(seq).not.toBeNull();
  return ref;
}

export async function start(invoke: Invoke, project: OwnedProject): Promise<string> {
  return ((await invoke('read', changesArgs(project))).data as ProjectChangesReset).cursor;
}

/** Starts a wait and returns when the owner has parked it. */
export async function park(invoke: Invoke, project: OwnedProject, waitMs: number = MAX_WAIT_MS) {
  const before = parked(project.owner);
  const after = await start(invoke, project);
  const answer = invoke('read', changesArgs(project, { after, waitMs }));
  await waitForValue(async () => parked(project.owner) > before || null, 5_000);
  return { after, answer };
}

export async function expectChange(answer: Promise<WaitAnswer>): Promise<void> {
  const { isError, data } = await answer;
  expect({ isError, data }).toMatchObject({
    isError: false,
    data: { outcome: 'changes', groups: [{ kind: 'epic' }] },
  });
  expect((data as { groups: unknown[] }).groups).toHaveLength(1);
  expect(data).not.toHaveProperty('waited');
}

/** A wait over a limit is answered at once and says when to try again. */
export async function expectRefused(
  invoke: Invoke,
  project: OwnedProject,
  waitMs: number = MAX_WAIT_MS,
): Promise<number> {
  const after = await start(invoke, project);
  const startedAt = Date.now();
  const { data } = await invoke('read', changesArgs(project, { after, waitMs }));
  const elapsed = Date.now() - startedAt;
  expect(data).toEqual(REFUSED);
  const { retryAfterMs } = data as { retryAfterMs: number };
  expect(retryAfterMs).toBeGreaterThanOrEqual(5_000);
  expect(retryAfterMs).toBeLessThanOrEqual(15_000);
  expect(elapsed).toBeLessThan(2_000);
  return elapsed;
}

/** The frame of an OAuth call on one workspace, as the bridge sends it, and its receiver. */
export function oauthFrame(
  { home, homeWorkspaceId }: Pick<WaitInstances, 'home' | 'homeWorkspaceId'>,
  tool: WaitTool,
  args: object,
  validForMs = 60_000,
) {
  const [accountId, homeInstanceId] = ['account', randomUUID()];
  const policy = createOperatorPermissionPolicy({
    v: 1,
    accountId,
    homeInstanceId,
    baseVersion: 'a'.repeat(64),
    controlEnabled: true,
    generation: 1,
    allowlist: [],
    workspaces: [{ workspaceId: homeWorkspaceId, name: 'Home' }],
    projects: [],
    assignments: [],
  });
  const selected = { kind: 'selected' as const, workspaceIds: [homeWorkspaceId] };
  const frame: OperatorScopedRequest = {
    type: TUNNEL_OPERATOR_SCOPED_REQUEST,
    v: 1,
    id: randomUUID(),
    context: {
      accountId,
      homeInstanceId,
      connectionTag: 'connection',
      permission: 'operator.control',
      policy: { v: 1, approved: selected, effective: selected, revision: 1 },
    },
    baseVersion: policy.baseVersion,
    permissionRevision: policy.revision,
    generation: policy.generation,
    clientIp: '192.0.2.1',
    expiresAt: Date.now() + validForMs,
    headers: mcpHeaders,
    body: toolCall(tool, args),
  };
  let current: typeof policy | undefined = policy;
  return {
    frame,
    receive: (received: OperatorScopedRequest = frame) =>
      home.app
        .get(TunnelOperatorService)
        .handleScoped(
          received,
          () =>
            current && { policy: current, confirmDestructive: false, codeReadingEnabled: false },
        ),
    withdraw: () => {
      current = undefined;
    },
  };
}

export function readScopedAnswer({ result }: OperatorScopedAnswer): WaitAnswer {
  if (result.op !== 'response') throw new Error(JSON.stringify(result));
  return readAnswer(result.body!);
}
