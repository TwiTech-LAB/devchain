import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { ProviderUsageResponse } from '@devchain/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  startTwoInstances,
  type TestInstance,
  type TwoInstances,
} from '../../common/test/two-instance.fixture';
import type {
  ProjectChangesPage,
  ProjectChangesReset,
} from '../project-changes/project-changes-read.service';
import type { ProjectProgress } from '../projects/services/project-progress.service';
import {
  PROVIDER_USAGE_CHECKERS,
  type ProviderUsageChecker,
} from '../provider-usage/provider-usage.types';
import { ProviderUsageAccountsService } from '../provider-usage/services/provider-usage-accounts.service';
import { ProviderUsageService } from '../provider-usage/services/provider-usage.service';
import { RemoteHealthService } from '../remotes/services/remote-health.service';
import type { StorageService } from '../storage/interfaces/storage.interface';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { OperatorMcpService, type ScopedOperatorCaller } from './operator-mcp.service';
import type { OperatorWorkspaceAuthority } from './operator-workspace-policy';

/** An account is a `CODEX_HOME`; no test reads or writes this folder. */
const ACCOUNTS = '/fixture-accounts';
const SECRET = 'fixture-limit-secret-9d41';
const CHECK_ERROR = 'fixture-check-failure';
const RESETS_AT = Math.floor(Date.now() / 1000) + 3_600;

/** Reports the used percent that a test set for the account, or fails when it set none. */
function fakeChecker(percents: Map<string, number>) {
  const check = jest.fn<
    ReturnType<ProviderUsageChecker['check']>,
    Parameters<ProviderUsageChecker['check']>
  >(async (_account, env) => {
    const usedPercent = percents.get(basename(env.CODEX_HOME));
    if (usedPercent === undefined) {
      throw new Error(`${CHECK_ERROR} ${env.CODEX_HOME} ${env.FIXTURE_TOKEN}`);
    }
    return {
      kind: 'ok',
      windows: [
        { id: 'weekly', label: 'Weekly', kind: 'weekly', usedPercent, resetsAt: RESETS_AT },
      ],
      extras: [],
      plan: null,
      source: 'cli',
    };
  });
  const checker: ProviderUsageChecker = { kind: 'codex', check };
  return { checker, check };
}

async function codexProvider(storage: StorageService): Promise<string> {
  const { items } = await storage.listProviders();
  const known = items.find(({ name }) => name === 'codex');
  return (known ?? (await storage.createProvider({ name: 'codex', binPath: '/usr/bin/codex' }))).id;
}

/** A project with one agent whose running session uses the named account. */
async function seedAccountProject(
  { app, storage }: { app: NestFastifyApplication; storage: StorageService },
  name: string,
  account: string,
  workspaceId?: string,
) {
  const { id: projectId } = await storage.createProject({
    name,
    description: null,
    rootPath: `/projects/${randomUUID()}`,
    isTemplate: false,
    workspaceId,
  });
  const { id: profileId } = await storage.createAgentProfile({ projectId, name: 'Coder' });
  const { id: providerConfigId } = await storage.createProfileProviderConfig({
    profileId,
    providerId: await codexProvider(storage),
    name: account,
    options: null,
    env: { CODEX_HOME: `${ACCOUNTS}/${account}`, FIXTURE_TOKEN: SECRET },
  });
  const { id: agentId } = await storage.createAgent({
    projectId,
    profileId,
    providerConfigId,
    name: `${name} agent`,
  });
  const sessionId = randomUUID();
  await app.get(SessionRowStore).insertSession({
    sessionId,
    agentId,
    epicId: null,
    tmuxSessionName: sessionId,
    providerName: 'codex',
    now: new Date().toISOString(),
    admit: () => undefined,
  });
  return { projectId, agentId, name, label: `Codex (${account})` };
}
type AccountProject = Awaited<ReturnType<typeof seedAccountProject>>;

/** Lets the timer see the session, then waits for a check and its announcements. */
async function checkAccount(app: NestFastifyApplication, { agentId }: AccountProject) {
  const usage = app.get(ProviderUsageService);
  await usage.tick();
  const resolved = await app.get(ProviderUsageAccountsService).resolveForAgent(agentId);
  await usage.requestCheck(resolved!);
}

/** A read-only app of an account that approved one workspace. */
function readOnlyCaller(workspaceId: string): ScopedOperatorCaller {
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
  return { kind: 'oauth', authority, currentAuthority: () => authority };
}

