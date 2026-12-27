import { once } from 'node:events';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { fixtureTls } from '../../common/test/tls-fixture';
import { RemoteApiKeyService } from '../remotes/auth/remote-api-key.service';
import { RemoteHealthService } from '../remotes/services/remote-health.service';
import { RemoteIntegrationPushService } from '../remotes/services/remote-integration-push.service';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { OperationCatalog, type OperationCatalogEntry } from './operation-catalog';
import type { ScopedOperatorCaller } from './operator-scoped-caller';
import { stubOperatorFetch } from './operator-mcp-sweep.fixture';
import { OperatorMcpService, type OperatorCaller } from './operator-mcp.service';
import type { OperationCallArgs } from './operator-mcp.tools';

type JsonSchema = {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  format?: string;
  pattern?: string;
  minimum?: number;
  minLength?: number;
  minItems?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

/** Puts each referenced property of the schema in its place. */
function readSchema(source: { jsonSchema: object }): JsonSchema {
  const root = source.jsonSchema as JsonSchema;
  return JSON.parse(JSON.stringify(root), (_key, value) => {
    const [, name] = /^#\/properties\/(\w+)$/.exec(value?.$ref) ?? [];
    return name ? root.properties?.[name] : value;
  });
}

/** The first choice of a schema, together with all its other parts. */
function flat({ anyOf, oneOf, allOf = [], ...schema }: JsonSchema): JsonSchema {
  const parts = [...(anyOf ?? oneOf ?? []).slice(0, 1), ...allOf].map(flat);
  return parts.reduce(
    (whole, part) => ({
      ...whole,
      ...part,
      properties: { ...whole.properties, ...part.properties },
      required: [...(whole.required ?? []), ...(part.required ?? [])],
    }),
    schema,
  );
}

const missing = '00000000-0000-4000-8000-000000000000';
const formats: Record<string, string> = {
  uuid: missing,
  uri: 'https://example.invalid',
  'date-time': '2026-01-01T00:00:00.000Z',
};
/** The first one that a pattern accepts. */
const texts = [
  'x',
  '1',
  '1.0.0',
  'backup-1',
  '2026-01-01',
  '#112233',
  missing,
  'a'.repeat(40),
  'a'.repeat(64),
];

// Real routes, storage and TLS: only a request that arrives at the VM shows that a Home operation
// contacts it, and only the complete catalog shows that no operation is forgotten.
describe('Operator operations while a VM waits for its proof', () => {
  let api: ApiTestApp;
  let vm: ReturnType<typeof createServer>;
  let external: ReturnType<typeof stubOperatorFetch>;
  let requests: string[];
  let ids: Record<'remoteId' | 'projectId' | 'operationId' | 'epicId' | 'linkId', string>;

  beforeEach(async () => {
    requests = [];
    vm = createServer({ cert: fixtureTls.cert, key: fixtureTls.key }, (input, output) => {
      // Home sends its settings to each VM by itself.
      if (!input.url!.includes('/operator-public-settings/')) requests.push(input.url!);
      output.setHeader('content-type', 'application/json');
      if (input.url === '/api/host/integrations') {
        void json(input).then((body) => {
          const { revision } = body as { revision: string };
          output.end(JSON.stringify({ revision, seededProjectIds: [ids.projectId] }));
        });
      } else if (input.method === 'DELETE' && input.url!.endsWith('/' + ids.linkId)) {
        // In the real app, the next pull from the VM removes the row at home.
        api.sqlite.prepare('DELETE FROM external_task_links WHERE id = ?').run(ids.linkId);
        output.writeHead(204).end();
      } else output.end('{"items":[],"total":0}');
    });
    vm.listen(0, '127.0.0.1');
    await once(vm, 'listening');
    external = stubOperatorFetch();
    api = await createApiTestApp();
    const online = { online: true, versionMatches: true, apiKeyRejected: false };
    jest
      .spyOn(api.app.get(RemoteHealthService), 'getState')
      .mockReturnValue(online as ReturnType<RemoteHealthService['getState']>);
    jest.spyOn(api.app.get(RemoteApiKeyService), 'get').mockResolvedValue('key');
    const project = seedRemoteProject(api.sqlite);
    const { projectId } = project;
    const remote = await api.storage.createRemote({
      name: 'VM',
      baseUrl: 'https://127.0.0.1:' + (vm.address() as AddressInfo).port,
      kind: 'address',
      tlsCertificate: fixtureTls.cert,
    });
    await api.storage.createRemoteProjectBinding({ projectId, remoteId: remote.id });
    await api.storage.updateRemoteProjectBinding(projectId, { state: 'remote' });
    await api.app.get(ProjectWriteGate).refresh();
    api.app.get(RemoteIntegrationPushService).noteReport(remote.id, {
      kind: 'status',
      status: {
        appliedRevision: '',
        cacheReady: true,
        cacheUnavailable: null,
        seededProjectIds: [],
      },
    });
    const operation = await api.storage.createRemoteOperation({
      kind: 'update_host',
      remoteId: remote.id,
      projectId: null,
      steps: [],
      details: {},
    });
    await api.storage.updateRemoteOperation(operation.id, { state: 'failed' });
    ids = {
      remoteId: remote.id,
      projectId,
      operationId: operation.id,
      epicId: project.rootEpicId,
      linkId: project.externalLinkId,
    };
  });
  afterEach(async () => {
    await api?.close();
    vm.closeAllConnections();
    await new Promise((resolve) => vm.close(resolve));
    external.mockRestore();
    jest.restoreAllMocks();
  });

  /** A value for each input name. An ID of the VM wins, because it can lead to the VM. */
  function sample(name: string, declared: JsonSchema = {}): unknown {
    const schema = flat(declared);
    const id = (ids as Record<string, string>)[name.replace(/s$/, '')];
    const type = [schema.type].flat()[0];
    if (type === 'array') return schema.minItems || id ? [id ?? sample(name, schema.items)] : [];
    if (id) return id;
    if ('const' in schema) return schema.const;
    if (schema.enum) return schema.enum[0];
    switch (type) {
      case 'object':
        return sampleObject(schema);
      case 'integer':
      case 'number':
        return schema.minimum ?? 1;
      case 'boolean':
        return true;
      case 'null':
        return null;
    }
    const pattern = new RegExp(schema.pattern ?? '');
    const text = [formats[schema.format ?? ''], ...texts, 'x'.repeat(schema.minLength ?? 1)];
    return text.find(
      (value) => value && pattern.test(value) && value.length >= (schema.minLength ?? 1),
    );
  }
  function sampleObject(schema: JsonSchema) {
    const { properties = {}, required = [] } = flat(schema);
    return Object.fromEntries(
      Object.entries(properties)
        .filter(([name]) => required.includes(name) || name.replace(/s$/, '') in ids)
        .map(([name, schema]) => [name, sample(name, schema)]),
    );
  }
  function inputFor(operation: OperationCatalogEntry): OperationCallArgs {
    const { path, pathParams, routing, query, body, headers } = operation;
    const owner = /^\/api\/(remotes|projects|epics)\/:id/.exec(path)?.[1];
    const id =
      owner === 'remotes' ? ids.remoteId : owner === 'projects' ? ids.projectId : ids.epicId;
    const params = pathParams.map((name) => [name, name === 'id' ? id : sample(name)]);
    return {
      operation: operation.id,
      ...(params.length > 0 && { params: Object.fromEntries(params) }),
      ...(query && { query: sampleObject(readSchema(query)) as OperationCallArgs['query'] }),
      ...(body && { body: sampleObject(readSchema(body)) }),
      ...(headers && {
        headers: sampleObject(readSchema(headers)) as OperationCallArgs['headers'],
      }),
      ...(routing === 'project' && { target: { projectId: ids.projectId } }),
    };
  }
  async function call(operation: OperationCatalogEntry, caller: OperatorCaller) {
    const input = inputFor(operation);
    const effect =
      typeof operation.effect === 'function' ? operation.effect(input) : operation.effect;
    const tool = effect === 'destructive' ? 'destroy' : effect;
    const before = requests.length;
    const result = await api.app
      .get(OperatorMcpService)
      .callTool('devchain_operations_' + tool, input, caller);
    const [content] = result.content;
    const text = content.type === 'text' ? content.text : '';
    return {
      code: result.isError ? (JSON.parse(text).code as string) : 'ok',
      reached: requests.slice(before),
    };
  }

  const accepted = { kind: 'token', held: nothingHeld, isAdmitted: () => true } as const;
  // Another new VM waits too, and comes first.
  const held = () => ({ remoteIds: new Set([missing, ids.remoteId]), code: false });
  const waiting = { ...accepted, held };
  function appWithFull(): ScopedOperatorCaller {
    const selection = { kind: 'entire' } as const;
    const authority: ScopedOperatorCaller['authority'] = {
      context: {
        accountId: 'owner',
        homeInstanceId: missing,
        connectionTag: 'app',
        permission: 'operator.control',
        policy: { v: 1, approved: selection, effective: selection, revision: 1 },
      },
      owner: { kind: 'home', held: { ...held(), projects: new Map() } },
    };
    return { kind: 'oauth', authority, currentAuthority: () => authority };
  }
  const find = (id: string) => {
    const operation = api.app.get(OperationCatalog).get(id);
    if (!operation) throw new Error('No operation ' + id);
    return operation;
  };

  /** Some operations answer first and contact the VM after that. */
  async function settle() {
    for (let seen = -1; seen !== requests.length; ) {
      seen = requests.length;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Without this, a stand-in that nobody contacts would let the sweep below pass.
  it('contacts an accepted VM for operations that run at home', async () => {
    for (const id of [
      'projects.get-docker-sync-state',
      'projects.list-file-sync-failures',
      'projects.plan-docker-import',
      'projects.preview-file-sync-pattern',
      'projects.suggest-file-sync-exclusions',
      'projects.verify-docker-user-fix',
      'remotes.get-git-owner',
      'remotes.get-shared-vm',
      'remotes.dismiss-notice',
      'remotes.notify-shared-vm',
      'remotes.reset-api-key',
    ]) {
      const before = requests.length;
      await call(find(id), accepted);
      await settle();
      expect({ id, contacts: requests.length > before }).toEqual({ id, contacts: true });
    }
  }, 60_000);

  it('unlinks an external task on an accepted VM', async () => {
    const { code, reached } = await call(find('epics.unlink-external-source'), accepted);
    expect(code).toBe('ok');
    expect(reached).toContainEqual(expect.stringMatching(ids.linkId + '$'));
  });

  it.each<[string, () => OperatorCaller]>([
    ['link', () => waiting],
    ['helper', () => ({ ...waiting, kind: 'helper', kid: 'helper' })],
    ['app with Full', appWithFull],
  ])(
    'contacts a waiting VM for the %s only to check all provider CLIs',
    async (_name, caller) => {
      const invalid: string[] = [];
      for (const operation of api.app.get(OperationCatalog).list()) {
        const { code, reached } = await call(operation, caller());
        // This check asks every VM and names none.
        if (operation.id === 'provider-clis.check-versions') {
          await settle();
          requests.length = 0;
        } else expect({ id: operation.id, reached }).toEqual({ id: operation.id, reached: [] });
        if (code === 'VALIDATION_ERROR') invalid.push(operation.id);
      }
      await settle();
      expect(requests).toEqual([]);
      // An input that is not valid never gets to the check of the VM.
      expect(invalid).toEqual([]);
    },
    60_000,
  );

  it('goes on with an epic of a project at home', async () => {
    api.sqlite.prepare("UPDATE project_workspaces SET name = 'Other ' || id").run();
    ids.epicId = seedRemoteProject(api.sqlite).rootEpicId;
    expect((await call(find('epics.list-external-sources'), waiting)).code).toBe('ok');
  });

  it('holds an operation on the VM, which the input names only by its own ID', async () => {
    for (const id of ['remotes.retry-operation', 'remotes.cancel-operation'])
      expect((await call(find(id), waiting)).code).toBe('ACCESS_CHANGE_WAITS');
    expect((await call(find('remotes.get-operation'), accepted)).code).toBe('ok');
  });

  it('goes on with a project that still runs at home while it moves to the VM', async () => {
    await api.storage.updateRemoteProjectBinding(ids.projectId, { state: 'attaching' });
    expect(await call(find('epics.list'), waiting)).toEqual({ code: 'ok', reached: [] });
    expect((await call(find('projects.plan-docker-import'), waiting)).code).toBe(
      'ACCESS_CHANGE_WAITS',
    );
  });
});
