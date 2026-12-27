import { sharedVmGuardStub } from '../../../common/test/shared-vm.stub';
import { X509Certificate } from 'node:crypto';
import { DockerImportInventoryStore } from './docker-import-inventory.store';
import type Database from 'better-sqlite3';
import { ZodError } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { resetEnvConfig } from '../../../common/config/env.config';
import { fixtureTls, otherTls } from '../../../common/test/tls-fixture';
import { AppError, ConflictError, NotFoundError } from '../../../common/errors/error-types';
import type { ProviderAuthVaultService } from '../../provider-auth/provider-auth-vault.service';
import type { ProviderAuthWritebackService } from '../../provider-auth/provider-auth-writeback.service';
import type { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { RemoteOperation } from '../../storage/models/domain.models';
import type { ProxmoxVmLifecycleService } from '../../vm-providers/proxmox-vm-lifecycle.service';
import type { VmProvidersService } from '../../vm-providers/vm-providers.service';
import { CreateVmOperation } from './create-vm.operation';
import { RemoteOperationRunner } from './remote-operation.runner';
import type { RemoteOperationDefinition } from './remote-operation.types';
import { RemoteOperationsService } from './remote-operations.service';
import { ResetVmOperation } from './reset-vm.operation';
import { DetachOperation, type DetachDetails } from './detach.operation';
import { DestroyVmOperation } from './destroy-vm.operation';
import { RemoteHostClient } from './remote-host.client';
import { RemoteWorktreeGuard } from './remote-worktree-guard';
import { RemoteApiKeyService } from '../auth/remote-api-key.service';
import { RemoteSharedVmService } from '../services/remote-shared-vm.service';
import { RemoteSharedVmStore } from '../services/remote-shared-vm.store';
import { RemotePhoneListService } from '../services/remote-phone-list.service';
import type { RemoteHealthState } from '../ports/remote-health.port';
import { bytesToBase64, deriveKid } from '@devchain/shared';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { E2eeVmLinksStore } from '../../e2ee/services/e2ee-vm-links.store';
import { HomePhoneListSchema } from '../../e2ee/services/home-phone-list';
import * as hostApiKey from '../host-api-key';
import { VmOperationsService } from './vm-operations.service';
import { VmOperationsController } from './vm-operations.controller';
import { RemotesService } from '../services/remotes.service';
import { FakeFileSyncService } from '../../file-sync/testing/fake-file-sync.service';
import type { FileSyncService } from '../../file-sync/file-sync.service';
import { shareFolderId, shareId } from '../../file-sync/share-paths';
import { SharedFoldersLifecycle } from '../shared-folders/shared-folders.lifecycle';
import { SharedFoldersStore } from '../shared-folders/shared-folders.store';
import { SHARE_OPERATION_OPEN_MESSAGE } from './share-operation-lock';
import { ClaimOperation } from './claim.operation';
import { HostSshKeysService } from '../host/host-ssh-keys.service';
import { readFile } from 'node:fs/promises';
import { generateEd25519PublicKey } from '../../../common/test/ssh-key.fixture';

const SHA = 'a'.repeat(64);
const FAMILY_ID = '0f9982da-7b3c-4d23-a338-e304b128fd1b';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

jest.mock('node:os', () => {
  const actual = jest.requireActual('node:os');
  return {
    ...actual,
    userInfo: () => ({ username: 'alice' }),
    homedir: () => '/home/alice',
  };
});

describe('VM operation composition with fake Proxmox and bootstrap', () => {
  let sqlite: Database.Database;
  let inventory: DockerImportInventoryStore;
  let directory: string;
  let storage: LocalStorageService;
  let runner: RemoteOperationRunner;
  let operations: RemoteOperationsService;
  let detach: RemoteOperationDefinition;
  let vmOperations: VmOperationsService;
  let sharedVm: ReturnType<typeof sharedVmGuardStub>;
  let sharedVmStore: RemoteSharedVmStore;
  let worktrees: Pick<
    RemoteWorktreeGuard,
    'assertRemoteHandoff' | 'freezeRemoteEmpty' | 'thawRemoteAdmission'
  >;
  let remotes: RemotesService;
  let sharedFolders: SharedFoldersStore;
  let homeFolders: FakeFileSyncService;
  let connectionId: string;
  let nextVmid: number;
  let imageImported: boolean;
  let templateReady: boolean;
  let fakeVms: Map<number, { identity: string; name: string; operationId: string }>;
  let calls: string[];
  let cloneGate: ReturnType<typeof gate> | null;
  let cloneEntered: (() => void) | null;
  let updateGate: ReturnType<typeof gate> | null;
  let updateEntered: (() => void) | null;
  let pullGate: ReturnType<typeof gate> | null;
  let pullEntered: (() => void) | null;
  let hostOffline: boolean;
  let loseDestroyResponse: boolean;
  let vmidCollision: boolean;
  let rejectOwnership: boolean;
  let destroyGate: ReturnType<typeof gate> | null;
  let destroyEntered: (() => void) | null;
  let failClaim: boolean;
  let failNextImageHead: boolean;
  let loseCloneResponse: boolean;
  let appliedSshKeys: string[][];
  let homeDevices: E2eeDeviceStoreService;
  let links: E2eeVmLinksStore;
  let phoneList: RemotePhoneListService;
  /** No VM answers about its phones unless a test starts one. */
  let phoneHost: Pick<RemoteHostClient, 'getPhones' | 'putPhones'>;
  let claims: Array<{ remoteId: string; providerAuth: Record<string, unknown> }>;

  const family = {
    provider: 'codex',
    entryId: FAMILY_ID,
    lastWritebackAt: '2026-09-24T10:00:00.000Z',
  };

  /** Each VM has its own certificate, so a reset VM's certificate differs from the old one. */
  const vmCertificate = (vmid: number) => (vmid % 2 === 1 ? fixtureTls.cert : otherTls.cert);

  async function settle(started: RemoteOperation): Promise<RemoteOperation> {
    await runner.whenIdle(started.id);
    return storage.getRemoteOperation(started.id);
  }

  beforeEach(async () => {
    process.env.HOST_IMAGE_URL = 'https://images.example/devchain-host-1.4.0.qcow2';
    process.env.HOST_IMAGE_SHA256 = SHA;
    resetEnvConfig();
    directory = mkdtempSync(join(tmpdir(), 'devchain-vm-operations-'));
    const database = createTestDatabase();
    sqlite = database.sqlite;
    const { db } = database;
    inventory = new DockerImportInventoryStore(db);
    storage = new LocalStorageService(
      db,
      new IntegrationCredentialCipher({
        secretDirectory: directory,
        machineIdentity: 'vm-operations-test:u',
      }),
    );
    sharedVm = sharedVmGuardStub();
    sharedVmStore = new RemoteSharedVmStore(db);
    const connection = await storage.createVmProviderConnection({
      kind: 'proxmox',
      name: 'Lab',
      apiUrl: 'https://proxmox.example',
      node: 'hw',
      pool: 'devchain',
      storage: 'local-lvm',
      imageStorage: 'local',
      bridge: 'vmbr0',
      vmidMin: 100,
      vmidMax: 200,
      namePrefix: 'dc-',
      tag: 'devchain',
      sslFingerprint: SHA,
      tokenId: 'root@pam!devchain',
      tokenSecret: 'private-token',
    });
    connectionId = connection.id;
    nextVmid = 100;
    imageImported = false;
    templateReady = false;
    fakeVms = new Map([
      [199, { identity: 'outside-vm', name: 'other-vm', operationId: 'outside' }],
    ]);
    calls = [];
    cloneGate = null;
    cloneEntered = null;
    updateGate = null;
    updateEntered = null;
    pullGate = null;
    pullEntered = null;
    hostOffline = false;
    loseDestroyResponse = false;
    vmidCollision = false;
    rejectOwnership = false;
    destroyGate = null;
    destroyEntered = null;
    failClaim = false;
    failNextImageHead = false;
    loseCloneResponse = false;
    claims = [];
    appliedSshKeys = [];

    const lifecycle = {
      image: (url: string, sha256: string) => ({
        url,
        sha256,
        version: '1.4.0',
        filename: `devchain-host-1.4.0-${sha256}.qcow2`,
      }),
      assertReachable: async () => {
        calls.push('image-head');
        if (failNextImageHead) {
          failNextImageHead = false;
          throw new Error('Image HEAD failed');
        }
      },
      plan: async () => {
        calls.push('nextid');
        return { templateVmid: 100, vmid: ++nextVmid };
      },
      ensureImage: async () => {
        if (!imageImported) {
          calls.push('download');
          imageImported = true;
        }
        return 'local:import/image.qcow2';
      },
      ensureTemplate: async () => {
        if (!templateReady) {
          calls.push('template');
          templateReady = true;
        }
        return 100;
      },
      clone: async (
        _connectionId: string,
        _template: number,
        vmid: number,
        name: string,
        operationId: string,
      ) => {
        if (vmidCollision) {
          vmidCollision = false;
          throw new ConflictError('The selected clone VMID belongs to another VM.', {
            code: 'VMID_TAKEN',
          });
        }
        calls.push(`clone:${vmid}`);
        fakeVms.set(vmid, { identity: `vm-${vmid}`, name, operationId });
        if (loseCloneResponse) {
          loseCloneResponse = false;
          throw new Error('Clone response was lost');
        }
        cloneEntered?.();
        await cloneGate?.promise;
        return `vm-${vmid}`;
      },
      configure: async () => {
        calls.push('configure');
      },
      start: async () => {
        calls.push('start');
      },
      waitIp: async (_connectionId: string, vmid: number, port: number) => {
        calls.push('wait-ip');
        return {
          address: `https://127.0.0.${vmid - 100}:${port}`,
          bootstrapUrl: `https://127.0.0.${vmid - 100}:3000`,
        };
      },
      readCertificate: async (_connectionId: string, vmid: number) => vmCertificate(vmid),
      isOperationClone: async (
        _connectionId: string,
        vmid: number,
        name: string,
        operationId: string,
      ) => {
        const vm = fakeVms.get(vmid);
        return vm?.name === name && vm.operationId === operationId;
      },
      destroyCreated: async (
        _connectionId: string,
        vmid: number,
        name: string,
        operationId: string,
      ) => {
        const vm = fakeVms.get(vmid);
        if (vm && vm.name === name && vm.operationId === operationId) fakeVms.delete(vmid);
        else if (vm) throw new ConflictError('Destroy guard refused the other VM.');
        calls.push(`cleanup:${vmid}`);
      },
    } as unknown as ProxmoxVmLifecycleService;
    const providers = {
      checkPermissions: async () => {
        calls.push('permissions');
        return { ok: true, missing: [] };
      },
      forConnection: async () => ({
        getOwnedVm: async (identity: string) => {
          const entry = [...fakeVms].find(([, vm]) => vm.identity === identity);
          if (!entry) throw new NotFoundError('VM', identity);
          if (entry[0] === 199 || rejectOwnership)
            throw new ConflictError('Destroy guard refused.');
          return { vmid: entry[0], name: entry[1].name };
        },
        assertOwnedVmIdentity: async (identity: string) => {
          const entry = [...fakeVms].find(([, vm]) => vm.identity === identity);
          if (!entry) throw new NotFoundError('VM', identity);
          if (entry[0] === 199 || rejectOwnership)
            throw new ConflictError('Destroy guard refused.');
          return entry[0];
        },
        assertOwnedVmid: async (vmid: number) => {
          if (!fakeVms.has(vmid)) throw new NotFoundError('VM', String(vmid));
          if (vmid === 199 || rejectOwnership) throw new ConflictError('Destroy guard refused.');
        },
        destroyVm: async (identity: string) => {
          const entry = [...fakeVms].find(([, vm]) => vm.identity === identity);
          if (!entry) throw new NotFoundError('VM', identity);
          if (entry[0] === 199) throw new ConflictError('Destroy guard refused.');
          destroyEntered?.();
          await destroyGate?.promise;
          fakeVms.delete(entry[0]);
          calls.push(`destroy:${identity}`);
          if (loseDestroyResponse) {
            loseDestroyResponse = false;
            throw new Error('Delete response was lost');
          }
        },
        destroyOwnedVmid: async (vmid: number) => {
          if (!fakeVms.has(vmid)) throw new NotFoundError('VM', String(vmid));
          if (vmid === 199 || rejectOwnership) throw new ConflictError('Destroy guard refused.');
          fakeVms.delete(vmid);
          calls.push(`destroy-vmid:${vmid}`);
        },
      }),
    } as unknown as VmProvidersService;
    const vault = {
      get: async (id: string) =>
        id === FAMILY_ID
          ? { id, provider: 'codex', kind: 'family', label: 'Codex' }
          : storage.getProviderAuthEntry(id),
      familiesOfRemote: async () => [family],
    } as unknown as ProviderAuthVaultService;
    const writeback = {
      pullFamiliesNow: async () => {
        calls.push('pull-families');
        pullEntered?.();
        await pullGate?.promise;
        return { pulled: !hostOffline, families: [family] };
      },
    } as unknown as ProviderAuthWritebackService;
    // The stub stands in for the VM's own claimed DevChain, so its claim check passes.
    const sshService = new HostSshKeysService(
      { assertClaimedHost: () => undefined } as never,
      directory,
    );
    const realClaim = new ClaimOperation(
      {} as never,
      {} as never,
      {
        applySshKeys: async (_remoteId: string, keys: string[]) => {
          appliedSshKeys.push([...keys]);
          await sshService.apply(keys);
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const claim: RemoteOperationDefinition = {
      kind: 'claim',
      steps: [
        {
          id: 'preflight',
          label: 'Check bootstrap',
          run: async ({ details }) => {
            if (!details.bootstrapUrl) throw new Error('Bootstrap address missing');
            calls.push('bootstrap-preflight');
          },
        },
        {
          id: 'provider_auth_resolve',
          label: 'Reuse logins',
          run: async ({ details }) => {
            calls.push('provider-auth-resolve');
            const states = details.providerAuth as Record<
              string,
              { entryId?: string; entryIds?: string[] }
            >;
            for (const state of Object.values(states)) {
              if (!state.entryIds && state.entryId) state.entryIds = [state.entryId];
            }
            const state = states.codex;
            if (state) calls.push(`reuse:${state.entryIds?.join(',')}`);
          },
        },
        {
          id: 'build_bundle',
          label: 'Build bundle',
          run: async () => {
            calls.push('build-bundle');
          },
        },
        {
          id: 'claim',
          label: 'Claim',
          run: async ({ operation, details }) => {
            claims.push({
              remoteId: operation.remoteId,
              providerAuth: details.providerAuth as Record<string, unknown>,
            });
            calls.push('claim');
            if (failClaim) throw new Error('Claim timed out');
          },
        },
        {
          id: 'verify_providers',
          label: 'Verify',
          run: async ({ details }) => {
            calls.push('verify');
            for (const provider of Object.keys(details.providerAuth as Record<string, unknown>)) {
              calls.push(`verify:${provider}`);
            }
          },
        },
        realClaim.steps.find((step) => step.id === 'ssh_keys')!,
        {
          id: 'register_remote',
          label: 'Register',
          run: async () => {
            calls.push('register');
          },
        },
      ],
      assertCancellable: () => undefined,
      rollback: async () => {
        calls.push('claim-rollback');
      },
      retryFrom: () => null,
      interrupt: async () => undefined,
      forget: () => undefined,
    };
    detach = {
      kind: 'detach',
      steps: [
        {
          id: 'preflight',
          label: 'Check binding',
          run: async ({ operation, details }) => {
            calls.push(`detach:${operation.projectId}`);
            if (details.force)
              details.forcedLoss = {
                hostCursor: null,
                mirrorAgeMs: null,
                fileSync: {},
                teamLanes: 'unfinalized',
              };
          },
        },
        {
          id: 'unbind',
          label: 'Unbind',
          run: async ({ operation }) => {
            await storage.deleteRemoteProjectBinding(operation.projectId!);
          },
        },
      ],
      stepsFor() {
        return this.steps;
      },
      assertCancellable: () => undefined,
      rollback: async () => undefined,
      interrupt: async () => undefined,
    };
    const attach: RemoteOperationDefinition = {
      kind: 'attach',
      steps: [
        {
          id: 'preflight',
          label: 'Check project',
          run: async ({ operation }) => {
            calls.push(`attach:${operation.projectId}`);
          },
        },
        {
          id: 'bind_remote',
          label: 'Bind',
          run: async ({ operation }) => {
            await storage.createRemoteProjectBinding({
              projectId: operation.projectId!,
              remoteId: operation.remoteId,
            });
            await storage.updateRemoteProjectBinding(operation.projectId!, { state: 'remote' });
          },
        },
      ],
      assertCancellable: () => undefined,
      rollback: async () => undefined,
      interrupt: async () => undefined,
      forget: () => undefined,
    };
    const create = new CreateVmOperation(
      storage,
      lifecycle,
      providers,
      claim as never,
      {
        certificateOf: async () => fixtureTls.cert,
        runtimeAt: async () => ({ state: 'unclaimed', imageVersion: '1.4.0' }),
      } as never,
    );
    sharedFolders = new SharedFoldersStore(db);
    homeFolders = new FakeFileSyncService();
    const shareLifecycle = new SharedFoldersLifecycle(
      storage,
      sharedFolders,
      homeFolders as unknown as FileSyncService,
    );
    worktrees = {
      assertRemoteHandoff: jest.fn().mockResolvedValue(null),
      freezeRemoteEmpty: async (_remoteId, _projectId, record) => {
        await record();
        return null;
      },
      thawRemoteAdmission: jest.fn().mockResolvedValue(true),
    };
    links = new E2eeVmLinksStore(db, storage);
    homeDevices = new E2eeDeviceStoreService(db, undefined, links);
    const noAnswer = async () => {
      throw new Error('The VM does not answer');
    };
    phoneHost = { getPhones: noAnswer, putPhones: noAnswer };
    phoneList = new RemotePhoneListService(links, homeDevices, phoneHost as RemoteHostClient);
    phoneList.useHealth(
      () => ({ online: true, version: '1.0.0', apiKeyRejected: false }) as RemoteHealthState,
    );
    const reset = new ResetVmOperation(
      storage,
      providers,
      writeback,
      detach as never,
      create,
      attach as never,
      inventory,
      worktrees as never,
      sharedVm,
      phoneList,
      shareLifecycle,
    );
    const destroy = new DestroyVmOperation(
      storage,
      providers,
      writeback,
      lifecycle,
      sharedVm,
      shareLifecycle,
    );
    runner = new RemoteOperationRunner(
      storage,
      { broadcastEvent: jest.fn() } as never,
      attach as never,
      detach as never,
      claim as never,
      {
        kind: 'update_host',
        steps: [
          {
            id: 'install',
            label: 'Install',
            run: async () => {
              updateEntered?.();
              await updateGate?.promise;
            },
          },
        ],
        assertCancellable: () => undefined,
        rollback: async () => undefined,
      } as never,
      create,
      reset,
      destroy,
      undefined,
      {
        kind: 'update_logins',
        steps: claim.steps.filter((step) =>
          ['provider_auth_resolve', 'build_bundle', 'claim', 'verify_providers'].includes(step.id),
        ),
        assertCancellable: () => undefined,
        rollback: async () => undefined,
      } as never,
    );
    operations = new RemoteOperationsService(
      storage,
      runner,
      { create: (data: never) => storage.createRemote(data) } as never,
      vault,
      {
        isSupported: () => true,
        getSupportedProviders: () => ['codex'],
      } as unknown as ProviderAdapterFactory,
      undefined as never,
      undefined as never,
      { refresh: async () => ({ version: null }) } as never,
      { recordAttach: jest.fn() } as never,
      {} as never,
      {} as never,
      { sharedVmNotify: jest.fn().mockResolvedValue({ results: [] }) } as never,
      {} as never,
    );
    vmOperations = new VmOperationsService(
      storage,
      runner,
      operations,
      vault,
      providers,
      {} as never,
      {} as never,
      sharedVm,
    );
    remotes = new RemotesService(
      storage,
      {} as never,
      {} as never,
      writeback,
      runner,
      {} as never,
      {} as never,
      shareLifecycle,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    runner.onApplicationShutdown();
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
    delete process.env.HOST_IMAGE_URL;
    delete process.env.HOST_IMAGE_SHA256;
    resetEnvConfig();
  });

  const input = () => ({
    name: 'alpha',
    cores: 2,
    memory: 4096,
    disk: 30,
    port: 4000,
    providerAuth: {},
  });

  const staticClaude = (label: string) =>
    storage.createProviderAuthEntry({
      provider: 'claude',
      kind: 'static',
      label,
      payload: { payloadKind: 'env', envKey: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'test-token' },
    });

  it('creates, claims and registers two VMs while reusing the image and template', async () => {
    const first = await settle(await vmOperations.create(connectionId, input()));
    const second = await settle(
      await vmOperations.create(connectionId, { ...input(), name: 'beta' }),
    );
    expect([first.state, second.state]).toEqual(['done', 'done']);
    expect(calls.filter((call) => call === 'download')).toHaveLength(1);
    expect(calls.filter((call) => call === 'template')).toHaveLength(1);
    expect(first.steps.every((step) => ['done', 'skipped'].includes(step.state))).toBe(true);
    expect(claims).toHaveLength(2);
    expect(first.details).toMatchObject({ uid: process.getuid?.(), gid: process.getgid?.() });
    const remote = await storage.getRemote(first.remoteId);
    expect(remote).toMatchObject({
      kind: 'proxmox',
      vmIdentity: 'vm-101',
      baseUrl: 'https://127.0.0.1:4000',
      tlsCertificate: new X509Certificate(fixtureTls.cert).toString(),
    });
    expect(first.details.bootstrapUrl).toBe('https://127.0.0.1:3000');
    expect(first.details.tlsCertificate).toBe(remote.tlsCertificate);
  });

  // Layer: storage/runner integration. Real persisted details and the real SSH merge
  // expose omissions when Change logins becomes Reset's most recent setup record.
  it('preserves and reapplies the SSH key through create, Change logins, and Reset', async () => {
    const key = generateEd25519PublicKey();
    const created = await settle(
      await vmOperations.create(connectionId, { ...input(), sshPublicKeys: [key] }),
    );
    expect(created.state).toBe('done');
    expect(created.steps.find((step) => step.id === 'claim_ssh_keys')?.state).toBe('done');
    const changed = await settle(
      await operations.updateLogins(created.remoteId, {
        providerAuth: { codex: 'skip' },
        force: false,
      }),
    );
    expect(changed.state).toBe('done');
    expect(changed.details.sshPublicKeys).toEqual([key]);
    expect(changed.steps.some((step) => step.id === 'ssh_keys')).toBe(false);
    const reset = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details.sshPublicKeys).toEqual([key]);
    expect(appliedSshKeys).toEqual([[key], [key]]);
    expect(await readFile(join(directory, '.ssh', 'authorized_keys'), 'utf8')).toBe(`${key}\n`);
  });

  it.each(['dev_box'])(
    'rejects invalid Proxmox create name %s before making a provider call',
    async (name) => {
      const controller = new VmOperationsController(vmOperations, sharedVmGuardStub(), phoneList);
      await expect(
        controller.create(connectionId, { name, cores: 2, memory: 4096, disk: 30 }),
      ).rejects.toBeInstanceOf(ZodError);
      expect(calls).toEqual([]);
      await expect(storage.listRemotes()).resolves.toMatchObject({ items: [] });
    },
  );

  it('resets two projects after pulling families, then reconnects both to the same remote', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    const old = await storage.getRemote(created.remoteId);
    await storage.saveRemoteApiKey(old.id, 'dck_kept_across_vm_reset');
    const prior = {
      items: [],
      importedAt: '2026-09-01T00:00:00.000Z',
      groups: [
        {
          volumes: ['data'],
          bindPaths: [],
          lastSyncedAt: '2026-09-01T00:00:00.000Z',
          lastSyncDirection: 'to-vm',
        },
      ],
    };
    inventory.set('disconnected-project', old.id, prior);
    inventory.set('other-project', 'other-remote', prior);
    for (const name of ['one', 'two']) {
      const project = await storage.createProject({
        name,
        description: null,
        rootPath: join(directory, name),
        isTemplate: false,
      });
      await storage.createRemoteProjectBinding({ projectId: project.id, remoteId: old.id });
      await storage.updateRemoteProjectBinding(project.id, { state: 'remote' });
    }
    const reset = await settle(
      await vmOperations.reset(old.id, {
        force: false,
        providerAuth: {},
        port: 4000,
      }),
    );
    expect(reset.state).toBe('done');
    expect(inventory.get('disconnected-project', old.id)).toBeNull();
    expect(inventory.get('other-project', 'other-remote')).toEqual(prior);
    expect(calls.indexOf('pull-families')).toBeLessThan(calls.indexOf('destroy:vm-101'));
    expect(calls.filter((call) => call.startsWith('detach:'))).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith('attach:'))).toHaveLength(2);
    expect(calls).toContain(`reuse:${FAMILY_ID}`);
    expect(fakeVms.has(101)).toBe(false);
    const current = await storage.getRemote(old.id);
    expect(await storage.readRemoteApiKey(old.id)).toBe('dck_kept_across_vm_reset');
    expect(JSON.stringify(reset.details)).not.toContain('dck_kept_across_vm_reset');
    expect(current.id).toBe(old.id);
    expect(current.name).toBe(old.name);
    expect(current.baseUrl).toBe('https://127.0.0.2:4000');
    expect(old.tlsCertificate).toBe(new X509Certificate(fixtureTls.cert).toString());
    expect(current.tlsCertificate).toBe(new X509Certificate(otherTls.cert).toString());
    expect((reset.details as { tlsCertificate?: string }).tlsCertificate).toBe(
      current.tlsCertificate,
    );
    expect(
      (await storage.listRemoteProjectBindings()).filter(
        (binding) => binding.remoteId === old.id && binding.state === 'remote',
      ),
    ).toHaveLength(2);
  });

  it('reuses a static Claude login, the prior port, and the old Proxmox VM name', async () => {
    const claude = await staticClaude('Claude for VM');
    const created = await settle(
      await vmOperations.create(connectionId, {
        ...input(),
        providerAuth: { claude: `reuse:${claude.id}` },
      }),
    );
    expect(created.details.providerAuth).toMatchObject({
      claude: { entryIds: [claude.id] },
    });
    const oldName = fakeVms.get(101)?.name;
    await storage.updateRemoteName(created.remoteId, 'My VM');
    const resetCallStart = calls.length;
    const reset = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details).toMatchObject({
      userName: 'alice',
      homePath: '/home/alice',
      port: 4000,
      vmName: oldName,
      providerAuth: { claude: { entryIds: [claude.id] } },
    });
    expect(claims.at(-1)?.providerAuth).toMatchObject({ claude: { entryIds: [claude.id] } });
    expect(calls.slice(resetCallStart)).toContain('verify:claude');
    expect(fakeVms.get(102)?.name).toBe(oldName);
    expect((await storage.getRemote(created.remoteId)).name).toBe('My VM');
  });

  it.each(['install_host', 'update_logins'] as const)(
    'Reset reads the most recent %s login record',
    async (kind) => {
      const old = await staticClaude('Original');
      const replacement = await staticClaude('Replacement');
      const created = await settle(
        await vmOperations.create(connectionId, {
          ...input(),
          providerAuth: { claude: `reuse:${old.id}` },
        }),
      );
      const remembered = await storage.createRemoteOperation({
        kind,
        remoteId: created.remoteId,
        projectId: null,
        steps: [],
        details: {
          ...created.details,
          providerAuth: {
            claude: {
              choice: 'reuse',
              entryId: replacement.id,
              entryIds: [replacement.id],
              checkedOut: ['stale'],
            },
          },
        },
      });
      await storage.updateRemoteOperation(remembered.id, { state: 'done' });
      const reset = await settle(
        await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
      );
      expect(reset.state).toBe('done');
      expect(reset.details.providerAuth).toMatchObject({ claude: { entryIds: [replacement.id] } });
      expect(JSON.stringify(reset.details.providerAuth)).not.toContain('stale');
    },
  );

  it('preserves the saved Docker opt-in when reset rebuilds claim details', async () => {
    const created = await settle(
      await vmOperations.create(connectionId, { ...input(), installDocker: true }),
    );
    expect(created.details.installDocker).toBe(true);
    const reset = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details.installDocker).toBe(true);
    expect(reset.steps.some((step) => step.id.startsWith('create_claim_'))).toBe(true);
  });

  it("lets an explicit reset login and port override the remembered claim; the identity stays this PC's", async () => {
    const oldClaude = await staticClaude('Original Claude');
    const newClaude = await staticClaude('New Claude');
    const created = await settle(
      await vmOperations.create(connectionId, {
        ...input(),
        providerAuth: { claude: `reuse:${oldClaude.id}` },
      }),
    );
    const reset = await settle(
      await vmOperations.reset(created.remoteId, {
        force: false,
        providerAuth: { claude: `reuse:${newClaude.id}` },
        port: 5000,
      }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details).toMatchObject({
      userName: 'alice',
      homePath: '/home/alice',
      port: 5000,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      providerAuth: { claude: { entryIds: [newClaude.id] } },
    });
    expect(claims.at(-1)?.providerAuth).toMatchObject({ claude: { entryIds: [newClaude.id] } });
    const again = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(again.state).toBe('done');
    expect(again.details).toMatchObject({
      userName: 'alice',
      homePath: '/home/alice',
      port: 5000,
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      providerAuth: { claude: { entryIds: [newClaude.id] } },
    });
  });

  it('omits a deleted remembered login and still starts reset', async () => {
    const claude = await staticClaude('Temporary Claude');
    const created = await settle(
      await vmOperations.create(connectionId, {
        ...input(),
        providerAuth: { claude: `reuse:${claude.id}` },
      }),
    );
    await storage.deleteProviderAuthEntry(claude.id);
    const resetCallStart = calls.length;
    const reset = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect((reset.details.providerAuth as Record<string, unknown>).claude).toBeUndefined();
    expect(claims.at(-1)?.providerAuth.claude).toBeUndefined();
    expect(calls.slice(resetCallStart)).not.toContain('verify:claude');
  });

  it('reuses every resolved entry of a provider with multiple logins', async () => {
    const first = await storage.createProviderAuthEntry({
      provider: 'opencode',
      kind: 'static',
      label: 'OpenCode A',
      payload: {
        payloadKind: 'opencode-entry',
        providerId: 'first',
        entry: { type: 'api', key: 'first-secret' },
      },
    });
    const second = await storage.createProviderAuthEntry({
      provider: 'opencode',
      kind: 'static',
      label: 'OpenCode B',
      payload: {
        payloadKind: 'opencode-entry',
        providerId: 'second',
        entry: { type: 'api', key: 'second-secret' },
      },
    });
    const created = await settle(
      await vmOperations.create(connectionId, {
        ...input(),
        providerAuth: { opencode: `reuse:${first.id}` },
      }),
    );
    await storage.updateRemoteOperation(created.id, {
      details: {
        ...created.details,
        providerAuth: {
          ...(created.details.providerAuth as Record<string, unknown>),
          opencode: { choice: 'reuse', entryId: first.id, entryIds: [first.id, second.id] },
        },
      },
    });
    const reset = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details.providerAuth).toMatchObject({
      opencode: { entryIds: [first.id, second.id] },
    });
    expect(JSON.stringify(reset.details)).not.toContain('first-secret');
    expect(JSON.stringify(reset.details)).not.toContain('second-secret');
  });

  it('uses checked-out families and local defaults when no prior claim exists', async () => {
    fakeVms.set(101, { identity: 'vm-101', name: 'dc-legacy', operationId: 'legacy' });
    const remote = await storage.createRemote({
      name: 'legacy',
      kind: 'proxmox',
      baseUrl: 'https://127.0.0.1:4000',
      vmProviderConnectionId: connectionId,
      vmIdentity: 'vm-101',
      vmSpec: { cores: 2, memory: 4096, disk: 30 },
    });
    const reset = await settle(
      await vmOperations.reset(remote.id, { force: false, providerAuth: {} }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details).toMatchObject({
      vmName: 'dc-legacy',
      userName: userInfo().username,
      homePath: homedir(),
      providerAuth: { codex: { entryIds: [FAMILY_ID] } },
    });
    expect(claims.at(-1)?.providerAuth).toMatchObject({ codex: { entryIds: [FAMILY_ID] } });
  });

  it('cancels during clone and removes only its own VM', async () => {
    cloneGate = gate();
    const entered = new Promise<void>((resolve) => {
      cloneEntered = resolve;
    });
    const started = await vmOperations.create(connectionId, input());
    await entered;
    const cancelling = runner.cancel(started.id);
    cloneGate.release();
    const result = await cancelling;
    expect(result.state).toBe('cancelled');
    expect(fakeVms.has(101)).toBe(false);
    expect(fakeVms.has(199)).toBe(true);
    expect(calls).toContain('cleanup:101');
  });

  it('records each forced detach loss and the last family write-back', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    hostOffline = true;
    for (const name of ['one', 'two']) {
      const project = await storage.createProject({
        name,
        description: null,
        rootPath: join(directory, name),
        isTemplate: false,
      });
      await storage.createRemoteProjectBinding({
        projectId: project.id,
        remoteId: created.remoteId,
      });
      await storage.updateRemoteProjectBinding(project.id, { state: 'remote' });
    }
    const reset = await settle(
      await vmOperations.reset(created.remoteId, {
        force: true,
        providerAuth: {},
        port: 4000,
      }),
    );
    expect(reset.state).toBe('done');
    expect(reset.details.forcedLoss as unknown[]).toHaveLength(2);
    expect(reset.details.forcedLoss).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          families: [family],
          detach: expect.objectContaining({ teamLanes: 'unfinalized' }),
        }),
      ]),
    );
  });

  // The real saved runner/Reset/Disconnect composition catches force changes that
  // an isolated retry payload or a fake Disconnect step plan would miss.
  it('recovers an offline Reset with forced Retry without replaying completed work or losing Disconnect checkpoints', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    const project = await storage.createProject({
      name: 'recover',
      description: null,
      rootPath: join(directory, 'recover'),
      isTemplate: false,
    });
    const hostCursor = '2026-09-24T09:00:00.000Z';
    await storage.createRemoteProjectBinding({ projectId: project.id, remoteId: created.remoteId });
    await storage.updateRemoteProjectBinding(project.id, { state: 'remote', hostCursor });
    const hostFreeze = jest.fn(async () => {
      throw new Error('The offline VM cannot freeze its project');
    });
    const flipToHome = jest.fn().mockRejectedValueOnce(new Error('Home handoff interrupted'));
    const fileSync = { forcedLoss: jest.fn().mockResolvedValue('unknown'), flipToHome };
    const realDetach = new DetachOperation(
      { getState: () => ({ online: !hostOffline, versionMatches: true }) } as never,
      {
        get: (id: string) => storage.getRemoteProjectBinding(id),
        update: (id: string, patch: Parameters<typeof storage.updateRemoteProjectBinding>[1]) =>
          storage.updateRemoteProjectBinding(id, patch),
        delete: (id: string) => storage.deleteRemoteProjectBinding(id),
      } as never,
      {} as never,
      { freeze: hostFreeze } as never,
      { thaw: async () => undefined } as never,
      { stop: async () => undefined } as never,
      fileSync as never,
      {} as never,
      {} as never,
      {} as never,
      { clear: () => undefined } as never,
      {
        freezeRemoteEmpty: async () => 'Lanes on the VM are unknown and may be lost.',
        thawRemoteAdmission: async () => false,
      } as never,
      {} as never,
      { buildHome: async () => undefined } as never,
    );
    jest.spyOn(detach, 'stepsFor').mockImplementation((details) => realDetach.stepsFor(details));
    pullGate = gate();
    const pulling = new Promise<void>((resolve) => {
      pullEntered = resolve;
    });
    const started = await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} });
    await pulling;
    hostOffline = true;
    pullGate.release();
    const failed = await settle(started);
    expect(failed.steps.find((step) => step.id === 'pull_families')).toMatchObject({
      state: 'failed',
      error: { code: 'REMOTE_OFFLINE' },
    });
    const completedPreflight = failed.steps.find((step) => step.id === 'preflight');
    const confirmation = {
      force: true,
      forceOccupied: true,
      confirmedOccupancy: { unavailable: true, instances: [] },
    };
    const recovering = await settle(
      await operations.retry(started.id, undefined, undefined, confirmation),
    );
    expect(recovering.steps.find((step) => step.state === 'failed')).toMatchObject({
      id: `detach:${project.id}:file_sync_flip`,
      error: { message: 'Home handoff interrupted' },
    });
    expect(hostFreeze).not.toHaveBeenCalled();
    expect(recovering.steps.find((step) => step.id === 'preflight')).toEqual(completedPreflight);
    expect(
      recovering.steps.find((step) => step.id === `detach:${project.id}:freeze_host`),
    ).toMatchObject({
      state: 'skipped',
      startedAt: null,
    });
    const nested = (recovering.details.detachDetails as Record<string, DetachDetails>)[project.id];
    expect(nested).toMatchObject({
      force: true,
      hostCursor,
      markedDetaching: true,
      forcedLoss: { hostCursor, fileSync: 'unknown', teamLanes: 'unfinalized' },
    });
    // A saved non-forced Disconnect can already have completed preflight and
    // handoff/lane state; forced recovery must preserve it and still record loss.
    const { forcedLoss: _loss, ...checkpoint } = nested;
    const legacyCheckpoint = {
      ...checkpoint,
      force: false,
      lanesFrozen: true,
      fileSyncPaused: true,
      vmGuardInstalled: true,
      finalCursor: hostCursor,
    };
    await storage.updateRemoteOperation(started.id, {
      details: { ...recovering.details, detachDetails: { [project.id]: legacyCheckpoint } },
    });
    const resumed = await operations.retry(started.id, undefined, undefined, confirmation);
    expect(resumed.details.detachDetails).toEqual({
      [project.id]: { ...legacyCheckpoint, force: true },
    });
    const done = await settle(resumed);
    expect(done.state).toBe('done');
    expect(
      done.steps.filter((step) => step.id.startsWith('detach:') && step.state === 'skipped'),
    ).toHaveLength(9);
    expect(
      done.steps
        .filter((step) => step.state !== 'skipped' && step.id.startsWith('detach:'))
        .every((step) => step.state === 'done'),
    ).toBe(true);
    expect(done.steps.find((step) => step.id === `detach:${project.id}:preflight`)).toEqual(
      recovering.steps.find((step) => step.id === `detach:${project.id}:preflight`),
    );
    expect(done.details.forcedLoss).toEqual([
      {
        projectId: project.id,
        detach: expect.objectContaining({
          hostCursor,
          fileSync: 'unknown',
          teamLanes: 'unfinalized',
        }),
        families: [family],
      },
    ]);
    // The failed save, its forced Retry, and the save right before the delete.
    expect(calls.filter((call) => call === 'pull-families')).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith('destroy:'))).toEqual(['destroy:vm-101']);
    expect(await storage.getRemoteProjectBinding(project.id)).toMatchObject({
      state: 'remote',
      remoteId: created.remoteId,
    });
  });

  it('resumes reset after the old VM was deleted but its response was lost', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    loseDestroyResponse = true;
    const started = await vmOperations.reset(created.remoteId, {
      force: false,
      providerAuth: {},
      port: 4000,
    });
    const failed = await settle(started);
    expect(failed.state).toBe('failed');
    expect(failed.details.oldVmid).toBe(101);
    expect(fakeVms.has(101)).toBe(false);
    const resumed = await settle(await runner.retry(started.id));
    expect(resumed.state).toBe('done');
    expect((await storage.getRemote(created.remoteId)).vmIdentity).toBe('vm-102');
  });

  it('chooses a new VMID on retry when the planned clone ID was taken', async () => {
    vmidCollision = true;
    const started = await vmOperations.create(connectionId, input());
    const failed = await settle(started);
    expect(failed.state).toBe('failed');
    expect(failed.steps.find((step) => step.id === 'clone')?.error?.code).toBe('VMID_TAKEN');
    const resumed = await settle(await runner.retry(started.id));
    expect(resumed.state).toBe('done');
    expect((await storage.getRemote(started.remoteId)).vmIdentity).toBe('vm-102');
    expect(fakeVms.has(199)).toBe(true);
  });

  it('rejects memory below 4096 before creating a remote or operation', async () => {
    await expect(
      vmOperations.create(connectionId, { ...input(), memory: 2048 }),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(storage.listRemotes()).resolves.toMatchObject({ items: [] });
    await expect(storage.listRemoteOperations()).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });

  it('returns a conflict for a host update while create is open', async () => {
    cloneGate = gate();
    const entered = new Promise<void>((resolve) => {
      cloneEntered = resolve;
    });
    const started = await vmOperations.create(connectionId, input());
    await entered;
    await expect(operations.updateHost(started.remoteId)).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      operations.claim({
        remoteId: started.remoteId,
        port: 4000,
        providerAuth: {},
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(vmOperations.destroy(started.remoteId, { force: false })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(remotes.delete(started.remoteId)).rejects.toMatchObject({ statusCode: 409 });
    const cancelling = runner.cancel(started.id);
    cloneGate.release();
    await cancelling;
  });

  it('returns a conflict for reset while a host update is open', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    updateGate = gate();
    const entered = new Promise<void>((resolve) => {
      updateEntered = resolve;
    });
    const update = await operations.updateHost(created.remoteId);
    await entered;
    await expect(
      vmOperations.reset(created.remoteId, {
        force: false,
        providerAuth: {},
        port: 4000,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(vmOperations.destroy(created.remoteId, { force: false })).rejects.toMatchObject({
      statusCode: 409,
    });
    updateGate.release();
    await settle(update);
  });

  it('returns a conflict for claim and update while reset is open', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    pullGate = gate();
    const entered = new Promise<void>((resolve) => {
      pullEntered = resolve;
    });
    const reset = await vmOperations.reset(created.remoteId, {
      force: false,
      providerAuth: {},
      port: 4000,
    });
    await entered;
    await expect(operations.updateHost(created.remoteId)).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      operations.claim({
        remoteId: created.remoteId,
        port: 4000,
        providerAuth: {},
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(operations.attach(created.remoteId, 'project-new')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(operations.detach(created.remoteId, 'project-old', false)).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(vmOperations.destroy(created.remoteId, { force: false })).rejects.toMatchObject({
      statusCode: 409,
    });
    pullGate.release();
    expect((await settle(reset)).state).toBe('done');
  });

  // One table over real storage: the lock is a stored-operation query each entry point shares.
  it('refuses lifecycle actions and the same share while a share operation is open, and still starts Connect', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    const { remoteId } = created;
    const notes = join(directory, 'notes');
    await storage.createRemoteOperation({
      kind: 'share_folder',
      remoteId,
      projectId: null,
      steps: [],
      details: { shareId: shareId(notes) },
    });
    const refused: Array<[string, () => Promise<unknown>]> = [
      ['Reset', () => vmOperations.reset(remoteId, { force: false, providerAuth: {} })],
      ['Destroy', () => vmOperations.destroy(remoteId, { force: false })],
      ['Update', () => operations.updateHost(remoteId)],
      [
        'Change logins',
        () => operations.updateLogins(remoteId, { providerAuth: { codex: 'skip' }, force: false }),
      ],
      ['Remove', () => remotes.delete(remoteId)],
      ['the same share', () => operations.shareFolder(remoteId, { path: notes, ignores: [] })],
    ];
    const outcomes: Array<[string, string]> = [];
    for (const [action, start] of refused)
      outcomes.push([
        action,
        await start().then(
          () => 'started',
          (error: Error) => error.message,
        ),
      ]);
    expect(outcomes).toEqual(refused.map(([action]) => [action, SHARE_OPERATION_OPEN_MESSAGE]));
    const project = await storage.createProject({
      name: 'beside-share',
      description: null,
      rootPath: join(directory, 'beside-share'),
      isTemplate: false,
    });
    expect((await settle(await operations.attach(remoteId, project.id))).state).toBe('done');
  });

  it('refuses a share while a host operation of the VM is open', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    updateGate = gate();
    const entered = new Promise<void>((resolve) => {
      updateEntered = resolve;
    });
    const update = await operations.updateHost(created.remoteId);
    await entered;
    await expect(
      operations.shareFolder(created.remoteId, {
        path: join(directory, 'notes'),
        ignores: [],
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'A host lifecycle operation is already open for this remote.',
    });
    updateGate.release();
    await settle(update);
  });

  it.each(['Remove', 'Destroy', 'Reset'] as const)(
    "forgets the VM's shared folders and this PC's folders of them on %s",
    async (action) => {
      const created = await settle(await vmOperations.create(connectionId, input()));
      const paths = [join(directory, 'docs'), join(directory, 'notes')];
      for (const path of paths) {
        sharedFolders.add(created.remoteId, path, []);
        homeFolders.folders.set(shareFolderId(path), {
          type: 'sendreceive',
          paused: false,
          peerDeviceId: 'VM',
          ignores: [],
        });
      }
      const other = join(directory, 'other-vm');
      sharedFolders.add('00000000-0000-4000-8000-000000000000', other, []);
      if (action === 'Remove') await remotes.delete(created.remoteId);
      else if (action === 'Destroy')
        await runner.whenIdle((await vmOperations.destroy(created.remoteId, { force: false })).id);
      else
        expect(
          (
            await settle(
              await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
            )
          ).state,
        ).toBe('done');
      expect(sharedFolders.list().map((entry) => entry.path)).toEqual([other]);
      for (const path of paths) expect(homeFolders.folders.has(shareFolderId(path))).toBe(false);
    },
  );

  it('destroys a guarded VM after pulling families and removes its remote and operation', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    const started = await vmOperations.destroy(created.remoteId, { force: false });
    await runner.whenIdle(started.id);
    expect(calls.indexOf('pull-families')).toBeLessThan(calls.indexOf('destroy:vm-101'));
    expect(fakeVms.has(101)).toBe(false);
    expect(fakeVms.has(199)).toBe(true);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
    await expect(storage.getRemoteOperation(started.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('supersedes a failed create after claim and destroys its guarded clone', async () => {
    failClaim = true;
    const failed = await settle(await vmOperations.create(connectionId, input()));
    expect(failed.state).toBe('failed');
    expect(failed.steps.find((step) => step.id === 'claim_claim')?.state).toBe('failed');
    expect(fakeVms.has(101)).toBe(true);
    jest.spyOn(storage, 'deleteRemote').mockRejectedValueOnce(new Error('keep evidence'));
    const started = await vmOperations.destroy(failed.remoteId, { force: false });
    await runner.whenIdle(started.id);
    expect(fakeVms.has(101)).toBe(false);
    expect(fakeVms.has(199)).toBe(true);
    expect(await storage.getRemoteOperation(failed.id)).toMatchObject({
      state: 'cancelled',
      details: { supersededAt: expect.any(String) },
    });
    expect(await storage.getRemoteOperation(started.id)).toMatchObject({ state: 'done' });
    await remotes.delete(failed.remoteId);
  });

  it("leaves another operation's VM at the planned VMID when destroying a failed create", async () => {
    fakeVms.set(101, { identity: 'vm-other', name: 'dc-other', operationId: 'other-operation' });
    vmidCollision = true;
    const failed = await settle(await vmOperations.create(connectionId, input()));
    expect(failed.steps.find((step) => step.id === 'clone')?.error?.code).toBe('VMID_TAKEN');
    expect(failed.details.vmid).toBe(101);
    const started = await vmOperations.destroy(failed.remoteId, { force: false });
    await runner.whenIdle(started.id);
    expect(fakeVms.get(101)).toMatchObject({ identity: 'vm-other' });
    expect(calls.filter((call) => call.startsWith('destroy-vmid:'))).toEqual([]);
    await expect(storage.getRemote(failed.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('keeps a VM that took over the planned VMID between preflight and destroy', async () => {
    loseCloneResponse = true;
    const failed = await settle(await vmOperations.create(connectionId, input()));
    expect((await storage.getRemote(failed.remoteId)).vmIdentity).toBeNull();
    expect(fakeVms.has(101)).toBe(true);
    pullGate = gate();
    const entered = new Promise<void>((resolve) => {
      pullEntered = resolve;
    });
    const started = await vmOperations.destroy(failed.remoteId, { force: false });
    await entered;
    fakeVms.set(101, { identity: 'vm-other', name: 'dc-other', operationId: 'other-operation' });
    pullGate.release();
    await runner.whenIdle(started.id);
    expect(fakeVms.get(101)).toMatchObject({ identity: 'vm-other' });
    expect(calls.filter((call) => call.startsWith('destroy-vmid:'))).toEqual([]);
  });

  it('allows registration-only deletion after failed create while leaving the VM in Proxmox', async () => {
    failClaim = true;
    const failed = await settle(await vmOperations.create(connectionId, input()));
    expect(fakeVms.has(101)).toBe(true);
    await remotes.delete(failed.remoteId);
    expect(fakeVms.has(101)).toBe(true);
    await expect(storage.getRemote(failed.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('allows registration-only deletion after failed reset while leaving its new VM in Proxmox', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    loseCloneResponse = true;
    const failed = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(failed.state).toBe('failed');
    expect(fakeVms.has(102)).toBe(true);
    await remotes.delete(created.remoteId);
    expect(fakeVms.has(102)).toBe(true);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('cleans up a failed reset after old deletion when no new clone was attempted', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    failNextImageHead = true;
    const failed = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(failed.state).toBe('failed');
    expect(failed.steps.find((step) => step.id === 'destroy')?.state).toBe('done');
    expect(failed.steps.find((step) => step.id === 'create_clone')?.state).toBe('pending');
    expect((await storage.getRemote(created.remoteId)).vmIdentity).toBeNull();
    expect(fakeVms.has(101)).toBe(false);
    const destroy = await vmOperations.destroy(created.remoteId, { force: true });
    await runner.whenIdle(destroy.id);
    expect(calls.filter((call) => call.startsWith('destroy-vmid:'))).toEqual([]);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('uses the guarded VMID when reset clone succeeded but its response was lost', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    loseCloneResponse = true;
    const failed = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    expect(failed.state).toBe('failed');
    expect(failed.steps.find((step) => step.id === 'create_clone')?.state).toBe('failed');
    expect((await storage.getRemote(created.remoteId)).vmIdentity).toBeNull();
    expect(fakeVms.has(102)).toBe(true);
    const destroy = await vmOperations.destroy(created.remoteId, { force: true });
    await runner.whenIdle(destroy.id);
    expect(calls).toContain('destroy-vmid:102');
    expect(fakeVms.has(102)).toBe(false);
    expect(fakeVms.has(199)).toBe(true);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('keeps a clone from a failed reset when the VMID ownership guard refuses it', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    loseCloneResponse = true;
    const failed = await settle(
      await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
    );
    rejectOwnership = true;
    const started = await vmOperations.destroy(created.remoteId, { force: true });
    const refused = await settle(started);
    expect(refused.state).toBe('failed');
    expect(refused.steps[0].id).toBe('preflight');
    expect(fakeVms.has(102)).toBe(true);
    expect(await storage.getRemoteOperation(failed.id)).toMatchObject({ state: 'cancelled' });
    expect(await storage.getRemote(created.remoteId)).toMatchObject({ vmIdentity: null });
  });

  it('refuses a remote without a managed VM before creating an operation', async () => {
    const remote = await storage.createRemote({
      name: 'Address only',
      kind: 'address',
      baseUrl: 'https://127.0.0.1:4000',
    });
    await expect(vmOperations.destroy(remote.id, { force: false })).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'REMOTE_NOT_VM_MANAGED' },
    });
    expect(await storage.listRemoteOperations({ remoteId: remote.id })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('rejects a bound project before creating an operation or contacting Proxmox', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    const project = await storage.createProject({
      name: 'Bound',
      description: null,
      rootPath: join(directory, 'bound'),
      isTemplate: false,
    });
    await storage.createRemoteProjectBinding({ projectId: project.id, remoteId: created.remoteId });
    const operationsBefore = await storage.listRemoteOperations({ remoteId: created.remoteId });
    const callsBefore = [...calls];
    await expect(vmOperations.destroy(created.remoteId, { force: false })).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'REMOTE_HAS_PROJECT_BINDINGS' },
    });
    expect(await storage.listRemoteOperations({ remoteId: created.remoteId })).toEqual(
      operationsBefore,
    );
    expect(calls).toEqual(callsBefore);
  });

  it('preserves failed clone recovery when occupancy refuses a Destroy takeover', async () => {
    failClaim = true;
    const failed = await settle(await vmOperations.create(connectionId, input()));
    expect(failed.state).toBe('failed');
    expect(fakeVms.has(101)).toBe(true);
    sharedVm.assertAllowed = async () => {
      throw new AppError('bob (1 projects)', 'VM_SHARED_PROJECTS_CONNECTED', 409);
    };
    await expect(vmOperations.destroy(failed.remoteId, { force: false })).rejects.toMatchObject({
      code: 'VM_SHARED_PROJECTS_CONNECTED',
    });
    expect((await storage.getRemoteOperation(failed.id)).state).toBe('failed');
    expect(fakeVms.has(101)).toBe(true);
    expect(
      (await storage.listRemoteOperations({ remoteId: failed.remoteId })).map(({ id }) => id),
    ).toEqual([failed.id]);
  });

  it.each([false, true])(
    'keeps the VM and remote when ownership refuses (forceOccupied=%s)',
    async (forceOccupied) => {
      const created = await settle(await vmOperations.create(connectionId, input()));
      rejectOwnership = true;
      const failed = await settle(
        await vmOperations.destroy(created.remoteId, { force: false, forceOccupied }),
      );
      expect(failed.state).toBe('failed');
      expect(failed.steps[0].id).toBe('preflight');
      expect(failed.steps[0].state).toBe('failed');
      expect(fakeVms.has(101)).toBe(true);
      expect(await storage.getRemote(created.remoteId)).toMatchObject({ vmIdentity: 'vm-101' });
      expect(calls).not.toContain('destroy:vm-101');
    },
  );

  it('keeps the registration and tells the user to delete only it when the VM is missing', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    fakeVms.delete(101);
    const failed = await settle(await vmOperations.destroy(created.remoteId, { force: false }));
    expect(failed.state).toBe('failed');
    expect(failed.steps[0].error).toMatchObject({
      code: 'VM_NOT_FOUND',
      message: expect.stringMatching(/delete the registration only/i),
    });
    expect(await storage.getRemote(created.remoteId)).toMatchObject({ vmIdentity: 'vm-101' });
  });

  it('refuses an offline family pull, then permits a forced destroy after cancellation', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    hostOffline = true;
    const failed = await settle(await vmOperations.destroy(created.remoteId, { force: false }));
    expect(failed.steps.find((step) => step.id === 'pull_families')).toMatchObject({
      state: 'failed',
      error: { code: 'REMOTE_OFFLINE' },
    });
    expect(fakeVms.has(101)).toBe(true);
    expect(calls).not.toContain('destroy:vm-101');
    await expect(operations.attach(created.remoteId, 'project-new')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(operations.detach(created.remoteId, 'project-old', false)).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(remotes.delete(created.remoteId)).rejects.toMatchObject({ statusCode: 409 });
    expect((await runner.cancel(failed.id)).state).toBe('cancelled');
    const forced = await vmOperations.destroy(created.remoteId, { force: true });
    await runner.whenIdle(forced.id);
    expect(calls).toContain('destroy:vm-101');
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('resumes after a lost delete response only with a persisted VMID and attempt', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    loseDestroyResponse = true;
    const failed = await settle(await vmOperations.destroy(created.remoteId, { force: false }));
    expect(failed.state).toBe('failed');
    expect(failed.details).toMatchObject({ vmid: 101, destroyAttempted: true });
    expect(fakeVms.has(101)).toBe(false);
    expect(runner.view(failed).cancellable).toBe(false);
    await expect(runner.cancel(failed.id)).rejects.toMatchObject({
      details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
    });
    const retried = await runner.retry(failed.id);
    await runner.whenIdle(retried.id);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses cancellation once the destroy step has started', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    destroyGate = gate();
    const entered = new Promise<void>((resolve) => {
      destroyEntered = resolve;
    });
    const started = await vmOperations.destroy(created.remoteId, { force: false });
    await entered;
    try {
      await expect(runner.cancel(started.id)).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
      });
    } finally {
      destroyGate.release();
      await runner.whenIdle(started.id);
    }
  });

  it('keeps a done operation and addressless registration when completion cleanup fails', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    jest.spyOn(storage, 'deleteRemote').mockRejectedValueOnce(new Error('cleanup unavailable'));
    const started = await vmOperations.destroy(created.remoteId, { force: false });
    await runner.whenIdle(started.id);
    expect(await storage.getRemoteOperation(started.id)).toMatchObject({ state: 'done' });
    expect(await storage.getRemote(created.remoteId)).toMatchObject({
      baseUrl: null,
      vmIdentity: null,
    });
    await remotes.delete(created.remoteId);
    await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
    jest.restoreAllMocks();
  });

  it('excludes host, VM, project and registration deletion while destroy is open', async () => {
    const created = await settle(await vmOperations.create(connectionId, input()));
    pullGate = gate();
    const entered = new Promise<void>((resolve) => {
      pullEntered = resolve;
    });
    const started = await vmOperations.destroy(created.remoteId, { force: false });
    await entered;
    try {
      await expect(operations.updateHost(created.remoteId)).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(
        operations.claim({
          remoteId: created.remoteId,
          port: 4000,
          providerAuth: {},
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        vmOperations.reset(created.remoteId, { force: false, providerAuth: {} }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(vmOperations.destroy(created.remoteId, { force: false })).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(operations.attach(created.remoteId, 'project-new')).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(operations.detach(created.remoteId, 'project-old', false)).rejects.toMatchObject(
        { statusCode: 409 },
      );
      await expect(remotes.delete(created.remoteId)).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      pullGate.release();
      await runner.whenIdle(started.id);
    }
  });

  it.each([
    ['destroy', 'VM deletion has started; retry the operation instead.'],
    ['reset', 'Reset has begun moving projects or destroying the VM; retry it instead.'],
  ] as const)(
    'does not record a %s as cancelled when the delete started before the Cancel stopped it',
    async (action, refusal) => {
      const created = await settle(await vmOperations.create(connectionId, input()));
      destroyGate = gate();
      const entered = new Promise<void>((resolve) => {
        destroyEntered = resolve;
      });
      const started =
        action === 'destroy'
          ? await vmOperations.destroy(created.remoteId, { force: false })
          : await vmOperations.reset(created.remoteId, { force: false, providerAuth: {} });
      await entered;
      // The Cancel read the operation just before the step started.
      jest.spyOn(storage, 'getRemoteOperation').mockResolvedValueOnce(started);
      const cancel = expect(runner.cancel(started.id)).rejects.toMatchObject({
        message: `Cancelling the operation failed. ${refusal}`,
        statusCode: 409,
        details: { code: 'REMOTE_OPERATION_CANCEL_FAILED', error: { message: refusal } },
      });
      await new Promise((resolve) => setImmediate(resolve));
      destroyGate.release();
      await cancel;
      const failed = await storage.getRemoteOperation(started.id);
      expect(failed.state).toBe('failed');
      expect(runner.view(failed).cancellable).toBe(false);
      await expect(runner.cancel(started.id)).rejects.toMatchObject({
        message: refusal,
        details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
      });

      await runner.retry(started.id);
      await runner.whenIdle(started.id);
      expect(calls.filter((call) => call === 'destroy:vm-101')).toHaveLength(1);
      if (action === 'destroy')
        await expect(storage.getRemote(created.remoteId)).rejects.toBeInstanceOf(NotFoundError);
      else expect((await storage.getRemote(created.remoteId)).vmIdentity).toBe('vm-102');
    },
  );

  // A real HTTPS answer runs through the real host client, worktree guard, shared VM service and
  // Disconnect, so a status that one of them reads differently shows here.
  // Two HTTPS servers with the real store of a VM behind them: the old VM and the new one.
  describe('the phones of a VM', () => {
    type Phone = { kid: string; publicKeyB64: string; label: string };
    let onVm: boolean;
    let now: number;
    let oldVm: Awaited<ReturnType<typeof startVm>>;
    let newVm: Awaited<ReturnType<typeof startVm>>;
    let remoteId: string;

    beforeEach(async () => {
      onVm = false;
      jest.spyOn(hostApiKey, 'isClaimedHost').mockImplementation(() => onVm);
      now = Date.now();
      // Only the clock: each action has its own time, and the network keeps its timers.
      jest.useFakeTimers({
        now,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      oldVm = await startVm(fixtureTls);
      newVm = await startVm(otherTls);
      ({ remoteId } = await settle(await vmOperations.create(connectionId, input())));
      await useVm(oldVm);
      const client = new RemoteHostClient(storage, new RemoteApiKeyService(storage));
      phoneHost.getPhones = client.getPhones.bind(client);
      phoneHost.putPhones = client.putPhones.bind(client);
    });
    afterEach(async () => {
      jest.useRealTimers();
      await oldVm.stop();
      await newVm.stop();
    });

    const phone = (n: number): Phone => {
      const bytes = new Uint8Array(32);
      new DataView(bytes.buffer).setUint32(0, n + 1);
      return { kid: deriveKid(bytes), publicKeyB64: bytesToBase64(bytes), label: `Phone ${n}` };
    };
    const useVm = async (vm: { url: string; cert: string }) => {
      await storage.updateRemoteBaseUrl(remoteId, vm.url);
      await storage.updateRemoteTlsCertificate(remoteId, vm.cert);
    };

    async function startVm(tls: { key: string; cert: string }) {
      const database = createTestDatabase();
      const store = new E2eeDeviceStoreService(database.db);
      const as = <T>(call: () => T): T => {
        jest.setSystemTime((now += 1_000));
        onVm = true;
        try {
          return call();
        } finally {
          onVm = false;
        }
      };
      let answers = true;
      let lists = 0;
      const server = createServer(tls, (request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const reply = (status: number, body: unknown) => {
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(JSON.stringify(body));
          };
          const url = new URL(request.url!, 'https://vm');
          if (!answers || url.pathname !== '/api/host/phones') return reply(404, {});
          if (request.method === 'GET') {
            const homeId = url.searchParams.get('homeId')!;
            return reply(200, { v: 1, ...as(() => store.phonesForHome(homeId)), instanceId: null });
          }
          const list = HomePhoneListSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
          as(() => store.applyHomeList(list));
          lists++;
          return reply(200, { revision: list.revision });
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return {
        store,
        url: `https://127.0.0.1:${port}`,
        cert: tls.cert,
        lists: () => lists,
        setAnswers: (value: boolean) => void (answers = value),
        unpair: (p: Phone) => as(() => store.unpairByUser(p.kid)),
        scan: (p: Phone, verified = true) =>
          as(() =>
            store.add({
              ...p,
              adoptedVia: 'qr',
              ...(verified && {
                trust: 'verified',
                verifiedVia: 'qr',
                verifiedAt: new Date().toISOString(),
              }),
            }),
          ),
        /** The plain key delivery of a phone. */
        connects: (p: Phone) => {
          try {
            as(() => store.reconcile(p));
            return true;
          } catch (error) {
            expect(error).toMatchObject({ code: 'WORKSPACE_DEVICE_PAIRING_REQUIRED' });
            return false;
          }
        },
        directory: () =>
          (
            database.sqlite
              .prepare("SELECT value FROM settings WHERE key = 'cloud.e2ee.devices'")
              .get() as { value: string }
          ).value,
        writeDirectory: (value: string) =>
          database.sqlite
            .prepare("UPDATE settings SET value = ? WHERE key = 'cloud.e2ee.devices'")
            .run(value),
        stop: async () => {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
          database.sqlite.close();
        },
      };
    }

    const reset = async (force = false) =>
      settle(await vmOperations.reset(remoteId, { force, providerAuth: {} }));
    /** The first health poll of the new VM. */
    const firstExchange = async () => {
      await useVm(newVm);
      await phoneList.exchange(remoteId);
      expect(newVm.lists()).toBe(1);
    };
    const dialog = () =>
      new VmOperationsController(vmOperations, sharedVm, phoneList).phonesBeforeReset(remoteId);

    it('keeps an un-pair of the page of the VM, and the phones that only it knew', async () => {
      const [unpaired, scanned, atHome] = [phone(1), phone(2), phone(3)];
      for (const p of [unpaired, scanned, atHome]) oldVm.scan(p);
      homeDevices.reconcile(atHome);
      oldVm.unpair(unpaired);
      expect(await dialog()).toEqual({
        readable: true,
        phones: [{ kid: scanned.kid, name: scanned.label }],
        notSaved: 0,
      });
      expect(links.carried(remoteId)).toBeUndefined();

      // The health poll of the old VM also runs between the last save and the delete.
      destroyGate = gate();
      const deleting = new Promise<void>((resolve) => (destroyEntered = resolve));
      const started = await vmOperations.reset(remoteId, { force: false, providerAuth: {} });
      await deleting;
      await phoneList.exchange(remoteId);
      destroyGate.release();
      const done = await settle(started);
      expect(done).toMatchObject({ state: 'done', details: { phonesKept: 'saved' } });

      expect(newVm.connects(unpaired)).toBe(true);
      await firstExchange();
      expect(newVm.connects(unpaired)).toBe(false);
      expect(newVm.connects(scanned)).toBe(true);
      expect(newVm.store.get(scanned.kid)?.trust).toBe('unverified');

      newVm.scan(unpaired);
      await phoneList.exchange(remoteId);
      await phoneList.exchange(remoteId);
      expect(newVm.connects(unpaired)).toBe(true);
    });

    it('resets a VM that cannot say its phones, and says so before', async () => {
      oldVm.scan(phone(1));
      // It drops out between the dialog and the reset.
      expect((await dialog()).readable).toBe(true);
      oldVm.setAnswers(false);
      expect(await dialog()).toEqual({ readable: false, phones: [], notSaved: 0 });
      const done = await reset();
      expect(done).toMatchObject({ state: 'done', details: { phonesKept: 'unreadable' } });
      await firstExchange();
      expect(newVm.connects(phone(1))).toBe(true);
    });

    it('changes no phone of the VM if the user cancels, and forgets the save after a new scan', async () => {
      const [unpaired, other] = [phone(1), phone(2)];
      oldVm.scan(unpaired);
      oldVm.scan(other);
      oldVm.unpair(unpaired);
      const before = oldVm.directory();
      hostOffline = true;
      const failed = await reset();
      expect(failed).toMatchObject({ state: 'failed', details: { phonesKept: 'saved' } });
      expect(links.carried(remoteId)?.unpaired).toHaveLength(1);
      expect((await runner.cancel(failed.id)).state).toBe('cancelled');
      await phoneList.exchange(remoteId);
      expect(oldVm.directory()).toBe(before);
      expect(oldVm.connects(unpaired)).toBe(false);

      oldVm.scan(unpaired);
      await phoneList.exchange(remoteId);
      oldVm.setAnswers(false);
      expect((await reset(true)).state).toBe('done');
      await firstExchange();
      expect(newVm.connects(unpaired)).toBe(true);
    });

    it('continues a saved reset of an older version, and keeps a save when a later read fails', async () => {
      oldVm.scan(phone(1));
      oldVm.unpair(phone(1));
      hostOffline = true;
      const failed = await reset();
      const { phonesKept: _new, ...olderDetails } = failed.details;
      await storage.updateRemoteOperation(failed.id, { details: olderDetails });
      const again = async () => (await settle(await runner.retry(failed.id))).details;
      expect(await again()).toMatchObject({ phonesKept: 'saved' });
      oldVm.setAnswers(false);
      expect(await again()).toMatchObject({ phonesKept: 'saved', phonesNotReadAgain: true });
      oldVm.setAnswers(true);
      expect(await again()).not.toHaveProperty('phonesNotReadAgain');

      hostOffline = false;
      destroyGate = gate();
      const deleting = new Promise<void>((resolve) => (destroyEntered = resolve));
      loseDestroyResponse = true;
      const retried = await runner.retry(failed.id);
      await deleting;
      destroyGate.release();
      expect(await settle(retried)).toMatchObject({
        state: 'failed',
        details: { phonesKept: 'saved' },
      });
      oldVm.setAnswers(false);
      const done = await settle(await runner.retry(failed.id));
      expect(done).toMatchObject({
        state: 'done',
        details: { phonesKept: 'saved', phonesNotReadAgain: true },
      });
      await firstExchange();
      expect(newVm.connects(phone(1))).toBe(false);
    });

    it('takes no access and no un-pair with the limit of the saved phones', async () => {
      const range = (from: number, count: number) =>
        Array.from({ length: count }, (_, i) => phone(from + i));
      const proven = range(0, 210);
      const neverVerified = range(1_000, 250);
      const unpaired = range(2_000, 210);
      // The invented phones come first, so they are the oldest.
      for (const p of neverVerified) oldVm.connects(p);
      proven.forEach((p, i) => oldVm.scan(p, i % 2 === 0));
      const directory = JSON.parse(oldVm.directory()) as {
        devices: Record<string, { adoptedVia?: string }>;
      };
      delete directory.devices[proven[1].kid].adoptedVia;
      oldVm.writeDirectory(JSON.stringify(directory));
      for (const p of unpaired) {
        oldVm.scan(p);
        oldVm.unpair(p);
      }

      const shown = await dialog();
      expect(shown.notSaved).toBe(50);
      expect(shown.phones).toHaveLength(410);

      expect((await reset()).state).toBe('done');
      const kept = links.carried(remoteId)!.phones;
      const kids = (phones: Array<{ kid: string }>) => phones.map(({ kid }) => kid).sort();
      expect(kids(kept.filter((p) => p.proven))).toEqual(kids(proven));
      expect(kids(kept.filter((p) => !p.proven))).toEqual(kids(neverVerified.slice(0, 200)));

      await firstExchange();
      const connecting = [proven[0], proven[1], proven[209], neverVerified[0], neverVerified[249]];
      expect(connecting.map(newVm.connects)).toEqual(connecting.map(() => true));
      expect(unpaired.filter(newVm.connects)).toEqual([]);
      expect(kids(newVm.store.listUnpaired())).toEqual(kids(unpaired));
    }, 60_000);
  });

  describe('against a VM that answers', () => {
    type Answer = { status: number; body: unknown };
    type Health = { online: boolean; apiKeyRejected: boolean };
    const forced = { force: true, forceOccupied: true };
    const good: Health = { online: true, apiKeyRejected: false };
    const rejected: Health = { online: true, apiKeyRejected: true };
    const refusal = (status: number, code?: string): Answer => ({
      status,
      body: { statusCode: status, message: 'refused', ...(code && { code }) },
    });
    const keyRejected = refusal(401, 'HOST_API_KEY_REJECTED');
    const LANES_WARNING = 'Lanes on the VM are unknown and may be lost.';

    let answer: (path: string, body: string) => Answer;
    let requests: Array<{ path: string; body: string }>;
    let cached: Health;
    let fresh: Health;
    let remoteId: string;
    let server: ReturnType<typeof createServer>;

    beforeEach(async () => {
      answer = () => keyRejected;
      cached = rejected;
      fresh = rejected;
      requests = [];
      server = createServer({ key: fixtureTls.key, cert: fixtureTls.cert }, (request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const received = { path: request.url!, body: Buffer.concat(chunks).toString() };
          requests.push(received);
          const { status, body } = answer(received.path, received.body);
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(body));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      ({ remoteId } = await settle(await vmOperations.create(connectionId, input())));
      const { port } = server.address() as AddressInfo;
      await storage.updateRemoteBaseUrl(remoteId, `https://127.0.0.1:${port}`);
      await storage.updateRemoteTlsCertificate(remoteId, fixtureTls.cert);

      const client = new RemoteHostClient(storage, new RemoteApiKeyService(storage));
      const shared = new RemoteSharedVmService(storage, client, sharedVmStore);
      Object.assign(sharedVm, {
        assertAllowed: shared.assertAllowed.bind(shared),
        notify: shared.notify.bind(shared),
        fencedDestroy: shared.fencedDestroy.bind(shared),
        clearFence: shared.clearFence.bind(shared),
      });
      const health = {
        getState: () => ({ ...cached, versionMatches: true }),
        refresh: async () => ({ ...(cached = fresh), versionMatches: true }),
      };
      const guard = new RemoteWorktreeGuard(
        storage,
        client,
        health as never,
        { projectFolders: async () => [] } as never,
        {} as never,
      );
      Object.assign(worktrees, {
        assertRemoteHandoff: guard.assertRemoteHandoff.bind(guard),
        freezeRemoteEmpty: guard.freezeRemoteEmpty.bind(guard),
        thawRemoteAdmission: guard.thawRemoteAdmission.bind(guard),
      });
      const real = new DetachOperation(
        health as never,
        {
          get: (id: string) => storage.getRemoteProjectBinding(id),
          update: (id: string, patch: Parameters<typeof storage.updateRemoteProjectBinding>[1]) =>
            storage.updateRemoteProjectBinding(id, patch),
          delete: (id: string) => storage.deleteRemoteProjectBinding(id),
        } as never,
        {} as never,
        client,
        { thaw: async () => undefined } as never,
        { stop: async () => undefined, start: () => undefined } as never,
        { forcedLoss: async () => 'unknown', flipToHome: async () => undefined } as never,
        {} as never,
        {} as never,
        { partialGroups: async () => [], finish: async () => undefined } as never,
        { clear: () => undefined } as never,
        guard,
        { record: async () => undefined } as never,
        { buildHome: async () => undefined, recover: async () => [] } as never,
      );
      Object.assign(detach, {
        stepsFor: real.stepsFor.bind(real),
        assertCancellable: real.assertCancellable.bind(real),
        rollback: real.rollback.bind(real),
      });
      hostOffline = true;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    async function connectedProject(): Promise<string> {
      const { id } = await storage.createProject({
        name: 'connected',
        description: null,
        rootPath: join(directory, 'connected'),
        isTemplate: false,
      });
      await storage.createRemoteProjectBinding({ projectId: id, remoteId });
      await storage.updateRemoteProjectBinding(id, { state: 'remote' });
      return id;
    }

    /** The fence requests after the first `from` requests, as `<mode>:<operationId>`. */
    const fences = (from = 0) =>
      requests
        .slice(from)
        .filter(({ path }) => path.endsWith('/shared-vm/fence'))
        .map(({ body }) => JSON.parse(body) as { mode: string; operationId: string })
        .map(({ mode, operationId }) => `${mode}:${operationId}`);

    it.each([
      ['is known', rejected, rejected, undefined],
      ['shows only in the fresh health', good, rejected, true],
      ['is followed by a power-off', good, { online: false, apiKeyRejected: true }, true],
    ])(
      'finishes a forced Disconnect when the rejected key %s',
      async (_name, before, after, lanesFrozen) => {
        const projectId = await connectedProject();
        cached = before;
        fresh = after;
        const done = await settle(await operations.detach(remoteId, projectId, true));

        expect(done.steps.filter(({ error }) => error)).toEqual([]);
        expect(done.state).toBe('done');
        expect(done.details.laneWarning).toBe(LANES_WARNING);
        expect(done.details.lanesFrozen).toBe(lanesFrozen);
        expect(await storage.getRemoteProjectBinding(projectId)).toBeNull();
      },
    );

    it('cancels a forced Disconnect that stopped on the rejected key with a saved lane freeze', async () => {
      const projectId = await connectedProject();
      const { id } = await storage.createRemoteOperation({
        kind: 'detach',
        remoteId,
        projectId,
        details: { force: true, lanesFrozen: true },
        steps: [
          {
            id: 'preflight',
            label: 'Check the VM and the project',
            state: 'failed',
            startedAt: '2026-01-01T00:00:00.000Z',
            endedAt: '2026-01-01T00:00:01.000Z',
            error: { message: 'refused', code: 'LANES_UNKNOWN' },
          },
        ],
      });
      await storage.updateRemoteOperation(id, { state: 'failed' });

      expect(await runner.cancel(id)).toMatchObject({
        state: 'cancelled',
        details: {
          lanesFrozen: true,
          laneThawWarning: 'Lane admission on the VM may stay closed. Connect clears it.',
        },
      });
      expect(await storage.getRemoteProjectBinding(projectId)).toMatchObject({ state: 'remote' });
    });

    it('finishes a forced Reset with a connected project when the key is rejected', async () => {
      const projectId = await connectedProject();
      const done = await settle(
        await vmOperations.reset(remoteId, { ...forced, providerAuth: {} }),
      );

      expect(done.steps.filter(({ error }) => error)).toEqual([]);
      expect(done.state).toBe('done');
      expect(done.details.laneWarnings).toEqual([{ projectId, warning: LANES_WARNING }]);
      expect(calls.filter((call) => call.startsWith('destroy:'))).toEqual(['destroy:vm-101']);
      expect((await storage.getRemote(remoteId)).vmIdentity).toBe('vm-102');
      expect(await storage.getRemoteProjectBinding(projectId)).toMatchObject({ state: 'remote' });
    });

    it.each([
      ['401 HOST_API_KEY_REJECTED', keyRejected],
      ['404', refusal(404)],
    ])('finishes a forced Destroy when the VM answers %s', async (_name, reply) => {
      answer = () => reply;
      const started = await vmOperations.destroy(remoteId, forced);
      await runner.whenIdle(started.id);

      expect(calls.filter((call) => call.startsWith('destroy:'))).toEqual(['destroy:vm-101']);
      await expect(storage.getRemote(remoteId)).rejects.toBeInstanceOf(NotFoundError);
    });

    it.each([
      ['400', refusal(400)],
      ['401 without the code', refusal(401)],
      ['403', refusal(403, 'VM_OWNER_REQUIRED')],
      ['409', refusal(409, 'VM_FENCE_INVALID')],
    ])('refuses a forced Destroy when the VM answers %s', async (_name, reply) => {
      answer = () => reply;
      const failed = await settle(await vmOperations.destroy(remoteId, forced));

      expect(failed.steps.find(({ id }) => id === 'destroy')).toMatchObject({
        state: 'failed',
        error: { code: 'REMOTE_HOST_REQUEST_FAILED' },
      });
      expect(failed.details.destroyAttempted).toBeUndefined();
      expect(fakeVms.has(101)).toBe(true);
    });

    it('refuses Disconnect, Reset and Destroy without Force when the key is rejected', async () => {
      const unknownUsers = { code: 'VM_SHARED_PROJECTS_CONNECTED' };
      await expect(vmOperations.destroy(remoteId, { force: false })).rejects.toMatchObject(
        unknownUsers,
      );
      const projectId = await connectedProject();
      await expect(
        vmOperations.reset(remoteId, { force: false, providerAuth: {} }),
      ).rejects.toMatchObject(unknownUsers);
      const failed = await settle(await operations.detach(remoteId, projectId, false));

      expect(failed.steps[0]).toMatchObject({
        state: 'failed',
        error: { code: 'HOST_API_KEY_REJECTED' },
      });
      expect(await storage.getRemoteProjectBinding(projectId)).toMatchObject({ state: 'remote' });
      expect(fakeVms.has(101)).toBe(true);
    });

    describe.each(['destroy', 'reset'] as const)('a failed %s', (action) => {
      it.each([200, 500])(
        'can be cancelled before a delete was attempted, with fence clear answer %s',
        async (clearStatus) => {
          answer = (path, body) =>
            path.endsWith('/shared-vm/fence') && JSON.parse(body).mode === 'clear'
              ? { status: clearStatus, body: { fence: null } }
              : refusal(409, 'VM_FENCE_INVALID');
          const failed = await settle(
            action === 'destroy'
              ? await vmOperations.destroy(remoteId, forced)
              : await vmOperations.reset(remoteId, { ...forced, providerAuth: {} }),
          );
          expect(failed.steps.find(({ state }) => state === 'failed')?.id).toBe('destroy');
          expect(runner.view(failed).cancellable).toBe(true);

          const sent = requests.length;
          expect((await runner.cancel(failed.id)).state).toBe('cancelled');
          expect(fences(sent)).toEqual([`clear:${failed.id}`]);
          expect(fakeVms.has(101)).toBe(true);
          expect((await settle(await operations.updateHost(remoteId))).state).toBe('done');
        },
      );
    });
  });
});
