import { HOW_IT_WORKS_TAG } from '@devchain/shared';
import { randomUUID } from 'node:crypto';
import type { ApiTestApp } from '../../common/test/api-test-app';
import { JIRA_SITE } from '../external-integrations/testing/recording-vendor.fixture';
import { ProviderAuthVaultService } from '../provider-auth/provider-auth-vault.service';
import { RemoteApiKeyService } from '../remotes/auth/remote-api-key.service';
import { AgentReportStore } from '../sessions/services/agent-report.store';
import { SettingsService } from '../settings/services/settings.service';
import { SkillsService } from '../skills/services/skills.service';
import type { StorageService } from '../storage/interfaces/storage.interface';
import type { Status } from '../storage/models/domain.models';
import type { OperationCatalogEntry } from './operation-catalog';
import type { OperationCallArgs } from './operator-mcp.tools';

export const fixtureTaskId = 'MCP-1';
export const fixtureScopeKey = new URL(JIRA_SITE).host;
export const bundledTemplateSlug = 'teams-dev';
/**
 * Reads that the sweep cannot call: each needs an entity that the fixture does not seed. The
 * sweep fails for a skipped read that is not in this list, and for a listed read that it can call.
 */
export const sweepReadsWithoutEntity = [
  'e2ee.get-device-workspaces', // a paired device
  'e2ee.get-safety-number', // a paired device
  'git.get-commit', // a commit SHA
  'integrations.get-time-operation', // a time operation
  'projects.get-template-backup', // an upgrade backup
  'provider-auth.get-generation', // a login generation
  'questions.get', // a live question (the sweep seeds a stopped session)
  'records.get', // a record
  'reviews.list-comment-targets', // a review comment
  'reviews.get', // a review
  'reviews.list-comments', // a review
  'scheduled-epics.get', // a schedule
  'scheduled-epics.list-runs', // a schedule
  'sessions.get-message', // a pooled message
  'sessions.get-transcript-chunk', // a transcript chunk
  'sessions.get-transcript-tool-result', // a transcript tool call
  'subscribers.get', // a subscriber
  'teams.get', // a team
  'vault.list-request-candidates', // a Vault request
  'watchers.get', // a watcher
  'watchers.test', // a watcher
];
const fixtureSkill = {
  source: 'devchain',
  name: 'operator-fixture',
  slug: 'devchain/operator-fixture',
};
const integrationToken = 'fixture-integration-token-92d4';
const registryHost = 'registry.example.test';
export const fixtureRegistrySecrets = {
  registryHost,
  registryToken: 'fixture-registry-query-token-3c72',
  registryPassword: 'fixture-registry-password-3fee',
};
export const fixtureRegistryUrls = {
  query: `https://${registryHost}/?token=${fixtureRegistrySecrets.registryToken}`,
  credentials: `https://fixture-reader:${fixtureRegistrySecrets.registryPassword}@${registryHost}`,
};
export const fixtureRegistryMetadata = {
  templateSlug: bundledTemplateSlug,
  source: 'registry',
  installedVersion: '0.0.1',
  installedAt: '2026-01-01T10:00:00.000Z',
} as const;
const sweepSecrets = {
  providerEnv: 'fixture-provider-environment-636e',
  launchEnv: 'fixture-launch-environment-c92c',
  launchHelper: 'fixture-launch-helper-c0b1',
  vaultEntry: 'fixture-vault-entry-ee5b',
  providerLogin: 'sk-ant-fixture-provider-login-74ca',
  vmProviderToken: 'fixture-vm-provider-token-784e',
  integrationToken,
  ...fixtureRegistrySecrets,
  remoteApiKey: `dck_${'r'.repeat(43)}`,
};

type ProviderEnv = Record<string, string> | string | null;
export interface BundledTemplate {
  content: {
    _manifest: { version: string };
    profiles: Array<{
      options?: unknown;
      providerConfigs?: Array<{
        env?: ProviderEnv;
        options?: unknown;
        description?: unknown;
      }>;
    }>;
    providerSettings?: Array<{ env?: ProviderEnv }>;
  };
}

