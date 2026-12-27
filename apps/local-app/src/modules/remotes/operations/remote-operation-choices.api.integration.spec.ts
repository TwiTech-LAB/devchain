import { ProxmoxClient } from '@devchain/proxmox-client';
import os from 'node:os';
import { getEnvConfig } from '../../../common/config/env.config';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { fixtureTls } from '../../../common/test/tls-fixture';
import { certificateFingerprint } from '../../../common/tls/certificate';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { RemotesService } from '../services/remotes.service';
import { RemoteHostClient } from './remote-host.client';
import { RemoteOperationRunner } from './remote-operation.runner';
import { VM_SIGN_INS_LOST_TEXT } from '../dtos/shared-vm.dto';

jest.mock('node:os', () => {
  const actual = jest.requireActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    // Storage credentials created inside createApiTestApp belong to its temporary home.
    homedir: () => process.env.HOME ?? actual.homedir(),
  };
});

// HTTP injection and the real SQLite store catch choices lost before background dispatch.
describe('Remote operation choices over HTTP', () => {
  const user = 'operation-fixture';
  const homePath = '/home/operation-fixture';
  const vmIdentity = '12345678-1234-4123-8123-123456789abc';
  const fingerprint = certificateFingerprint(fixtureTls.cert);
  const vmid = 150;
  const vmSpec = { cores: 4, memory: 8192, disk: 64 };
  let api: ApiTestApp;
  let runner: RemoteOperationRunner;

  beforeAll(async () => {
    api = await createApiTestApp();
    runner = api.app.get(RemoteOperationRunner);
    // Shutdown stops worker steps while start() still persists the complete initial row.
    runner.onApplicationShutdown();
    jest.spyOn(os, 'homedir').mockReturnValue(homePath);
    jest.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), username: user });

    const client = api.app.get(RemoteHostClient);
    jest.spyOn(client, 'sharedVmRoster').mockResolvedValue({
      instances: [
        {
          user,
          port: getEnvConfig().PORT,
          version: null,
          connectedCount: 0,
          connectedProjectIds: [],
        },
      ],
    });

    const proxmox = api.app.get(ProxmoxClient);
    jest.spyOn(proxmox, 'request').mockImplementation(async (_target, { path }) => {
      switch (path) {
        case '/api2/json/cluster/resources?type=vm':
          return [{ vmid, node: 'lab-node' }];
        case '/api2/json/nodes/lab-node/qemu/150/config':
          return { name: 'dc-existing', tags: 'devchain', smbios1: `uuid=${vmIdentity}` };
        case '/api2/json/pools/devchain':
          return { members: [{ vmid }] };
        default:
          throw new Error(`Unexpected Proxmox request: ${path}`);
      }
    });
  });

  afterAll(async () => {
    try {
      await api?.close();
    } finally {
      jest.restoreAllMocks();
    }
  });

  async function postOperation(url: string, payload: Record<string, unknown>) {
    const response = await api.app.inject({ method: 'POST', url, payload });
    expect({ status: response.statusCode, body: response.json() }).toMatchObject({ status: 202 });
    const { id } = response.json<Pick<RemoteOperation, 'id'>>();
    await runner.whenIdle(id);
    return api.storage.getRemoteOperation(id);
  }

  function createAddressRemote(name: string) {
    return api.storage.createRemote({
      name,
      kind: 'address',
      baseUrl: `https://${name}.example.test:${getEnvConfig().PORT}`,
    });
  }

  function createVmConnection(name: string) {
    return api.storage.createVmProviderConnection({
      kind: 'proxmox',
      name,
      apiUrl: `https://${name}.example.test`,
      node: 'lab-node',
      pool: 'devchain',
      storage: 'local-lvm',
      imageStorage: 'local',
      bridge: 'vmbr0',
      vmidMin: 100,
      vmidMax: 200,
      namePrefix: 'dc-',
      tag: 'devchain',
      sslFingerprint: fingerprint,
      tokenId: 'fixture@pve!devchain',
      tokenSecret: 'fixture-token',
    });
  }

  async function createManagedRemote(name: string) {
    const connection = await createVmConnection(name);
    return api.storage.createRemote({
      name,
      kind: 'proxmox',
      baseUrl: `https://${name}.example.test:${getEnvConfig().PORT}`,
      vmProviderConnectionId: connection.id,
      vmIdentity,
      vmSpec,
    });
  }

  function createClaudeEntry() {
    return api.storage.createProviderAuthEntry({
      provider: 'claude',
      kind: 'static',
      label: 'Fixture Claude login',
      payload: { payloadKind: 'env', envKey: 'ANTHROPIC_API_KEY', value: 'fixture-token' },
    });
  }

  it('stores the address claim provider choices and pins the approved certificate', async () => {
    const baseUrl = 'https://claim-address.example.test:3000';
    const entry = await createClaudeEntry();
    const discover = jest
      .spyOn(api.app.get(RemoteHostClient), 'discoverRuntime')
      .mockResolvedValue({ runtime: null, certificate: fixtureTls.cert });
    const approve = jest.spyOn(api.app.get(RemotesService), 'approveCertificate');
    try {
      const operation = await postOperation('/api/remotes/claim', {
        baseUrl,
        certificateFingerprint: fingerprint.toLowerCase(),
        providerAuth: { Claude: `reuse:${entry.id}`, codex: 'generate', agy: 'skip' },
      });

      expect(operation).toMatchObject({
        kind: 'claim',
        details: { bootstrapUrl: baseUrl, tlsCertificate: fixtureTls.cert },
      });
      expect(operation.details.providerAuth).toEqual({
        claude: { choice: 'reuse', entryId: entry.id },
        codex: { choice: 'generate' },
        agy: { choice: 'skip' },
      });
      // The certificate store holds PEM. Assert the parsed hex passed to approval before it normalizes again.
      expect(approve).toHaveBeenCalledWith(baseUrl, fingerprint);
    } finally {
      approve.mockRestore();
      discover.mockRestore();
    }
  });

  it('stores empty provider choices for a claim by remote ID', async () => {
    const remote = await createAddressRemote('claim-by-id');
    const operation = await postOperation('/api/remotes/claim', { remoteId: remote.id });

    expect(operation).toMatchObject({
      kind: 'claim',
      remoteId: remote.id,
      details: { bootstrapUrl: remote.baseUrl },
    });
    expect(operation.details.providerAuth).toEqual({});
  });

  it('stores changed login choices with explicit and omitted force', async () => {
    const entry = await createClaudeEntry();
    const choices = [
      {
        label: 'explicit',
        input: { providerAuth: { codex: 'skip' }, force: true },
        expectedForce: true,
        provider: 'codex',
        choice: { choice: 'skip' },
      },
      {
        label: 'omitted',
        input: { providerAuth: { Claude: `reuse:${entry.id}` } },
        expectedForce: false,
        provider: 'claude',
        choice: { choice: 'reuse', entryId: entry.id },
      },
    ];

    for (const { label, input, expectedForce, provider, choice } of choices) {
      const remote = await createAddressRemote(`logins-${label}`);
      const claim = await api.storage.createRemoteOperation({
        kind: 'claim',
        remoteId: remote.id,
        projectId: null,
        steps: [],
        details: { userName: user, homePath, port: getEnvConfig().PORT, providerAuth: {} },
      });
      await api.storage.updateRemoteOperation(claim.id, { state: 'done' });

      const operation = await postOperation(`/api/remotes/${remote.id}/logins`, input);

      expect(operation).toMatchObject({ kind: 'update_logins', remoteId: remote.id });
      expect(operation.details.force).toBe(expectedForce);
      expect(operation.details.changedProviders).toEqual([provider]);
      expect(operation.details.providerAuth).toEqual({ [provider]: choice });
    }
  });

  it('stores the Docker item ID and data-only mode for attach', async () => {
    const remote = await createAddressRemote('attach-docker');
    const project = await api.storage.createProject({
      name: 'Docker project',
      description: null,
      rootPath: api.rootDir,
      isTemplate: false,
    });
    const docker = { items: [{ id: 'c1', mode: 'data-only' }] };
    const operation = await postOperation(`/api/remotes/${remote.id}/attach`, {
      projectId: project.id,
      docker,
    });

    expect(operation).toMatchObject({ kind: 'attach', remoteId: remote.id, projectId: project.id });
    expect(operation.details.dockerSelection).toEqual(docker);
  });

  it('stores the prefixed VM name and requested CPU, memory, and disk', async () => {
    const connection = await createVmConnection('create-vm');
    const operation = await postOperation(`/api/vm-providers/${connection.id}/create-vm`, {
      name: 'alpha',
      ...vmSpec,
    });

    expect(operation).toMatchObject({
      kind: 'create_vm',
      details: { vmName: 'dc-alpha', connectionId: connection.id, spec: vmSpec },
    });
    expect(operation.details.providerAuth).toEqual({});
  });

  it('stores explicit force for VM reset', async () => {
    const remote = await createManagedRemote('reset-vm');
    const operation = await postOperation(`/api/remotes/${remote.id}/reset`, { force: true });

    expect(operation).toMatchObject({
      kind: 'reset_vm',
      remoteId: remote.id,
      details: { force: true, signInWarning: VM_SIGN_INS_LOST_TEXT },
    });
  });

  it('keeps the sign-in warning on a failed Reset and after its Retry', async () => {
    const remote = await createManagedRemote('reset-retry');
    const { id } = await postOperation(`/api/remotes/${remote.id}/reset`, {});
    await api.storage.updateRemoteOperation(id, { state: 'failed' });

    const read = await api.app.inject({ method: 'GET', url: `/api/remotes/operations/${id}` });
    expect(read.json()).toMatchObject({
      state: 'failed',
      details: { signInWarning: VM_SIGN_INS_LOST_TEXT },
    });
    const retried = await postOperation(`/api/remotes/operations/${id}/retry`, {});

    expect(retried.details.signInWarning).toBe(VM_SIGN_INS_LOST_TEXT);
  });

  it('gives a Destroy without a VM to delete no sign-in warning', async () => {
    const remote = await createManagedRemote('destroy-nothing');
    const create = await api.storage.createRemoteOperation({
      kind: 'create_vm',
      remoteId: remote.id,
      projectId: null,
      details: {},
      steps: [],
    });
    await api.storage.updateRemoteOperation(create.id, { state: 'failed' });
    await api.storage.updateRemoteVmIdentity(remote.id, null);

    const operation = await postOperation(`/api/remotes/${remote.id}/destroy-vm`, {});

    expect(operation.details).not.toHaveProperty('signInWarning');
  });

  it('stores explicit and default force values for VM destroy', async () => {
    const forced = await createManagedRemote('destroy-forced');
    const normal = await createManagedRemote('destroy-default');

    const withForce = await postOperation(`/api/remotes/${forced.id}/destroy-vm`, { force: true });
    const withoutForce = await postOperation(`/api/remotes/${normal.id}/destroy-vm`, {});

    expect(withForce).toMatchObject({
      kind: 'destroy_vm',
      remoteId: forced.id,
      details: { force: true, signInWarning: VM_SIGN_INS_LOST_TEXT },
    });
    expect(withoutForce).toMatchObject({
      kind: 'destroy_vm',
      remoteId: normal.id,
      details: { force: false, signInWarning: VM_SIGN_INS_LOST_TEXT },
    });
  });
});