function operator(app: NestFastifyApplication, caller: ScopedOperatorCaller | { kind: 'local' }) {
  const call = async (tool: 'find' | 'read' | 'write', args: object) => {
    const { isError, content } = await app
      .get(OperatorMcpService)
      .callTool(`devchain_operations_${tool}`, args, caller);
    return { isError, text: (content[0] as { text: string }).text };
  };
  const read = async <T>(operation: string, args: object) => {
    const { isError, text } = await call('read', { operation, ...args });
    if (isError) throw new Error(`${operation} failed: ${text}`);
    return { text, body: JSON.parse(text) as T };
  };
  return {
    call,
    progress: (id: string) => read<ProjectProgress>('projects.get-progress', { params: { id } }),
    changes: <T = ProjectChangesPage>(id: string, after?: string) =>
      read<T>('projects.get-changes', { params: { id }, query: after ? { after } : {} }),
    usage: (projectId: string) =>
      read<ProviderUsageResponse>('provider-usage.get', { query: { projectId } }),
  };
}

const pageUsage = async ({ url }: { url: string }, projectId: string) =>
  (await fetch(`${url}/api/provider-usage?projectId=${projectId}`)).json();

// Layer: the whole app behind the operator route. Access rules, routing to an owner and the three
// reads only agree or leak together; only the provider check is replaced.
describe('provider limits over the operator route', () => {
  const percents = new Map<string, number>();
  const { checker, check } = fakeChecker(percents);
  let api: ApiTestApp;
  let url: string;
  let alpha: string;
  let beta: string;

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder.overrideProvider(PROVIDER_USAGE_CHECKERS).useValue([checker]),
    );
    await api.app.listen(0, '127.0.0.1');
    url = await api.app.getUrl();
    alpha = (await api.storage.createProjectWorkspace('Alpha')).id;
    beta = (await api.storage.createProjectWorkspace('Beta')).id;
  });

  afterAll(async () => api?.close());

  const local = () => operator(api.app, { kind: 'local' });

  it.each(['quota', 'usage limit', 'provider usage quota', 'provider-usage.get maxAgeSec'])(
    'finds the usage read with "%s"',
    async (query) => {
      const { text } = await local().call('find', { query });
      expect(JSON.parse(text).operations).toContainEqual(
        expect.objectContaining({ id: 'provider-usage.get' }),
      );
    },
  );

  it('gives the operator the data of the page, and a status that agrees with it', async () => {
    const project = await seedAccountProject(api, 'Same data', 'same', alpha);
    percents.set('same', 93.4);
    await checkAccount(api.app, project);

    const page = await pageUsage({ url }, project.projectId);
    const { body: details } = await local().usage(project.projectId);
    expect(details).toEqual(page);

    const [account] = details.accounts;
    const [window] = account.windows;
    const { body: status } = await local().progress(project.projectId);
    expect(status.providerLimits).toMatchObject({
      details: 'provider-usage.get',
      accounts: [
        {
          provider: account.provider,
          account: account.label,
          agentIds: [project.agentId],
          agentCount: 1,
          windows: [
            {
              window: window.kind,
              state: 'near_limit',
              remainingPercent: 100 - Math.round(window.usedPercent),
              resetsAt: new Date(window.resetsAt! * 1000).toISOString(),
              observedAt: expect.any(String),
            },
          ],
        },
      ],
    });
    expect(status.providerLimits!.accounts[0].windows[0]).not.toHaveProperty('unverified');
  });

  it('keeps secrets, paths and error texts out of the status and the feed', async () => {
    const project = await seedAccountProject(api, 'No secrets', 'secretive', alpha);
    const { body: start } = await local().changes<ProjectChangesReset>(project.projectId);
    percents.set('secretive', 100);
    await checkAccount(api.app, project);
    percents.delete('secretive');
    await checkAccount(api.app, project);

    const status = await local().progress(project.projectId);
    const feed = await local().changes(project.projectId, start.cursor);
    expect(status.body.providerLimits!.accounts[0].windows).toMatchObject([
      { state: 'exhausted', unverified: true },
    ]);
    expect(feed.body.groups).toMatchObject([{ kind: 'provider_limit' }]);
    for (const text of [status.text, feed.text]) {
      for (const hidden of [SECRET, ACCOUNTS, CHECK_ERROR]) expect(text).not.toContain(hidden);
    }
  });

  it('lets a read-only app read everything and refuses it a new check', async () => {
    const project = await seedAccountProject(api, 'Read only', 'read-only', alpha);
    const reader = operator(api.app, readOnlyCaller(alpha));
    const { body: start } = await reader.changes<ProjectChangesReset>(project.projectId);
    percents.set('read-only', 95);
    await checkAccount(api.app, project);

    expect((await reader.progress(project.projectId)).body.providerLimits).toBeDefined();
    expect((await reader.changes(project.projectId, start.cursor)).body.groups).toMatchObject([
      { kind: 'provider_limit', steps: [{ code: 'near_limit' }] },
    ]);
    expect((await reader.usage(project.projectId)).body.accounts).toMatchObject([
      { label: project.label, state: 'ok' },
    ]);

    const checks = check.mock.calls.length;
    for (const tool of ['read', 'write'] as const) {
      const refused = await reader.call(tool, {
        operation: 'provider-usage.get',
        query: { projectId: project.projectId, maxAgeSec: 30 },
      });
      expect(refused.isError).toBe(true);
    }
    expect(check).toHaveBeenCalledTimes(checks);
  });

  it('refuses a caller without access to the project and names nothing of it', async () => {
    const foreign = await seedAccountProject(api, 'Foreign project', 'foreign', beta);
    percents.set('foreign', 100);
    await checkAccount(api.app, foreign);
    const reader = operator(api.app, readOnlyCaller(alpha));

    for (const args of [
      { operation: 'projects.get-progress', params: { id: foreign.projectId } },
      { operation: 'projects.get-changes', params: { id: foreign.projectId } },
      { operation: 'provider-usage.get', query: { projectId: foreign.projectId } },
    ]) {
      const { isError, text } = await reader.call('read', args);
      expect(isError).toBe(true);
      expect(JSON.parse(text)).toMatchObject({ code: 'OPERATOR_ACCESS_DENIED' });
      for (const hidden of [foreign.projectId, foreign.name, foreign.agentId, foreign.label]) {
        expect(text).not.toContain(hidden);
      }
    }
  });

  it('points from a shared account to no project that the caller may not see', async () => {
    const seen = await seedAccountProject(api, 'Seen sharer', 'shared', alpha);
    const hidden = await seedAccountProject(api, 'Hidden sharer', 'shared', beta);
    const reader = operator(api.app, readOnlyCaller(alpha));
    const { body: start } = await reader.changes<ProjectChangesReset>(seen.projectId);
    percents.set('shared', 100);
    await checkAccount(api.app, hidden);
    await checkAccount(api.app, seen);

    const status = await reader.progress(seen.projectId);
    const feed = await reader.changes(seen.projectId, start.cursor);
    const details = await reader.usage(seen.projectId);
    expect(status.body.providerLimits!.accounts).toMatchObject([
      { agentIds: [seen.agentId], agentCount: 1 },
    ]);
    expect(feed.body.groups).toMatchObject([
      { kind: 'provider_limit', steps: [{ code: 'exhausted', agents: 1 }] },
    ]);
    for (const { text } of [status, feed, details]) {
      for (const value of [hidden.projectId, hidden.name, hidden.agentId]) {
        expect(text).not.toContain(value);
      }
    }
  });
});