export function expectedBundledTemplate(template: BundledTemplate): BundledTemplate {
  const expected = structuredClone(template);
  const maskEnv = (env: ProviderEnv | undefined) =>
    env && typeof env === 'object'
      ? Object.fromEntries(Object.keys(env).map((key) => [key, '[secret]']))
      : '[secret]';
  for (const profile of expected.content.profiles) {
    if ('options' in profile) profile.options = '[secret]';
    for (const config of profile.providerConfigs ?? []) {
      if ('env' in config) config.env = maskEnv(config.env);
      if ('options' in config) config.options = '[secret]';
      if ('description' in config) config.description = '[secret]';
    }
  }
  for (const provider of expected.content.providerSettings ?? []) {
    if ('env' in provider) provider.env = maskEnv(provider.env);
  }
  return expected;
}

export function connectFixtureJira(storage: StorageService, projectId: string) {
  return storage.replaceIntegrationConnection(
    {
      projectId,
      provider: 'jira',
      credentials: {
        provider: 'jira',
        siteUrl: JIRA_SITE,
        email: 'operator-fixture@example.test',
        token: integrationToken,
      },
    },
    async () => undefined,
  );
}

/** Leave registry controller and client parsing in place while blocking off-machine fetches. */
export function stubOperatorFetch() {
  const fetch = globalThis.fetch;
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === registryHost) {
      if (url.pathname === '/health') return new Response(null, { status: 200 });
      if (url.pathname === '/api/v1/templates') {
        return Response.json({ templates: [], total: 0, page: 1, limit: 50 });
      }
      return new Response(null, { status: 404 });
    }
    if (url.hostname === '127.0.0.1') return fetch(input, init);
    throw new Error(`Unexpected external fetch to ${url.origin}`);
  });
}

export async function seedSweepProvider(storage: StorageService) {
  return storage.createProvider({
    name: 'claude',
    env: { FIXTURE_PROVIDER_KEY: sweepSecrets.providerEnv },
    claudeLaunchSettingsJson: JSON.stringify({
      env: { FIXTURE_LAUNCH_KEY: sweepSecrets.launchEnv },
      apiKeyHelper: sweepSecrets.launchHelper,
    }),
  });
}

interface SweepIds {
  projectId: string;
  workspaceId: string;
  statusId: string;
  agentId: string;
  profileId: string;
  configId: string;
  providerId: string;
}

export async function seedSweepInputs(api: ApiTestApp, ids: SweepIds, origin: string) {
  const { app, storage } = api;
  const { projectId } = ids;
  const setup = await app.inject({
    method: 'POST',
    url: '/api/vault/setup',
    payload: { mode: 'recovery' },
  });
  expect(setup.statusCode).toBe(200);
  const vaultStatus = await app.inject('/api/vault/status');
  expect(vaultStatus.statusCode).toBe(200);
  const { recoveryCode } = vaultStatus.json<{ recoveryCode: string }>();
  expect(recoveryCode).toEqual(expect.any(String));
  const vaultEntry = await app.inject({
    method: 'POST',
    url: '/api/vault/entries',
    payload: {
      projects: [{ projectId, mode: 'all' }],
      name: 'FIXTURE_SWEEP_VALUE',
      kind: 'secret',
      description: 'Operator sweep secret entry.',
      value: sweepSecrets.vaultEntry,
    },
  });
  expect(vaultEntry.statusCode).toBe(201);
  const vaultEntryId = vaultEntry.json<{ id: string }>().id;
  const providerLogin = await app.get(ProviderAuthVaultService).createStatic({
    provider: 'claude',
    label: 'Operator sweep login',
    token: sweepSecrets.providerLogin,
  });
  const vmProvider = await storage.createVmProviderConnection({
    kind: 'proxmox',
    name: 'Operator sweep VM provider',
    apiUrl: `${origin.replace('http:', 'https:')}/api2/json`,
    node: 'lab',
    pool: 'devchain',
    storage: 'local-lvm',
    imageStorage: 'local',
    bridge: 'vmbr0',
    vmidMin: 100,
    vmidMax: 200,
    namePrefix: 'devchain-',
    tag: 'devchain',
    sslFingerprint: 'AB'.repeat(32),
    tokenId: 'fixture@pve!devchain',
    tokenSecret: sweepSecrets.vmProviderToken,
  });
  const integration = await connectFixtureJira(storage, projectId);
  const settings = app.get(SettingsService);
  await settings.updateSettings({ registry: { url: fixtureRegistryUrls.credentials } });
  await settings.setProjectTemplateMetadata(projectId, {
    ...fixtureRegistryMetadata,
    registryUrl: fixtureRegistryUrls.query,
  });
  const probeAddress = origin.replace('http:', 'https:');
  const remote = await storage.createRemote({
    kind: 'address',
    name: 'Operator sweep VM',
    baseUrl: probeAddress,
  });
  await app.get(RemoteApiKeyService).save(remote.id, sweepSecrets.remoteApiKey);
  const remoteOperation = await storage.createRemoteOperation({
    kind: 'update_host',
    remoteId: remote.id,
    projectId: null,
    steps: [],
    details: {},
  });
  const epic = await storage.createEpic({
    projectId,
    statusId: ids.statusId,
    title: 'Operator sweep epic',
    description: null,
    tags: [],
    data: {},
  });
  const prompt = await storage.createPrompt({
    projectId,
    title: 'Operator sweep prompt',
    content: 'Fixture instructions.',
    tags: [HOW_IT_WORKS_TAG],
  });
  const skill = await app.get(SkillsService).upsertSkill(fixtureSkill.slug, {
    source: fixtureSkill.source,
    name: fixtureSkill.name,
    instructionContent: 'Fixture skill.',
  });
  const sessionId = randomUUID();
  const timestamp = '2026-01-01T10:00:00.000Z';
  api.sqlite
    .prepare(
      `INSERT INTO sessions (id, agent_id, provider_name_at_launch, status, started_at, created_at, updated_at)
       VALUES (?, ?, 'claude', 'stopped', ?, ?, ?)`,
    )
    .run(sessionId, ids.agentId, timestamp, timestamp, timestamp);

  const reports = api.app.get(AgentReportStore);
  const owner = reports.owner(sessionId);
  const reportId =
    owner &&
    reports.capture(owner, {
      turnId: 'sweep-turn',
      completedAt: timestamp,
      text: 'Synthetic owner reply.',
    });
  if (!reportId) throw new Error('Could not seed the owner report');

  return {
    secrets: { ...sweepSecrets, recoveryCode },
    providerLoginId: providerLogin.id,
    ids: {
      ...ids,
      connectionId: integration.id,
      epicId: epic.id,
      operationId: remoteOperation.id,
      promptId: prompt.id,
      remoteId: remote.id,
      sessionId,
      reportId,
      skillId: skill.id,
      vaultEntryId,
      vmProviderId: vmProvider.id,
    },
    epoch: String(integration.generation),
    probeAddress,
  };
}

type SweepFixture = Awaited<ReturnType<typeof seedSweepInputs>> & {
  rootPath: string;
  templatePath: string;
  templateVersion: string;
  status: Pick<Status, 'label' | 'color' | 'position'>;
};

function declaredInputs<T>(schema: OperationCatalogEntry['query'], values: Record<string, T>) {
  return Object.fromEntries(
    Object.entries(values).filter(([key]) =>
      Object.hasOwn(schema?.jsonSchema.properties ?? {}, key),
    ),
  );
}