describe('provider limits of a project on a VM', () => {
  const percents = { home: new Map<string, number>(), host: new Map<string, number>() };
  let pair: TwoInstances;
  let atHome: AccountProject;
  let onVm: AccountProject;

  beforeAll(async () => {
    pair = await startTwoInstances({
      configureModule: (builder, name) =>
        builder
          .overrideProvider(PROVIDER_USAGE_CHECKERS)
          .useValue([fakeChecker(percents[name]).checker]),
    });
    atHome = await seedAccountProject(pair.home, 'On Home', 'home-account');
    onVm = await seedAccountProject(pair.host, 'On the VM', 'vm-account');
    const vm = await pair.registerRemote('limits-vm');
    await pair.home.app.get(RemoteHealthService).refresh(vm.id);
    await pair.bindProject(onVm.projectId, vm.id);
    percents.home.set('home-account', 91);
    percents.host.set('vm-account', 100);
    await checkAccount(pair.home.app, atHome);
    await checkAccount(pair.host.app, onVm);
  }, 60_000);

  afterAll(async () => pair?.close());

  it.each<[string, () => [AccountProject, TestInstance], string]>([
    ['Home', () => [atHome, pair.home], 'near_limit'],
    ['the VM', () => [onVm, pair.host], 'exhausted'],
  ])('lets %s answer with its own accounts', async (_owner, target, state) => {
    const [project, owner] = target();
    const read = operator(pair.home.app, { kind: 'local' });

    const { body: details } = await read.usage(project.projectId);
    expect(details).toEqual(await pageUsage(owner, project.projectId));
    expect(details.accounts.map(({ label }) => label)).toEqual([project.label]);
    const { body: status } = await read.progress(project.projectId);
    expect(status.providerLimits!.accounts).toMatchObject([
      { account: project.label, agentIds: [project.agentId], windows: [{ state }] },
    ]);
  });
});