export function readArgsForFixture(
  operation: OperationCatalogEntry,
  fixture: SweepFixture,
): { args: OperationCallArgs } | { missing: 'id' | 'input' } | undefined {
  if (typeof operation.effect !== 'function' && operation.effect !== 'read') return undefined;
  const { ids, epoch, rootPath, templatePath, templateVersion, probeAddress, status } = fixture;
  const { domain, path } = operation;
  const entityIds: Record<string, string> = {
    agents: ids.agentId,
    comments: ids.epicId,
    epics: ids.epicId,
    profiles: ids.profileId,
    projects: ids.projectId,
    prompts: ids.promptId,
    providers: ids.providerId,
    'provider-configs': ids.configId,
    remotes: ids.remoteId,
    skills: ids.skillId,
    statuses: ids.statusId,
    'vm-providers': ids.vmProviderId,
    worktrees: ids.projectId,
  };
  const id = path.startsWith('/api/vault/entries/')
    ? ids.vaultEntryId
    : path.startsWith('/api/sessions/:id')
      ? ids.sessionId
      : entityIds[domain];
  const parameters: Record<string, string | undefined> = {
    ...ids,
    id,
    provider: 'jira',
    taskId: fixtureTaskId,
    slug: bundledTemplateSlug,
    version: templateVersion,
    source: fixtureSkill.source,
    name: fixtureSkill.name,
    operationId: domain === 'remotes' ? ids.operationId : undefined,
    // A built-in action type, so `actions.get` needs no seeded entity.
    type: domain === 'actions' ? 'send_agent_message' : undefined,
  };
  const params: Record<string, string> = {};
  for (const name of operation.pathParams) {
    const value = parameters[name];
    if (value !== undefined) params[name] = value;
  }
  const query = declaredInputs(operation.query, {
    ...ids,
    sourceSessionId: ids.sessionId,
    expectedAgentId: ids.agentId,
    path: rootPath,
    timeZone: 'UTC',
    scopeKey: fixtureScopeKey,
    base: 'HEAD',
    head: 'HEAD',
    since: '0',
    ...(operation.id === 'preflight.check' && { projectPath: rootPath, all: 'true' }),
    ...(operation.id === 'projects.import' && { dryRun: 'true' }),
  });
  const { label, color, position } = status;
  const bodies: Record<string, object> = {
    'epics.count-children-by-status-batch': { projectId: ids.projectId, parentIds: [ids.epicId] },
    'code.get-tree': { projectId: ids.projectId },
    'code.list-files': { projectId: ids.projectId },
    'code.read-file': { projectId: ids.projectId, path: 'README.md' },
    'code.search': { projectId: ids.projectId, text: 'README' },
    'templates.preview': { templatePath },
    'projects.preview-setup': { templatePath },
    'projects.preview-template-upgrade': { targetVersion: templateVersion },
    'projects.import': { statuses: [{ label, color, position }] },
    'integrations.list-task-links': {
      items: [{ scopeKey: fixtureScopeKey, taskId: fixtureTaskId }],
    },
    'remotes.probe': { address: probeAddress, checkSsh: false },
  };
  const body =
    bodies[operation.id] ??
    declaredInputs(operation.body, {
      epicIds: [ids.epicId],
      projectIds: [ids.projectId],
      remoteId: ids.remoteId,
      timeZone: 'UTC',
      path: rootPath,
      pattern: 'fixture-*',
      slugs: [fixtureSkill.slug],
    });
  const headers = declaredInputs(operation.headers, { 'x-devchain-connection-epoch': epoch });
  const args: OperationCallArgs = {
    operation: operation.id,
    ...(Object.keys(params).length > 0 && { params }),
    ...(Object.keys(query).length > 0 && { query }),
    ...(Object.keys(body).length > 0 && { body }),
    ...(Object.keys(headers).length > 0 && { headers }),
    ...(operation.routing === 'project' && { target: { projectId: ids.projectId } }),
  };
  if (typeof operation.effect === 'function' && operation.effect(args) !== 'read') return undefined;
  if (Object.keys(params).length !== operation.pathParams.length) return { missing: 'id' };
  if (
    operation.query?.validate(query).valid === false ||
    operation.body?.validate(body).valid === false ||
    operation.headers?.validate(headers).valid === false
  ) {
    return { missing: 'input' };
  }
  return { args };
}
