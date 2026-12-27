import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetEnvConfig } from '../../../common/config/env.config';
import { NotFoundError, VaultUnavailableError } from '../../../common/errors/error-types';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { fixtureTls } from '../../../common/test/tls-fixture';
import { readOpencodeCredentialFamilyV2 } from '../../provider-auth/opencode-credential-family.v2';
import { toOpencodeV2Credential } from '../../provider-auth/opencode-credentials';
import type { UnsavedLogin } from '../../provider-auth/provider-auth.dto';
import { ProviderAuthReleaseService } from '../../provider-auth/provider-auth-release.service';
import { ProviderAuthVaultService } from '../../provider-auth/provider-auth-vault.service';
import { ProviderAuthWritebackService } from '../../provider-auth/provider-auth-writeback.service';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import type { ProviderAuthPayload, RemoteOperation } from '../../storage/models/domain.models';
import { RemoteSharedVmService } from '../services/remote-shared-vm.service';
import { RemoteSharedVmStore } from '../services/remote-shared-vm.store';
import { ClaimOperation } from './claim.operation';
import { CreateVmOperation } from './create-vm.operation';
import { DestroyVmOperation } from './destroy-vm.operation';
import { RemoteOperationRunner } from './remote-operation.runner';
import { RemoteOperationsService } from './remote-operations.service';
import { ResetVmOperation } from './reset-vm.operation';
import { UpdateLoginsOperation } from './update-logins.operation';
import { VmOperationsService } from './vm-operations.service';

const mockLogged: unknown[] = [];

jest.mock('node:os', () => ({
  ...jest.requireActual('node:os'),
  userInfo: () => ({ username: 'alice' }),
  homedir: () => '/home/alice',
}));
jest.mock('./git-global-config', () => ({ buildGlobalGitConfigClaimFile: async () => null }));
jest.mock('../../../common/logging/logger', () => {
  const record = (...args: unknown[]) => {
    mockLogged.push(...args);
  };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record };
  return { ...jest.requireActual('../../../common/logging/logger'), createLogger: () => logger };
});

const AMBIGUOUS = 'PROVIDER_AUTH_LOGIN_AMBIGUOUS';
const NOT_STORED = 'PROVIDER_AUTH_LOGIN_NOT_STORED';
const VAULT_LOCKED = new VaultUnavailableError('locked').code;
const REPAIR = /more than one codex login.*not saved.*Logins tab, release each one.*retry/;
const LOGIN_FILES: Record<string, string> = {
  codex: '/.codex/auth.json',
  agy: '/.gemini/antigravity-cli/antigravity-oauth-token',
  opencode: '/.local/share/opencode/auth.json',
};

/** What the VM's login route does with a request. */
type Answer = 'answers' | 'drops' | 'fails' | 'garbage';

describe('provider logins of a VM row through setup, Reset and Destroy', () => {
  let sqlite: Database.Database;
  let directory: string;
  let storage: LocalStorageService;
  let vault: ProviderAuthVaultService;
  let writeback: ProviderAuthWritebackService;
  let release: ProviderAuthReleaseService;
  let runner: RemoteOperationRunner;
  let newRunner: () => RemoteOperationRunner;
  let operations: RemoteOperationsService;
  let vmOperations: VmOperationsService;
  let server: ReturnType<typeof createServer>;
  let port: number;
  let baseUrl: string;
  let remoteId: string;
  let answer: Answer;
  let claimFails: boolean;
  /** Requests to the login route of the VM. */
  let saves: number;
  /** Runs once in place of the delete, before or after DevChain records the attempt. */
  let removeFails: boolean;
  /** Runs once when an apply reaches the VM, before it writes the login files. */
  let onApply: (() => void) | null;
  /** The content of a login file whose check on the VM fails. */
  let rejectedLogin: string | null;
  let deleteFault: { when: 'before' | 'after'; run: () => void } | null;
  /** What Proxmox says about the VM; an error is a failed lookup. */
  let power: 'running' | 'stopped' | 'unknown' | Error;
  /** The operation that blocks new imports on the VM. */
  let fence: string | null;
  /** Runs once when the delete step turns to Proxmox: after the fence and the other users. */
  let onFenced: (() => void) | null;
  const published = new Map<string, RemoteOperation>();
  /** The one VM: its claim state and its login files by provider. */
  let vm: {
    exists: boolean;
    claimed: boolean;
    files: Map<string, { text: string; mtime: number }>;
  };

  /** The file that Codex writes; it names the account and the user. */
  const codex = (secret: string, account: string, user = account) => {
    const claims = {
      iss: 'https://issuer.example',
      sub: `sub-${user}`,
      'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: account },
    };
    return JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`,
        access_token: `secret-access-${secret}`,
        refresh_token: `secret-${secret}`,
        account_id: account,
      },
    });
  };
  /** A Codex login by its state: `A1` and `A2` are two refresh tokens of account A. */
  const login = (state: string) => codex(state, `account-${state[0]}`);
  /** An Antigravity login by its state; Google keeps the refresh token, here `G` of `G1` and `G2`. */
  const google = (state: string) =>
    JSON.stringify({
      token: {
        access_token: `secret-${state}`,
        refresh_token: `secret-refresh-${state[0]}`,
        expiry: '2026-12-23T00:00:00Z',
      },
      auth_method: 'consumer',
    });
  /** An OpenCode login; with an account, its access token names the user, as OpenAI's does. */
  const oauth = (secret: string, accountId?: string) => {
    const claims = { iss: 'https://issuer.example', sub: `sub-${accountId}`, jti: secret };
    return {
      type: 'oauth',
      refresh: `secret-${secret}`,
      access: accountId
        ? `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
        : `secret-access-${secret}`,
      expires: 1,
      ...(accountId && { accountId }),
    };
  };
  /** What `opencode.db` of an OpenCode 2 VM with this DevChain login makes the VM report. */
  const opencode2 = (id: string, entry: Record<string, unknown>) => {
    const path = join(directory, 'opencode.db');
    const db = new Database(path);
    db.exec(`CREATE TABLE IF NOT EXISTS credential
      (id text PRIMARY KEY, integration_id text, value text NOT NULL, time_updated integer NOT NULL)`);
    db.prepare('INSERT OR REPLACE INTO credential VALUES (?, ?, ?, ?)').run(
      `cred_devchain_${id}`,
      id,
      JSON.stringify(toOpencodeV2Credential(id, entry)),
      Date.now(),
    );
    db.close();
    return readOpencodeCredentialFamilyV2(path)!.content;
  };
  const family = async (provider: string, label: string, secret: string) =>
    (
      await storage.createProviderAuthEntry({
        provider,
        kind: 'family',
        label,
        payload: {
          payloadKind: 'files',
          content: provider === 'agy' ? google(secret) : login(secret),
        },
      })
    ).id;
  const opencode = async (
    providerId: string,
    entry: Record<string, unknown> = { type: 'oauth', refresh: `secret-${providerId}` },
  ) =>
    (
      await storage.createProviderAuthEntry({
        provider: 'opencode',
        kind: 'family',
        label: providerId,
        payload: {
          payloadKind: 'opencode-entry',
          providerId,
          entry,
        },
      })
    ).id;
  const stored = async (id: string) =>
    ((await storage.readProviderAuthPayload(id)) as { content: string }).content;
  const held = async (id = remoteId) =>
    (await vault.familiesOfRemote(id)).map(({ entryId }) => entryId).sort();
  // Each write gets a later file time, also within one millisecond.
  let lastWrite = 0;
  const vmWrites = (provider: string, text: string) => {
    lastWrite = Math.max(lastWrite + 1, Date.now());
    vm.files.set(provider, { text, mtime: lastWrite });
  };
  const poll = () => writeback.pullIfChanged(remoteId, baseUrl, fixtureTls.cert);
  const settle = async ({ id }: { id: string }, by = runner): Promise<RemoteOperation> => {
    await by.whenIdle(id);
    // A finished Destroy deletes its row with the remote; its last published state stays.
    return storage.getRemoteOperation(id).catch(() => published.get(id)!);
  };
  const failure = (operation: RemoteOperation) => {
    const step = operation.steps.find(({ state }) => state === 'failed');
    return step && { step: step.id, code: step.error?.code, message: step.error?.message };
  };
  const setUp = async (providerAuth: Record<string, string>) => {
    vm.claimed = false;
    vm.files.clear();
    return settle(await operations.claim({ remoteId, port, providerAuth } as never));
  };
  const reset = (providerAuth: Record<string, string> = {}, force = false) =>
    vmOperations.reset(remoteId, { providerAuth, force, port } as never);
  const destroy = (force = false) => vmOperations.destroy(remoteId, { force } as never);
  const starts: Array<[string, () => Promise<RemoteOperation>]> = [
    ['Destroy', () => destroy()],
    ['Reset', () => reset()],
  ];
  /** The logins that a stopped operation asks about. */
  const question = ({ details }: RemoteOperation) =>
    (details.familyPull as { unsavedLogins?: UnsavedLogin[] }).unsavedLogins ?? [];
  const confirmLogins = (id: string, confirmedUnsavedLogins: UnsavedLogin[]) =>
    operations.retry(id, undefined, undefined, { confirmedUnsavedLogins });
  /** Accepts the loss of these logins as the operation names them now. */
  const confirm = async (id: string, ...names: string[]) => {
    const asked = question(await storage.getRemoteOperation(id));
    return confirmLogins(
      id,
      names.map(
        (name) => asked.find((login) => login.name === name) ?? { name, id: '0'.repeat(32) },
      ),
    );
  };
  const named = (...names: string[]) =>
    names.map((name) => ({ name, id: expect.stringMatching(/^[0-9a-f]{32}$/) }));
  const CHANGED = 'This login changed after you confirmed.';
  const resumeAfterRestart = async (operation: RemoteOperation) => {
    await storage.updateRemoteOperation(operation.id, {
      state: 'running',
      steps: operation.steps.map((step) =>
        step.state === 'failed' ? { ...step, state: 'running' as const, error: null } : step,
      ),
    });
    const restarted = newRunner();
    await restarted.onApplicationBootstrap();
    const resumed = await settle(operation, restarted);
    restarted.onApplicationShutdown();
    return resumed;
  };

  beforeEach(async () => {
    process.env.HOST_IMAGE_URL = 'https://images.example/devchain-host-1.4.0.qcow2';
    process.env.HOST_IMAGE_SHA256 = 'a'.repeat(64);
    resetEnvConfig();
    mockLogged.length = 0;
    directory = mkdtempSync(join(tmpdir(), 'devchain-vm-logins-'));
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(
      database.db,
      new IntegrationCredentialCipher({ secretDirectory: directory, machineIdentity: 'test:u' }),
    );
    vm = { exists: true, claimed: true, files: new Map() };
    answer = 'answers';
    claimFails = false;
    saves = 0;
    deleteFault = null;
    removeFails = false;
    power = 'running';
    onApply = null;
    rejectedLogin = null;
    fence = null;
    onFenced = null;

    server = createServer({ key: fixtureTls.key, cert: fixtureTls.cert }, (request, response) => {
      saves += 1;
      if (answer === 'drops') return void request.socket.destroy();
      response.writeHead(answer === 'fails' ? 500 : 200, { 'content-type': 'application/json' });
      if (answer !== 'answers') return void response.end('{"unexpected":"secret-body"}');
      const since = Number(new URL(request.url!, baseUrl).searchParams.get('since'));
      const reports = [...vm.files]
        .filter(([, { mtime }]) => mtime > since)
        .map(([provider, { text, mtime }]) => ({
          provider,
          files: [
            {
              path: `/home/alice${LOGIN_FILES[provider]}`,
              contentBase64: Buffer.from(text).toString('base64'),
              mtime,
            },
          ],
        }));
      response.end(JSON.stringify(reports));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address() as AddressInfo);
    baseUrl = `https://127.0.0.1:${port}`;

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
      sslFingerprint: 'a'.repeat(64),
      tokenId: 'root@pam!devchain',
      tokenSecret: 'synthetic',
    });
    ({ id: remoteId } = await storage.createRemote({
      name: 'vm-a',
      kind: 'proxmox',
      baseUrl,
      vmProviderConnectionId: connection.id,
      vmIdentity: 'vm-101',
      vmSpec: { cores: 2, memory: 4096, disk: 30 },
    }));
    await storage.updateRemoteTlsCertificate(remoteId, fixtureTls.cert);

    const adapters = {
      isSupported: (provider: string) => provider in LOGIN_FILES,
      getSupportedProviders: () => Object.keys(LOGIN_FILES),
    } as never;
    const apiKeys = {
      headers: async () => ({}),
      getOrCreate: async () => `dck_${'a'.repeat(43)}`,
    } as never;
    vault = new ProviderAuthVaultService(storage, adapters, {} as never);
    writeback = new ProviderAuthWritebackService(storage, vault, apiKeys);
    release = new ProviderAuthReleaseService(vault, writeback);

    const host = {
      certificateOf: async () => fixtureTls.cert,
      runtimeAt: async () =>
        vm.claimed
          ? { version: (await import('../../../common/app-version')).getAppVersion() }
          : { state: 'unclaimed', imageVersion: '1.4.0' },
      claim: async (
        _url: string,
        _certificate: string,
        body: { providerAuth: { files: Array<{ path: string; contentBase64: string }> } },
      ) => {
        if (claimFails) throw new Error('The claim got no answer');
        for (const { path, contentBase64 } of body.providerAuth.files) {
          const provider = Object.keys(LOGIN_FILES).find((id) => path.endsWith(LOGIN_FILES[id]));
          if (provider) vmWrites(provider, Buffer.from(contentBase64, 'base64').toString());
        }
        vm.claimed = true;
        return 'claimed';
      },
      remoteRuntime: async () => ({
        version: (await import('../../../common/app-version')).getAppVersion(),
      }),
      listSessions: async () => [],
      applyProviderAuth: async (
        _remoteId: string,
        bundle: {
          files: Array<{ path: string; contentBase64: string }>;
          remove?: { files: string[] };
        },
      ) => {
        const providerOf = (path: string) =>
          Object.keys(LOGIN_FILES).find((id) => path.endsWith(LOGIN_FILES[id]))!;
        if (bundle.remove && removeFails) throw new Error('connection lost');
        if (!bundle.remove) {
          const run = onApply;
          onApply = null;
          run?.();
        }
        for (const path of bundle.remove?.files ?? []) vm.files.delete(providerOf(path));
        for (const { path, contentBase64 } of bundle.files)
          vmWrites(providerOf(path), Buffer.from(contentBase64, 'base64').toString());
      },
      verifyProviderAuth: async (_remoteId: string, provider: string) => {
        const text = vm.files.get(provider)?.text;
        return { ok: !text || text !== rejectedLogin, summary: '', hint: null };
      },
      sharedVmNotify: async () => ({ results: [] }),
      sharedVmFence: async (_id: string, input: { mode: string; operationId: string }) => {
        fence = input.mode === 'set' ? input.operationId : null;
        return { fence: null };
      },
      sharedVmRoster: async () => {
        const own = { user: 'alice', port: 3000, version: null };
        return { instances: [{ ...own, connectedCount: 0, connectedProjectIds: [] }] };
      },
    } as never;
    const health = {
      refresh: async () => ({ online: true, versionMatches: true, version: null }),
    } as never;
    // Every isolated login ends without a login.
    const generation = {
      id: 'generation',
      sessionId: 'session',
      state: 'failed',
      finishedAt: 'now',
      entries: [],
    };
    const generator = {
      start: async () => generation,
      get: () => generation,
      cancel: async () => undefined,
    } as never;
    const lifecycle = {
      image: (url: string, sha256: string) => ({ url, sha256, version: '1.4.0', filename: 'i' }),
      assertReachable: async () => undefined,
      plan: async () => ({ templateVmid: 100, vmid: 102 }),
      ensureImage: async () => 'local:import/image.qcow2',
      ensureTemplate: async () => 100,
      clone: async () => {
        vm = { exists: true, claimed: false, files: new Map() };
        return 'vm-102';
      },
      configure: async () => undefined,
      start: async () => undefined,
      waitIp: async () => ({ address: baseUrl, bootstrapUrl: baseUrl }),
      readCertificate: async () => fixtureTls.cert,
    } as never;
    const failDelete = (when: 'before' | 'after') => {
      if (deleteFault?.when !== when) return;
      const { run } = deleteFault;
      deleteFault = null;
      run();
      throw new Error('Proxmox did not answer');
    };
    const destroyVm = async () => {
      failDelete('after');
      vm = { exists: false, claimed: false, files: new Map() };
    };
    const provider = {
      getOwnedVm: async () => ({ vmid: 101, name: 'dc-vm-a' }),
      assertOwnedVmIdentity: async (identity: string) => {
        if (!vm.exists) throw new NotFoundError('VM', identity);
        return 101;
      },
      assertOwnedVmid: async () => undefined,
      // As without the audit permission: the provider never proves an idle VM.
      confirmsVmIdle: async () => false,
      getPowerState: async () => {
        if (power instanceof Error) throw power;
        return power;
      },
      destroyVm,
      destroyOwnedVmid: destroyVm,
    };
    const providers = {
      checkPermissions: async () => ({ ok: true, missing: [] }),
      forConnection: async () => {
        if (fence) {
          onFenced?.();
          onFenced = null;
        }
        return provider;
      },
    } as never;
    const attach = { kind: 'attach', steps: [], interrupt: async () => {}, forget: () => {} };
    const detach = {
      kind: 'detach',
      steps: [],
      stepsFor: () => [{ id: 'flip', label: 'Move home', run: async () => undefined }],
      interrupt: async () => {},
    };
    const claim = new ClaimOperation(
      storage,
      health,
      host,
      vault,
      generator,
      {} as never,
      apiKeys,
      { pollIntervalMs: 1, claimInstallTimeoutMs: 1, claimStartTimeoutMs: 1 } as never,
    );
    const create = new CreateVmOperation(storage, lifecycle, providers, claim, host);
    const sharedVm = new RemoteSharedVmService(storage, host, new RemoteSharedVmStore(database.db));
    const fencedDestroy = sharedVm.fencedDestroy.bind(sharedVm);
    sharedVm.fencedDestroy = async (input) => {
      failDelete('before');
      await fencedDestroy(input);
    };
    const resetVm = new ResetVmOperation(
      storage,
      providers,
      writeback,
      detach as never,
      create,
      attach as never,
      { deleteRemote: () => undefined } as never,
      { assertRemoteHandoff: async () => undefined } as never,
      sharedVm,
      { keepBeforeReset: async () => 'unreadable', forgetVersion: () => undefined } as never,
    );
    const destroyOperation = new DestroyVmOperation(
      storage,
      providers,
      writeback,
      lifecycle,
      sharedVm,
    );
    const updateLogins = new UpdateLoginsOperation(
      storage,
      host,
      vault,
      writeback,
      claim,
      generator,
    );
    newRunner = () =>
      new RemoteOperationRunner(
        storage,
        {
          broadcastEvent: (_topic: string, _type: string, payload: RemoteOperation) =>
            published.set(payload.id, payload),
        } as never,
        attach as never,
        detach as never,
        claim,
        { kind: 'update_host' } as never,
        create,
        resetVm,
        destroyOperation,
        undefined,
        updateLogins,
      );
    runner = newRunner();
    const none = {} as never;
    operations = new RemoteOperationsService(
      storage,
      runner,
      none,
      vault,
      adapters,
      none,
      none,
      health,
      none,
      none,
      none,
      host,
      none,
    );
    vmOperations = new VmOperationsService(
      storage,
      runner,
      operations,
      vault,
      providers,
      lifecycle,
      health,
      sharedVm,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const operationText = JSON.stringify(await storage.listRemoteOperations({ limit: 100 }));
    runner.onApplicationShutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
    delete process.env.HOST_IMAGE_URL;
    delete process.env.HOST_IMAGE_SHA256;
    resetEnvConfig();
    const text = mockLogged
      .map((item) =>
        JSON.stringify(item, (_key, value) =>
          value instanceof Error ? { ...value, text: `${value.message} ${value.stack}` } : value,
        ),
      )
      .join('\n');
    // Tokens, account ids, and the user ids in `sub`.
    for (const secret of ['secret-', 'account-', 'sub-']) {
      expect(text).not.toContain(secret);
      expect(operationText).not.toContain(secret);
    }
    expect(text).not.toContain(Buffer.from('secret-').toString('base64').slice(0, 9));
  });

  describe('setup of a VM row that holds a login', () => {
    let a: string;
    let b: string;

    beforeEach(async () => {
      a = await family('codex', 'Account A', 'A1');
      b = await family('codex', 'Account B', 'B1');
      await vault.checkout(a, remoteId);
    });

    it('keeps only the new login, and a refresh on the VM goes into its entry', async () => {
      expect(await setUp({ codex: `reuse:${b}` })).toMatchObject({ state: 'done' });
      expect(await held()).toEqual([b]);

      vmWrites('codex', login('B2'));
      await poll();
      expect(await stored(a)).toBe(login('A1'));
      expect(await stored(b)).toBe(login('B2'));
    });

    it.each([
      ['left out', {}],
      ['skipped', { codex: 'skip' }],
    ])('frees the login of a provider that is %s', async (_case, choice) => {
      const agy = await family('agy', 'Google', 'G1');
      expect(await setUp({ agy: `reuse:${agy}`, ...choice })).toMatchObject({ state: 'done' });
      expect(await held()).toEqual([agy]);
    });

    it('keeps only the chosen one of two OpenCode logins', async () => {
      const [first, second] = [await opencode('openai'), await opencode('xai')];
      await vault.checkout(first, remoteId);
      await vault.checkout(second, remoteId);
      const done = await setUp({ codex: `reuse:${a}`, opencode: `reuse:${second}` });
      expect(done.state).toBe('done');
      expect(await held()).toEqual([a, second].sort());
    });

    it('keeps the old login when the new sign-in fails', async () => {
      const failed = await setUp({ codex: 'generate' });
      expect(failure(failed)).toMatchObject({ code: 'PROVIDER_AUTH_GENERATION_FAILED' });
      expect(await held()).toEqual([a]);
    });

    it('saves the old logins before the first checkout', async () => {
      const checkout = vault.checkout.bind(vault);
      const recorded: unknown[] = [];
      jest.spyOn(vault, 'checkout').mockImplementation(async (id, remote) => {
        const [operation] = await storage.listRemoteOperations({ remoteId, states: ['running'] });
        recorded.push(operation.details.heldBefore);
        return checkout(id, remote);
      });
      await setUp({ codex: `reuse:${b}` });
      expect(recorded).toEqual([[a]]);
    });

    describe('cancelled before the claim', () => {
      const failBeforeClaim = async (codex: string) => {
        jest.spyOn(vault, 'buildClaimBundle').mockRejectedValueOnce(new Error('disk full'));
        const failed = await setUp({ codex: `reuse:${codex}` });
        expect(failure(failed)?.step).toBe('build_bundle');
        return failed;
      };

      it('gives the old login back and frees the new one', async () => {
        const failed = await failBeforeClaim(b);
        expect(await held()).toEqual([b]);
        await runner.cancel(failed.id);
        expect(await held()).toEqual([a]);
        expect((await vault.get(b)).checkedOutRemoteId).toBeNull();
      });

      it('frees a login whose checkout the operation did not record', async () => {
        const failed = await setUp({ codex: `reuse:${b}`, agy: 'generate' });
        expect(await held()).toEqual([a, b].sort());
        const { providerAuth, ...details } = failed.details;
        const states = structuredClone(providerAuth) as Record<string, { checkedOut?: string[] }>;
        delete states.codex.checkedOut;
        await storage.updateRemoteOperation(failed.id, {
          details: { ...details, providerAuth: states },
        });
        await runner.cancel(failed.id);
        expect(await held()).toEqual([a]);
      });

      it('keeps a login that the setup used again', async () => {
        await runner.cancel((await failBeforeClaim(a)).id);
        expect(await held()).toEqual([a]);
      });

      it.each(['taken by another VM', 'deleted'])(
        'finishes when the old login is %s',
        async (is) => {
          const failed = await failBeforeClaim(b);
          const other = await storage.createRemote({
            name: 'vm-b',
            kind: 'address',
            baseUrl: 'https://vm-b:3000',
          });
          if (is === 'deleted') await storage.deleteProviderAuthEntry(a);
          else await vault.checkout(a, other.id);

          await runner.cancel(failed.id);
          expect((await storage.getRemoteOperation(failed.id)).state).toBe('cancelled');
          expect(await held()).toEqual([]);
          expect(await held(other.id)).toEqual(is === 'deleted' ? [] : [a]);
        },
      );
    });

    it('refuses a cancel after the claim started and keeps the new login', async () => {
      claimFails = true;
      const failed = await setUp({ codex: `reuse:${b}` });
      expect(failure(failed)?.step).toBe('claim');
      await expect(runner.cancel(failed.id)).rejects.toMatchObject({
        details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
      });
      expect(await held()).toEqual([b]);
    });
  });

  describe('a VM row that holds two Codex logins', () => {
    let a: string;
    let b: string;

    beforeEach(async () => {
      a = await family('codex', 'Account A', 'A1');
      b = await family('codex', 'Account B', 'B1');
      await vault.checkout(a, remoteId);
      await vault.checkout(b, remoteId);
      vmWrites('codex', login('B2'));
    });

    const expectStoredUnchanged = async () => {
      expect(await stored(a)).toBe(login('A1'));
      expect(await stored(b)).toBe(login('B1'));
    };

    it('changes neither login and still saves another provider', async () => {
      const agy = await family('agy', 'Google', 'G1');
      await vault.checkout(agy, remoteId);
      vmWrites('agy', google('G2'));

      await poll();
      await expectStoredUnchanged();
      const pull = await writeback.pullFamiliesNow(remoteId);
      expect(pull).toMatchObject({ pulled: false, ambiguous: ['codex'] });
      expect(pull).not.toHaveProperty('notStored');
      await expectStoredUnchanged();
      expect(await stored(agy)).toBe(google('G2'));
    });

    it.each([
      ['Destroy', () => destroy()],
      ['Reset', () => reset({ codex: `reuse:${b}` })],
    ])('stops an unforced %s until the unused login is released', async (_name, start) => {
      const failed = await settle(await start());
      expect(failure(failed)).toEqual({
        step: 'pull_families',
        code: AMBIGUOUS,
        message: expect.stringMatching(REPAIR),
      });
      const again = await settle(await operations.retry(failed.id));
      expect(failure(again)?.code).toBe(AMBIGUOUS);
      expect(vm.exists).toBe(true);
      await expectStoredUnchanged();

      expect((await release.release(a)).pullStatus).toBe('not-needed');
      expect(await settle(await operations.retry(failed.id))).toMatchObject({
        state: 'done',
        details: { force: false, familyPull: { pulled: true } },
      });
      expect(await stored(a)).toBe(login('A1'));
      expect(await stored(b)).toBe(login('B2'));
    });

    it('goes on with Force and says that the newest login was not saved', async () => {
      const done = await settle(await destroy(true));
      expect(done).toMatchObject({
        state: 'done',
        details: { familyPull: { pulled: false, ambiguous: ['codex'] } },
      });
      expect(vm.exists).toBe(false);
      await expectStoredUnchanged();
    });

    it('does not trust an entry that already has the content of the VM', async () => {
      vmWrites('codex', login('A1'));
      expect(await writeback.pullFamiliesNow(remoteId)).toMatchObject({ pulled: false });
      await expectStoredUnchanged();

      await release.release(a);
      await poll();
      await expectStoredUnchanged();
    });

    it.each([false, true])('refuses a Reset without a choice (force: %s)', async (force) => {
      await expect(reset({}, force)).rejects.toMatchObject({
        message: expect.stringMatching(REPAIR),
        details: { code: AMBIGUOUS },
      });
      expect(await storage.listRemoteOperations({ remoteId })).toEqual([]);
      expect(vm.exists).toBe(true);

      await release.release(a);
      expect(await settle(await reset({}, force))).toMatchObject({ state: 'done' });
      expect(vm.files.get('codex')?.text).toBe(login('B2'));
      expect(await held()).toEqual([b]);
    });
  });

  describe('a final pull that saves nothing', () => {
    let a: string;

    beforeEach(async () => {
      a = await family('codex', 'Account A', 'A1');
      await vault.checkout(a, remoteId);
      vmWrites('codex', login('A2'));
    });

    const faults: Array<[string, () => void, RegExp]> = [
      ['gets no answer', () => (answer = 'drops'), /did not answer/],
      ['fails', () => (answer = 'fails'), /did not answer/],
      ['gets an unreadable answer', () => (answer = 'garbage'), /did not answer/],
      [
        'cannot be stored',
        () => {
          jest
            .spyOn(storage, 'refreshProviderAuthLogin')
            .mockRejectedValue(new Error('disk full near secret-A2'));
        },
        /returned its newest codex login, but DevChain could not store it/,
      ],
    ];
    const cases = faults.flatMap(([fault, inject, reason]) =>
      starts.map(([name, start]) => ({ name, start, fault, inject, reason })),
    );

    it.each(cases)(
      'stops an unforced $name, its Retry and its resume when the pull $fault',
      async ({ start, inject, reason }) => {
        inject();
        const failed = await settle(await start());
        const retried = await settle(await operations.retry(failed.id));
        const resumed = await resumeAfterRestart(retried);
        for (const operation of [failed, retried, resumed]) {
          expect(failure(operation)).toEqual({
            step: 'pull_families',
            code: 'REMOTE_OFFLINE',
            message: expect.stringMatching(reason),
          });
          expect(operation.details).toMatchObject({ force: false, familyPull: { pulled: false } });
        }
        expect(vm).toMatchObject({ exists: true, claimed: true });
        expect(await stored(a)).toBe(login('A1'));

        // Only the user's explicit confirmation goes on, with the last stored login.
        const forced = await settle(
          await operations.retry(failed.id, undefined, undefined, { force: true } as never),
        );
        expect(forced).toMatchObject({
          state: 'done',
          details: { force: true, familyPull: { pulled: false } },
        });
        expect(await stored(a)).toBe(login('A1'));
      },
    );
  });

  it('saves a login that the VM wrote with an older file time', async () => {
    const a = await family('codex', 'Account A', 'A1');
    await vault.checkout(a, remoteId);
    vm.files.set('codex', { text: login('A2'), mtime: 2_000 });
    await poll();
    vm.files.set('codex', { text: login('A3'), mtime: 1_000 });
    expect(await writeback.pullFamiliesNow(remoteId)).toMatchObject({ pulled: true });
    expect(await stored(a)).toBe(login('A3'));
  });

  it('does not count an OpenCode file that it cannot read as saved', async () => {
    await vault.checkout(await opencode('openai'), remoteId);
    vmWrites('opencode', '{"openai": secret-broken');
    expect(await writeback.pullFamiliesNow(remoteId)).toMatchObject({
      pulled: false,
      notStored: ['opencode'],
    });
  });

  describe('a login that only the VM has', () => {
    const account = (id: string) => ({ [id]: { type: 'oauth', refresh: `secret-${id}` } });

    it.each(starts)(
      'stops an unforced %s until the user accepts each one',
      async (_name, start) => {
        vmWrites('codex', login('own'));
        const failed = await settle(await start());
        const retried = await settle(await operations.retry(failed.id));
        const resumed = await resumeAfterRestart(retried);
        for (const operation of [failed, retried, resumed]) {
          expect(failure(operation)).toEqual({
            step: 'pull_families',
            code: NOT_STORED,
            message: expect.stringMatching(/a codex login that DevChain did not save.*Confirm/),
          });
        }

        // The first confirmation stays, so the second one asks only for the new login.
        vmWrites('opencode', JSON.stringify(account('xai')));
        const second = await settle(await confirm(failed.id, 'codex'));
        expect(failure(second)).toMatchObject({
          code: NOT_STORED,
          message: expect.stringContaining('an opencode (xai) login'),
        });
        expect(failure(second)?.message).not.toContain('codex');
        expect(vm).toMatchObject({ exists: true, claimed: true });

        expect(await settle(await confirm(failed.id, 'opencode:xai'))).toMatchObject({
          state: 'done',
          details: {
            force: false,
            familyPull: { unsavedLogins: named('codex', 'opencode:xai') },
          },
        });
      },
    );

    it('goes on with Force and names it', async () => {
      vmWrites('codex', login('own'));
      expect(await settle(await destroy(true))).toMatchObject({
        state: 'done',
        details: { familyPull: { unsavedLogins: named('codex') } },
      });
    });

    it('is named next to an OpenCode login that is stored', async () => {
      await vault.checkout(await opencode('openai'), remoteId);
      vmWrites('opencode', JSON.stringify({ ...account('openai'), ...account('xai') }));
      expect(await writeback.pullFamiliesNow(remoteId)).toMatchObject({
        unsavedLogins: named('opencode:xai'),
      });
    });

    it.each([
      ['OpenCode API keys', 'opencode', { a: { type: 'api', key: 'k' }, b: { type: 'wellknown' } }],
      ['a Codex API key', 'codex', { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null }],
    ])('is not %s', async (_case, provider, file) => {
      vmWrites(provider, JSON.stringify(file));
      const done = await settle(await destroy());
      expect(done.state).toBe('done');
      expect(done.details.familyPull).not.toHaveProperty('unsavedLogins');
    });

    it('is not a released login whose newest content is stored', async () => {
      const a = await family('codex', 'Account A', 'A1');
      await vault.checkout(a, remoteId);
      vmWrites('codex', login('A2'));
      await release.release(a);
      expect(await stored(a)).toBe(login('A2'));
      expect(await settle(await destroy())).toMatchObject({ state: 'done' });
    });

    it.each(starts)(
      'stops an unforced %s when no login is held and the VM gives no answer',
      async (_name, start) => {
        answer = 'drops';
        expect(failure(await settle(await start()))).toMatchObject({
          step: 'pull_families',
          code: 'REMOTE_OFFLINE',
        });
        expect(vm.exists).toBe(true);
      },
    );
  });

  describe('a delete that failed', () => {
    let a: string;

    beforeEach(async () => {
      a = await family('codex', 'Account A', 'A1');
      await vault.checkout(a, remoteId);
      vmWrites('codex', login('A2'));
    });

    it.each(starts)(
      'before the attempt: Retry of %s saves the newest login first',
      async (_name, start) => {
        deleteFault = { when: 'before', run: () => vmWrites('codex', login('A3')) };
        const failed = await settle(await start());
        expect(failure(failed)?.step).toBe('destroy');
        expect(await stored(a)).toBe(login('A2'));

        answer = 'drops';
        const unsaved = await settle(await operations.retry(failed.id));
        expect(failure(unsaved)).toMatchObject({ step: 'destroy', code: 'REMOTE_OFFLINE' });
        expect(unsaved.details).toMatchObject({ force: false, familyPull: { pulled: false } });
        expect(vm.exists).toBe(true);

        answer = 'answers';
        expect(await settle(await operations.retry(failed.id))).toMatchObject({
          state: 'done',
          details: { force: false, familyPull: { pulled: true } },
        });
        expect(await stored(a)).toBe(login('A3'));
      },
    );

    it('goes on with Force when the last save fails, and says so', async () => {
      deleteFault = { when: 'before', run: () => (answer = 'drops') };
      const failed = await settle(await destroy(true));
      expect(failed.details).toMatchObject({ familyPull: { pulled: true } });
      expect(await settle(await operations.retry(failed.id))).toMatchObject({
        state: 'done',
        details: { force: true, familyPull: { pulled: false } },
      });
    });

    describe('after the attempt', () => {
      const failAfterAttempt = async (
        start: () => Promise<RemoteOperation>,
        run: () => void = () => undefined,
      ) => {
        deleteFault = { when: 'after', run };
        const failed = await settle(await start());
        expect(failure(failed)).toMatchObject({ step: 'destroy', code: null });
        expect(vm.exists).toBe(true);
        return failed;
      };
      const confirmed = (start: () => Promise<RemoteOperation>) => async () =>
        confirm((await settle(await start())).id, 'codex');

      it.each(starts)(
        'Retry of %s reads the VM once more and asks nothing when nothing changed',
        async (_name, start) => {
          vmWrites('codex', login('B1'));
          const failed = await failAfterAttempt(confirmed(start));
          const before = saves;
          const done = await settle(await operations.retry(failed.id));
          expect(done.state).toBe('done');
          expect(saves).toBe(before + 1);
          expect(question(done)).toMatchObject(named('codex'));
        },
      );

      it.each(starts)(
        'Retry of %s finishes when the VM is off and keeps the last result',
        async (_name, start) => {
          vmWrites('codex', login('B1'));
          const failed = await failAfterAttempt(confirmed(start), () => (answer = 'drops'));
          power = 'stopped';
          const done = await settle(await operations.retry(failed.id));
          expect(done.state).toBe('done');
          expect(question(done)).toMatchObject(named('codex'));
          expect(done.details.familyPull).toEqual(failed.details.familyPull);
          expect(done.details).toMatchObject({ force: false, loginsNotReadAgain: true });
        },
      );

      it.each(
        starts.flatMap(([name, start]) =>
          (['running', 'unknown', new Error('lookup failed')] as const).map((state) => ({
            name,
            start,
            state,
            says: state instanceof Error ? 'nothing' : state,
          })),
        ),
      )(
        'stops the Retry of $name for one failed read while Proxmox says $says',
        async ({ start, state }) => {
          vmWrites('codex', login('B1'));
          const failed = await failAfterAttempt(confirmed(start), () => (answer = 'fails'));
          power = state;
          const stopped = await settle(await operations.retry(failed.id));
          expect(failure(stopped)).toMatchObject({ step: 'destroy', code: 'REMOTE_OFFLINE' });
          expect(stopped.details.force).toBe(false);
          expect(stopped.details.familyPull).toEqual(failed.details.familyPull);
          expect(vm.exists).toBe(true);

          answer = 'answers';
          const done = await settle(await operations.retry(failed.id));
          expect(done.state).toBe('done');
          expect(done.details).not.toHaveProperty('loginsNotReadAgain');
        },
      );

      it.each(starts)('Retry of %s does not read a VM that is gone', async (_name, start) => {
        deleteFault = { when: 'after', run: () => (vm.exists = false) };
        const failed = await settle(await start());
        const before = saves;
        expect(await settle(await operations.retry(failed.id))).toMatchObject({ state: 'done' });
        expect(saves).toBe(before);
      });

      const resumes: Array<[string, (failed: RemoteOperation) => Promise<RemoteOperation>]> = [
        ['Retry', async (failed) => settle(await operations.retry(failed.id))],
        ['a restart', resumeAfterRestart],
      ];
      it.each(
        starts.flatMap(([name, start]) =>
          resumes.map(([how, resume]) => ({ name, start, how, resume })),
        ),
      )(
        'stops $name for a login made before $how, and goes on only with a confirmation',
        async ({ start, resume }) => {
          const failed = await failAfterAttempt(start);
          vmWrites('codex', login('Z1'));
          const expectStop = (operation: RemoteOperation) => {
            expect(failure(operation)).toEqual({
              step: 'destroy',
              code: NOT_STORED,
              // The attempt ended the Cancel.
              message: expect.stringMatching(/a codex login.*Confirm to go on\.$/),
            });
            expect(vm.files.get('codex')?.text).toBe(login('Z1'));
          };
          expectStop(await resume(failed));
          // The earlier delete can still finish, so new imports stay blocked.
          expect(fence).toBe(failed.id);
          await expect(runner.cancel(failed.id)).rejects.toMatchObject({
            details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
          });
          expectStop(await settle(await operations.retry(failed.id)));

          expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({
            state: 'done',
            details: { force: false, familyPull: { unsavedLogins: named('codex') } },
          });
          expect(await stored(a)).toBe(login('A2'));
        },
      );

      it.each(starts)(
        'still asks before %s about a login that the VM named before it went off',
        async (_name, start) => {
          const failed = await failAfterAttempt(start);
          vmWrites('codex', login('Z1'));
          await settle(await operations.retry(failed.id));
          answer = 'drops';
          const running = await settle(await operations.retry(failed.id));
          expect(failure(running)).toMatchObject({ step: 'destroy', code: NOT_STORED });
          power = 'stopped';
          const stopped = await settle(await operations.retry(failed.id));
          expect(failure(stopped)).toEqual(failure(running));
          expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        },
      );

      const refusals: Array<[string, () => Promise<unknown>, string]> = [
        [
          'cannot be stored',
          async () =>
            jest.spyOn(storage, 'refreshProviderAuthLogin').mockRejectedValue(new Error('full')),
          'REMOTE_OFFLINE',
        ],
        [
          'can belong to two entries',
          async () => vault.checkout(await family('codex', 'Account C', 'C1'), remoteId),
          AMBIGUOUS,
        ],
      ];
      it.each(
        starts.flatMap(([name, start]) =>
          refusals.map(([why, prepare, code]) => ({ name, start, why, prepare, code })),
        ),
      )('stops the Retry of $name for a login that $why', async ({ start, prepare, code }) => {
        const failed = await failAfterAttempt(start);
        vmWrites('codex', login('A3'));
        await prepare();
        const stopped = await settle(await operations.retry(failed.id));
        expect(failure(stopped)).toMatchObject({ step: 'destroy', code });
        expect(vm.exists).toBe(true);

        // A VM that does not answer any more does not settle it.
        answer = 'drops';
        for (const state of ['running', 'stopped'] as const) {
          power = state;
          const silent = await settle(await operations.retry(failed.id));
          expect(failure(silent)).toEqual(failure(stopped));
        }
        expect(vm.exists).toBe(true);
        const forced = await operations.retry(failed.id, undefined, undefined, {
          force: true,
        } as never);
        expect(await settle(forced)).toMatchObject({
          state: 'done',
          details: { familyPull: stopped.details.familyPull, loginsNotReadAgain: true },
        });
      });

      it.each([
        ['Destroy', () => destroy(true)],
        ['Reset', () => reset({}, true)],
      ])('Retry of a forced %s goes on and names the new login', async (_name, start) => {
        const failed = await failAfterAttempt(start);
        vmWrites('codex', login('Z1'));
        expect(await settle(await operations.retry(failed.id))).toMatchObject({
          state: 'done',
          details: { familyPull: { unsavedLogins: named('codex') } },
        });
      });
    });
  });

  describe('a login on the VM that is not proven to be the stored one', () => {
    const hold = async (id: string) => {
      await vault.checkout(id, remoteId);
      return id;
    };
    const payload = (id: string) => storage.readProviderAuthPayload(id);
    const expectStopped = (operation: RemoteOperation, lost: string, step = 'pull_families') => {
      expect(failure(operation)).toMatchObject({ step, code: NOT_STORED });
      expect(operation.details).toMatchObject({ familyPull: { unsavedLogins: named(lost) } });
      expect(vm).toMatchObject({ exists: true, claimed: true });
    };
    const lastSave = async (id: string) => (await vault.get(id)).lastWritebackAt;

    interface Other {
      name: string;
      provider: string;
      stored: () => Promise<string>;
      onVm: () => string;
      lost: string;
    }
    const codexEntry = async (content: string) =>
      (
        await storage.createProviderAuthEntry({
          provider: 'codex',
          kind: 'family',
          label: 'Account A',
          payload: { payloadKind: 'files', content },
        })
      ).id;
    const withoutAccount = (secret: string) =>
      JSON.stringify({ tokens: { refresh_token: `secret-${secret}` } });
    const others: Other[] = [
      {
        name: 'Codex, another account',
        provider: 'codex',
        stored: () => family('codex', 'Account A', 'A1'),
        onVm: () => login('B1'),
        lost: 'codex',
      },
      {
        name: 'Codex, another user of the same workspace',
        provider: 'codex',
        stored: () => codexEntry(codex('U1', 'workspace', 'user-1')),
        onVm: () => codex('U2', 'workspace', 'user-2'),
        lost: 'codex',
      },
      {
        name: 'Codex, a new refresh token without an account',
        provider: 'codex',
        stored: () => codexEntry(withoutAccount('X1')),
        onVm: () => withoutAccount('X2'),
        lost: 'codex',
      },
      {
        name: 'Antigravity, another refresh token',
        provider: 'agy',
        stored: () => family('agy', 'Google', 'G1'),
        onVm: () => google('H1'),
        lost: 'agy',
      },
      {
        name: 'OpenCode, another account',
        provider: 'opencode',
        stored: () => opencode('openai', oauth('A1', 'account-A')),
        onVm: () => JSON.stringify({ openai: oauth('B1', 'account-B') }),
        lost: 'opencode:openai',
      },
      {
        name: 'OpenCode, a new refresh token without an account',
        provider: 'opencode',
        stored: () => opencode('xai', oauth('X1')),
        onVm: () => JSON.stringify({ xai: oauth('X2') }),
        lost: 'opencode:xai',
      },
      {
        name: 'OpenCode 2, another account',
        provider: 'opencode',
        stored: () => opencode('openai', oauth('A1', 'account-A')),
        onVm: () => opencode2('openai', oauth('B1', 'account-B')),
        lost: 'opencode:openai',
      },
    ];

    it.each(others)('is not stored by the health poll: $name', async (other) => {
      const id = await hold(await other.stored());
      const before = await payload(id);
      vmWrites(other.provider, other.onVm());
      await poll();
      expect(await payload(id)).toEqual(before);
      expect(await lastSave(id)).toBeNull();
    });

    it.each(
      others.flatMap((other) => starts.map(([action, start]) => ({ ...other, action, start }))),
    )(
      'stops an unforced $action until the user accepts the loss: $name',
      async ({ start, ...other }) => {
        const id = await hold(await other.stored());
        const before = await payload(id);
        vmWrites(other.provider, other.onVm());

        const failed = await settle(await start());
        expectStopped(failed, other.lost);
        expectStopped(await settle(await operations.retry(failed.id)), other.lost);
        expectStopped(await settle(await confirm(failed.id, 'opencode:other')), other.lost);
        expect(await payload(id)).toEqual(before);

        expect(await settle(await confirm(failed.id, other.lost))).toMatchObject({
          state: 'done',
          details: { force: false, familyPull: { unsavedLogins: named(other.lost) } },
        });
        expect(await payload(id)).toEqual(before);
      },
    );

    it.each(others)('goes on with Force and names it: $name', async (other) => {
      const id = await hold(await other.stored());
      const before = await payload(id);
      vmWrites(other.provider, other.onVm());
      for (const start of [() => reset({}, true), () => destroy(true)]) {
        vmWrites(other.provider, other.onVm());
        expect(await settle(await start())).toMatchObject({
          state: 'done',
          details: { familyPull: { unsavedLogins: named(other.lost) } },
        });
        expect(await payload(id)).toEqual(before);
      }
    });

    it.each(others)('is not called saved by Release: $name', async (other) => {
      const id = await hold(await other.stored());
      const before = await payload(id);
      vmWrites(other.provider, other.onVm());
      const { entry, pullStatus } = await release.release(id);
      expect(entry.checkedOutRemoteId).toBeNull();
      expect(await payload(id)).toEqual(before);
      expect(pullStatus).toBe('not-saved');
    });

    it('is not called saved by Release when another entry stores it', async () => {
      const a = await hold(await family('codex', 'Account A', 'A1'));
      await family('codex', 'Account B', 'B1');
      vmWrites('codex', login('B1'));
      expect((await release.release(a)).pullStatus).toBe('not-saved');
    });

    it('does not change the Release of another OpenCode login', async () => {
      await hold(await opencode('openai', oauth('A1', 'account-A')));
      const xai = await hold(await opencode('xai', oauth('X1', 'account-X')));
      vmWrites(
        'opencode',
        JSON.stringify({ openai: oauth('B1', 'account-B'), xai: oauth('X2', 'account-X') }),
      );
      expect((await release.release(xai)).pullStatus).toBe('pulled');
    });

    describe('after the user confirmed its loss', () => {
      let a: string;

      beforeEach(async () => {
        a = await hold(await family('codex', 'Account A', 'A1'));
        vmWrites('codex', login('B1'));
      });

      /** Z is still on the VM, A is still stored, and only a confirmation of Z goes on. */
      const expectChanged = async (stopped: RemoteOperation, step: string) => {
        expectStopped(stopped, 'codex', step);
        expect(failure(stopped)?.message).toContain(CHANGED);
        expect(vm.files.get('codex')?.text).toBe(login('Z1'));
        expect(await stored(a)).toBe(login('A1'));
        expect(fence).toBeNull();
        expectStopped(await settle(await operations.retry(stopped.id)), 'codex', step);

        expect(await settle(await confirm(stopped.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(await stored(a)).toBe(login('A1'));
      };
      /** Confirms, and the delete then fails before DevChain records an attempt. */
      const confirmBeforeFailedDelete = async (
        operation: RemoteOperation,
        run: () => void = () => undefined,
        ...names: string[]
      ) => {
        deleteFault = { when: 'before', run };
        const failed = await settle(await confirm(operation.id, 'codex', ...names));
        expect(failure(failed)?.step).toBe('destroy');
        expect(failure(failed)?.code).not.toBe(NOT_STORED);
        return failed;
      };

      it.each(starts)('stops %s for a login made before the Retry', async (_name, start) => {
        const asked = await settle(await start());
        vmWrites('codex', login('Z1'));
        const stopped = await settle(await confirmLogins(asked.id, question(asked)));
        await expectChanged(stopped, 'pull_families');
      });

      it.each(starts)(
        'stops %s for a login made after the check of the other users',
        async (_name, start) => {
          const asked = await settle(await start());
          onFenced = () => vmWrites('codex', login('Z1'));
          await expectChanged(await settle(await confirm(asked.id, 'codex')), 'destroy');
        },
      );

      it.each(starts)('stops %s for a login made during a restart', async (_name, start) => {
        const failed = await confirmBeforeFailedDelete(await settle(await start()));
        vmWrites('codex', login('Z1'));
        await expectChanged(await resumeAfterRestart(failed), 'destroy');
      });

      it.each(starts)('stops %s when one of two logins changed', async (_name, start) => {
        vmWrites('opencode', JSON.stringify({ xai: oauth('X1') }));
        const failed = await confirmBeforeFailedDelete(
          await settle(await start()),
          undefined,
          'opencode:xai',
        );
        vmWrites('codex', login('Z1'));
        const stopped = await settle(await operations.retry(failed.id));
        expect(failure(stopped)).toMatchObject({ step: 'destroy', code: NOT_STORED });
        expect(failure(stopped)?.message).toContain(CHANGED);
        expect(failure(stopped)?.message).not.toContain('xai');
        expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(await stored(a)).toBe(login('A1'));
      });

      it.each(starts)('can cancel %s after the last check stopped it', async (_name, start) => {
        const asked = await settle(await start());
        onFenced = () => vmWrites('codex', login('Z1'));
        const stopped = await settle(await confirm(asked.id, 'codex'));
        expect(failure(stopped)?.step).toBe('destroy');
        await runner.cancel(stopped.id);
        expect((await storage.getRemoteOperation(stopped.id)).state).toBe('cancelled');
        expect(vm).toMatchObject({ exists: true, claimed: true });
      });

      it('does not offer a Cancel of Reset after a Disconnect', async () => {
        const project = await storage.createProject({
          name: 'connected',
          description: null,
          rootPath: join(directory, 'connected'),
          isTemplate: false,
        });
        await storage.createRemoteProjectBinding({ projectId: project.id, remoteId });
        await storage.updateRemoteProjectBinding(project.id, { state: 'remote' });
        const asked = await settle(await reset());
        expect(failure(asked)?.message).toContain('or cancel');

        onFenced = () => vmWrites('codex', login('Z1'));
        const stopped = await settle(await confirm(asked.id, 'codex'));
        expect(failure(stopped)).toMatchObject({ step: 'destroy', code: NOT_STORED });
        expect(failure(stopped)?.message).toMatch(/Confirm to go on\.$/);
        await expect(runner.cancel(stopped.id)).rejects.toMatchObject({
          details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
        });
      });

      it.each(
        [
          ['is unchanged', () => undefined],
          ['was refreshed', () => vmWrites('codex', login('B2'))],
        ].flatMap(([how, run]) =>
          starts.map(([name, start]) => ({ name, start, how, run: run as () => void })),
        ),
      )(
        'asks nothing more for $name when it $how: second Retry and restart',
        async ({ start, run }) => {
          const asked = await settle(await start());
          const failed = await confirmBeforeFailedDelete(asked, run);
          deleteFault = { when: 'before', run };
          const again = await settle(await operations.retry(failed.id));
          expect(failure(again)?.code).not.toBe(NOT_STORED);
          expect(await resumeAfterRestart(again)).toMatchObject({ state: 'done' });
          expect(await stored(a)).toBe(login('A1'));
        },
      );

      it('does not accept names that an older build saved', async () => {
        const asked = await settle(await destroy());
        const saved = { ...asked.details, confirmedUnsavedLogins: ['codex'] };
        await storage.updateRemoteOperation(asked.id, { details: saved });
        const stopped = await settle(await operations.retry(asked.id));
        expectStopped(stopped, 'codex');
        expect(failure(stopped)?.message).not.toContain(CHANGED);
        expect(await settle(await confirm(asked.id, 'codex'))).toMatchObject({ state: 'done' });
      });
    });

    describe('saved as a new login', () => {
      const saveLogins = (id: string, logins: UnsavedLogin[]) =>
        operations.retry(id, undefined, undefined, {
          saveAsNewLogins: logins.map(({ name, id: loginId }) => ({ name, id: loginId })),
        } as never);
      /** Chooses Save as a new login for everything that the operation asks about now. */
      const save = async (id: string) =>
        saveLogins(id, question(await storage.getRemoteOperation(id)));
      const copiesOf = ({ details }: RemoteOperation) =>
        (details.savedLogins ?? []) as Array<{ name: string; id: string; entryId: string }>;
      const entryIds = async () =>
        (await storage.listProviderAuthEntries()).map(({ id }) => id).sort();
      const vmText = () => vm.files.get('codex')?.text;
      /** The VM that the list of logins names as the possible user of this entry. */
      const savedFrom = async (entryId: string) =>
        (await vault.list()).find(({ id }) => id === entryId)?.savedFrom;
      const otherVm = () =>
        storage.createRemote({ name: 'vm-b', kind: 'address', baseUrl: 'https://vm-b:3000' });
      /** The new entry, after the checks that every saved login must pass. */
      const expectOneCopy = async (operation: RemoteOperation, before: string[]) => {
        const added = (await entryIds()).filter((id) => !before.includes(id));
        expect(added).toHaveLength(1);
        expect(copiesOf(operation).map(({ entryId }) => entryId)).toEqual(added);
        return storage.getProviderAuthEntry(added[0]);
      };

      it.each(
        others.flatMap((other) => starts.map(([action, start]) => ({ ...other, action, start }))),
      )('$action makes one free entry and finishes: $name', async ({ start, ...other }) => {
        const old = await hold(await other.stored());
        const before = await entryIds();
        const { payloadCiphertext, label } = await storage.getProviderAuthEntry(old);
        vmWrites(other.provider, other.onVm());

        const failed = await settle(await start());
        expect(question(failed)).toEqual([{ ...named(other.lost)[0], savable: true }]);
        const retried = await settle(await operations.retry(failed.id));
        expectStopped(retried, other.lost);
        expect(await entryIds()).toEqual(before);

        const done = await settle(await save(failed.id));
        expect(done).toMatchObject({ state: 'done', details: { force: false } });
        expect(question(done)).toEqual([]);
        const copy = await expectOneCopy(done, before);
        expect(copy).toMatchObject({
          provider: other.provider,
          kind: 'family',
          checkedOutRemoteId: null,
          label: expect.stringMatching(
            new RegExp(
              `^${other.lost.replace(':', ' ')} · saved from vm-a · \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d$`,
            ),
          ),
        });
        const saved = await payload(copy.id);
        if (saved.payloadKind === 'files') expect(saved.content).toBe(other.onVm());
        else
          expect(saved).toMatchObject({
            payloadKind: 'opencode-entry',
            entry: (JSON.parse(other.onVm()) as Record<string, unknown>)[other.lost.split(':')[1]],
          });
        expect(await storage.getProviderAuthEntry(old)).toMatchObject({ payloadCiphertext, label });
        expect(await savedFrom(copy.id)).toBeNull();
      });

      it('makes no entry without the choice: health poll, Force', async () => {
        await hold(await family('codex', 'Account A', 'A1'));
        const before = await entryIds();
        vmWrites('codex', login('B1'));
        await poll();
        expect(await settle(await destroy(true))).toMatchObject({ state: 'done' });
        expect(await entryIds()).toEqual(before);
      });

      it.each(['{"tokens"', '["secret-list"]'])(
        'is not offered for a file that is no login object: %s',
        async (text) => {
          await hold(await family('codex', 'Account A', 'A1'));
          const before = await entryIds();
          vmWrites('codex', text);
          const failed = await settle(await destroy());
          expect(question(failed)).toEqual(named('codex'));
          expectStopped(await settle(await save(failed.id)), 'codex');
          expect(await entryIds()).toEqual(before);
        },
      );

      it('cuts the VM name and not the time in the label', async () => {
        await storage.updateRemoteName(remoteId, 'v'.repeat(120));
        await hold(await family('codex', 'Account A', 'A1'));
        const before = await entryIds();
        vmWrites('codex', login('B1'));
        const failed = await settle(await destroy());
        const { label } = await expectOneCopy(await settle(await save(failed.id)), before);
        expect(label).toHaveLength(128);
        expect(label).toMatch(/v · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
      });

      describe('before the delete', () => {
        let a: string;
        let before: string[];

        beforeEach(async () => {
          a = await hold(await family('codex', 'Account A', 'A1'));
          before = await entryIds();
          vmWrites('codex', login('B1'));
        });

        /** Saves the login; the delete then fails before DevChain records an attempt. */
        const saveBeforeFailedDelete = async (start: () => Promise<RemoteOperation>) => {
          const asked = await settle(await start());
          deleteFault = { when: 'before', run: () => undefined };
          const failed = await settle(await save(asked.id));
          expect(failure(failed)).toMatchObject({ step: 'destroy', code: null });
          const copy = await expectOneCopy(failed, before);
          expect(await savedFrom(copy.id)).toEqual({ remoteId, name: 'vm-a' });
          return { failed, copy };
        };

        it.each(starts)(
          'keeps one entry of %s after a failed delete and updates it for the same user',
          async (_name, start) => {
            const { failed, copy } = await saveBeforeFailedDelete(start);
            deleteFault = { when: 'before', run: () => vmWrites('codex', login('B2')) };
            expect(failure(await settle(await operations.retry(failed.id)))?.code).toBeNull();
            expect(await stored(copy.id)).toBe(login('B1'));

            const done = await resumeAfterRestart(await storage.getRemoteOperation(failed.id));
            expect(done).toMatchObject({ state: 'done' });
            expect((await expectOneCopy(done, before)).id).toBe(copy.id);
            expect(await stored(copy.id)).toBe(login('B2'));
            expect(await stored(a)).toBe(login('A1'));
          },
        );

        it('does not write an entry that the user assigned, and asks for a newer token', async () => {
          const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
          await vault.checkout(copy.id, (await otherVm()).id);
          vmWrites('codex', login('B2'));
          const stopped = await settle(await operations.retry(failed.id));
          expect(failure(stopped)).toMatchObject({ step: 'destroy', code: NOT_STORED });
          // It is copied already, so a second Save would change nothing.
          expect(question(stopped)).toEqual(named('codex'));
          expect(await stored(copy.id)).toBe(login('B1'));

          vmWrites('codex', login('B1'));
          expect(await settle(await operations.retry(failed.id))).toMatchObject({ state: 'done' });
          await expectOneCopy(await settle(failed), before);
        });

        it('asks for another login on the VM and saves it only after a new choice', async () => {
          const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
          vmWrites('codex', login('Z1'));
          const stopped = await settle(await operations.retry(failed.id));
          expect(failure(stopped)).toMatchObject({ step: 'destroy', code: NOT_STORED });
          expect((await expectOneCopy(stopped, before)).id).toBe(copy.id);
          expect(await stored(copy.id)).toBe(login('B1'));

          // The label shows seconds.
          jest.useFakeTimers({
            now: Date.now() + 1_000,
            doNotFake: [
              'setTimeout',
              'clearTimeout',
              'setInterval',
              'clearInterval',
              'setImmediate',
              'clearImmediate',
              'nextTick',
              'queueMicrotask',
              'performance',
              'hrtime',
            ],
          });
          try {
            const done = await settle(await save(failed.id));
            expect(done.state).toBe('done');
            const copies = await Promise.all(
              copiesOf(done).map(({ entryId }) => storage.getProviderAuthEntry(entryId)),
            );
            expect(await Promise.all(copies.map(({ id }) => stored(id)))).toEqual([
              login('B1'),
              login('Z1'),
            ]);
            expect(new Set(copies.map(({ label }) => label)).size).toBe(2);
          } finally {
            jest.useRealTimers();
          }
        });

        it.each(['readProviderAuthPayload', 'createProviderAuthEntry'] as const)(
          'fails while the Vault is locked and saves once later: %s',
          async (method) => {
            const asked = await settle(await reset());
            const locked = jest
              .spyOn(storage, method)
              .mockRejectedValue(new VaultUnavailableError('locked'));
            const failed = await settle(await save(asked.id));
            expect(failure(failed)).toMatchObject({
              step: 'pull_families',
              code: VAULT_LOCKED,
            });
            expect(vm).toMatchObject({ exists: true, claimed: true });
            expect(vmText()).toBe(login('B1'));
            locked.mockRestore();
            expect(await entryIds()).toEqual(before);

            const done = await settle(await operations.retry(failed.id));
            expect(done.state).toBe('done');
            await expectOneCopy(done, before);
          },
        );

        it('makes no entry when the VM does not answer any more, and still asks', async () => {
          vmWrites('codex', login('A1'));
          deleteFault = { when: 'after', run: () => vmWrites('codex', login('B1')) };
          const attempted = await settle(await destroy());
          const asked = await settle(await operations.retry(attempted.id));
          expect(failure(asked)).toMatchObject({ step: 'destroy', code: NOT_STORED });

          answer = 'drops';
          power = 'stopped';
          expect(failure(await settle(await save(asked.id)))).toEqual(failure(asked));
          expect(await entryIds()).toEqual(before);

          answer = 'answers';
          const done = await settle(await operations.retry(asked.id));
          expect(done.state).toBe('done');
          await expectOneCopy(done, before);
        });

        it('records the entry when the login of another provider cannot be stored', async () => {
          await hold(await opencode('openai', oauth('O1', 'account-O')));
          before = await entryIds();
          const asked = await settle(await destroy());
          vmWrites('opencode', '{"openai"');
          const failed = await settle(await save(asked.id));
          expect(failure(failed)).toMatchObject({ step: 'pull_families', code: 'REMOTE_OFFLINE' });
          const copy = await expectOneCopy(failed, before);

          vmWrites('codex', login('B2'));
          vmWrites('opencode', JSON.stringify({ openai: oauth('O1', 'account-O') }));
          const done = await settle(await operations.retry(failed.id));
          expect(done.state).toBe('done');
          expect((await expectOneCopy(done, before)).id).toBe(copy.id);
          expect(await stored(copy.id)).toBe(login('B2'));
        });

        it('gives the new VM the old login, or the saved one when the old one fails', async () => {
          rejectedLogin = login('A1');
          const asked = await settle(await reset({ codex: `reuse:${a}` }));
          const failed = await settle(await save(asked.id));
          expect(failure(failed)).toMatchObject({ code: 'PROVIDER_AUTH_VERIFY_FAILED' });
          expect(vmText()).toBe(login('A1'));
          const copy = await expectOneCopy(failed, before);
          expect(copy.checkedOutRemoteId).toBeNull();

          const done = await settle(
            await operations.retry(failed.id, { codex: `reuse:${copy.id}` } as never),
          );
          expect(done.state).toBe('done');
          expect(vmText()).toBe(login('B1'));
          expect(await held()).toEqual([copy.id]);
        });

        describe('and the operation is then cancelled', () => {
          const cancel = async ({ id }: RemoteOperation) => {
            await runner.cancel(id);
            const cancelled = await storage.getRemoteOperation(id);
            expect(cancelled.state).toBe('cancelled');
            expect(vm).toMatchObject({ exists: true, claimed: true });
            expect(await stored(a)).toBe(login('A1'));
            expect(await held()).toEqual([a]);
            return cancelled;
          };

          it.each(starts)('deletes the free entry of %s', async (_name, start) => {
            const { failed } = await saveBeforeFailedDelete(start);
            const { details } = await cancel(failed);
            expect(vmText()).toBe(login('B1'));
            expect(details).toMatchObject({ savedLogins: [], removedLogins: ['codex'] });
            expect(await entryIds()).toEqual(before);
          });

          it('deletes an entry that this operation updated', async () => {
            const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
            vmWrites('codex', login('B2'));
            // A login that nobody saved stops the operation after the update.
            vmWrites('agy', google('H1'));
            const stopped = await settle(await operations.retry(failed.id));
            expect(question(stopped)).toMatchObject(named('agy'));
            expect(await stored(copy.id)).toBe(login('B2'));
            await cancel(stopped);
            expect(await entryIds()).toEqual(before);
          });

          const xai = (entry: Record<string, unknown>) => JSON.stringify({ xai: entry });
          const atCancel: Array<{
            vmHas: string;
            /** The saved login: its provider and its content on the VM. */
            saved: [string, string];
            run: () => unknown;
            stays: boolean;
          }> = [
            {
              vmHas: 'a renewed login of the same user',
              saved: ['codex', login('B1')],
              run: () => vmWrites('codex', login('B2')),
              stays: false,
            },
            {
              vmHas: 'the same login that names no user',
              saved: ['opencode', xai(oauth('X1'))],
              run: () => undefined,
              stays: false,
            },
            {
              vmHas: 'a login that names no user, with another refresh token',
              saved: ['agy', google('H1')],
              run: () => vmWrites('agy', google('J1')),
              stays: true,
            },
            {
              vmHas: 'an OpenCode login that names no user, with another access token',
              saved: ['opencode', xai(oauth('X1'))],
              run: () => vmWrites('opencode', xai({ ...oauth('X1'), access: 'secret-new' })),
              stays: true,
            },
            {
              vmHas: 'a login of another account',
              saved: ['codex', login('B1')],
              run: () => vmWrites('codex', login('Z1')),
              stays: true,
            },
            {
              vmHas: 'an empty login file',
              saved: ['codex', login('B1')],
              run: () => vmWrites('codex', ''),
              stays: true,
            },
            {
              vmHas: 'no login file',
              saved: ['codex', login('B1')],
              run: () => vm.files.delete('codex'),
              stays: true,
            },
            {
              vmHas: 'an unreadable login file',
              saved: ['codex', login('B1')],
              run: () => vmWrites('codex', '{"tokens"'),
              stays: true,
            },
            {
              vmHas: 'an unreadable OpenCode file',
              saved: ['opencode', xai(oauth('X1'))],
              run: () => vmWrites('opencode', '{"xai"'),
              stays: true,
            },
            {
              vmHas: 'no answer',
              saved: ['codex', login('B1')],
              run: () => (answer = 'drops'),
              stays: true,
            },
            {
              vmHas: 'the login, but the Vault is locked',
              saved: ['codex', login('B1')],
              run: () =>
                jest
                  .spyOn(storage, 'readProviderAuthPayload')
                  .mockRejectedValueOnce(new VaultUnavailableError('locked')),
              stays: true,
            },
          ];
          it.each(atCancel)(
            'keeps the entry: $stays, when the VM has $vmHas',
            async ({ saved: [provider, content], run, stays }) => {
              vmWrites('codex', login('A1'));
              vmWrites(provider, content);
              const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
              run();
              const files = structuredClone(vm.files);
              const { details } = await cancel(failed);
              expect(vm.files).toEqual(files);
              const [{ name }] = copiesOf(failed);
              if (stays) {
                expect(details).toMatchObject({
                  savedLogins: [{ entryId: copy.id, reason: 'unproven' }],
                  removedLogins: [],
                });
                expect(await storage.getProviderAuthEntry(copy.id)).toEqual(copy);
                expect(await savedFrom(copy.id)).toEqual({ remoteId, name: 'vm-a' });
              } else {
                expect(details).toMatchObject({ savedLogins: [], removedLogins: [name] });
                expect(await entryIds()).toEqual(before);
              }
            },
          );

          const uses: Array<[string, (id: string) => Promise<unknown>]> = [
            ['renamed', (id) => vault.rename(id, 'Mine')],
            ['assigned', async (id) => vault.checkout(id, (await otherVm()).id)],
            [
              'assigned and released',
              async (id) => {
                await vault.checkout(id, (await otherVm()).id);
                await vault.release(id);
              },
            ],
            [
              'chosen in another open operation',
              async (id) =>
                storage.createRemoteOperation({
                  kind: 'claim',
                  remoteId: (await otherVm()).id,
                  projectId: null,
                  steps: [],
                  details: { providerAuth: { codex: { choice: 'reuse', entryIds: [id] } } },
                }),
            ],
          ];
          it.each(uses)('keeps an entry that was %s', async (_how, use) => {
            const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
            // The time of the entry has milliseconds; the user is never this fast.
            await new Promise((resolve) => setTimeout(resolve, 2));
            await use(copy.id);
            const { details } = await cancel(failed);
            // Without a reason: the proof was there, and the user has the entry.
            expect(details).toMatchObject({ removedLogins: [] });
            expect(details.savedLogins).toEqual(copiesOf(failed));
            expect(await savedFrom(copy.id)).toEqual({ remoteId, name: 'vm-a' });
            expect(await stored(copy.id)).toBe(login('B1'));
          });

          it('finishes and names the entry when it cannot be deleted', async () => {
            const { failed, copy } = await saveBeforeFailedDelete(() => reset());
            jest
              .spyOn(storage, 'deleteUnchangedProviderAuthEntry')
              .mockRejectedValue(new Error('disk full'));
            const { details } = await cancel(failed);
            expect(details).toMatchObject({
              savedLogins: [{ entryId: copy.id, reason: 'delete-failed' }],
              removedLogins: [],
            });
            expect(await stored(copy.id)).toBe(login('B1'));
            expect(await savedFrom(copy.id)).toEqual({ remoteId, name: 'vm-a' });
          });

          it('names no source any more after the VM row is removed', async () => {
            const { failed, copy } = await saveBeforeFailedDelete(() => destroy());
            answer = 'drops';
            await cancel(failed);
            await storage.deleteRemote(remoteId);
            expect(await savedFrom(copy.id)).toBeNull();
          });
        });
      });

      describe('while Change logins replaces logins', () => {
        let a: string;
        let c: string;
        let before: string[];
        const change = async (choice: string) =>
          settle(
            await operations.updateLogins(remoteId, {
              providerAuth: { codex: choice },
              force: false,
            } as never),
          );

        beforeEach(async () => {
          a = await family('codex', 'Account A', 'A1');
          c = await family('codex', 'Account C', 'C1');
          before = await entryIds();
          await setUp({ codex: `reuse:${a}` });
        });

        const stops: Array<[string, string, () => Promise<RemoteOperation>, () => unknown]> = [
          [
            'at the start',
            'pull_families',
            async () => {
              vmWrites('codex', login('B1'));
              return change(`reuse:${c}`);
            },
            () => login('C1'),
          ],
          [
            'before the apply',
            'claim',
            async () => {
              jest.spyOn(vault, 'buildClaimBundle').mockRejectedValueOnce(new Error('disk full'));
              const failed = await change(`reuse:${c}`);
              vmWrites('codex', login('B1'));
              return settle(await operations.retry(failed.id));
            },
            () => login('C1'),
          ],
          [
            'before the removal',
            'remove_dropped',
            async () => {
              removeFails = true;
              const failed = await change('skip');
              removeFails = false;
              vmWrites('codex', login('B1'));
              return settle(await operations.retry(failed.id));
            },
            () => undefined,
          ],
        ];
        it.each(stops)('makes one free entry %s', async (_when, step, stop, onVm) => {
          const { payloadCiphertext } = await storage.getProviderAuthEntry(a);
          const asked = await stop();
          expect(failure(asked)).toMatchObject({ step, code: NOT_STORED });
          expect(question(asked)).toEqual([{ ...named('codex')[0], savable: true }]);
          expect(await entryIds()).toEqual(before);

          const done = await settle(await save(asked.id));
          expect(done.state).toBe('done');
          expect(done.details).not.toHaveProperty('lostLogins');
          const copy = await expectOneCopy(done, before);
          expect(copy.checkedOutRemoteId).toBeNull();
          expect(await savedFrom(copy.id)).toBeNull();
          expect(await stored(copy.id)).toBe(login('B1'));
          expect(vmText()).toBe(onVm());
          expect(await storage.getProviderAuthEntry(a)).toMatchObject({ payloadCiphertext });
        });

        it('deletes the free entry on Cancel and gives the old login back', async () => {
          vmWrites('codex', login('B1'));
          const asked = await change(`reuse:${c}`);
          jest.spyOn(vault, 'buildClaimBundle').mockRejectedValueOnce(new Error('disk full'));
          const failed = await settle(await save(asked.id));
          expect(failure(failed)?.step).toBe('build_bundle');
          await expectOneCopy(failed, before);

          await runner.cancel(failed.id);
          expect(await storage.getRemoteOperation(failed.id)).toMatchObject({
            state: 'cancelled',
            details: { removedLogins: ['codex'], writebackPaused: false },
          });
          expect(await entryIds()).toEqual(before);
          expect(await held()).toEqual([a]);
          expect(vmText()).toBe(login('B1'));
        });
      });
    });

    it('does not stop the save of another provider', async () => {
      const a = await hold(await family('codex', 'Account A', 'A1'));
      const agy = await hold(await family('agy', 'Google', 'G1'));
      vmWrites('codex', login('B1'));
      vmWrites('agy', google('G2'));
      await poll();
      expect(await stored(a)).toBe(login('A1'));
      expect(await stored(agy)).toBe(google('G2'));

      vmWrites('agy', google('G3'));
      expect((await release.release(agy)).pullStatus).toBe('pulled');
      expect(await stored(agy)).toBe(google('G3'));
    });

    it('is only one of two OpenCode logins: the other one is saved', async () => {
      const openai = await hold(await opencode('openai', oauth('A1', 'account-A')));
      const xai = await hold(await opencode('xai', oauth('X1', 'account-X')));
      vmWrites(
        'opencode',
        JSON.stringify({ openai: oauth('B1', 'account-B'), xai: oauth('X2', 'account-X') }),
      );
      const failed = await settle(await destroy());
      expectStopped(failed, 'opencode:openai');
      expect(await payload(openai)).toMatchObject({ entry: oauth('A1', 'account-A') });
      expect(await payload(xai)).toMatchObject({ entry: oauth('X2', 'account-X') });
    });

    it('goes only into its own entry when the row holds two logins of one OpenCode provider', async () => {
      const a = await hold(await opencode('openai', oauth('A1', 'account-A')));
      const b = await hold(await opencode('openai', oauth('B1', 'account-B')));
      vmWrites('opencode', JSON.stringify({ openai: oauth('B2', 'account-B') }));
      await poll();
      expect(await payload(a)).toMatchObject({ entry: oauth('A1', 'account-A') });
      expect(await payload(b)).toMatchObject({ entry: oauth('B2', 'account-B') });
    });

    it('gives the new VM of a confirmed Reset the stored login', async () => {
      const a = await hold(await family('codex', 'Account A', 'A1'));
      vmWrites('codex', login('B1'));
      const failed = await settle(await reset({ codex: `reuse:${a}` }));
      expectStopped(failed, 'codex');
      expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
      expect(vm.files.get('codex')?.text).toBe(login('A1'));
    });

    it.each(starts)(
      'needs no confirmation of %s after the user signs in with the stored account again',
      async (_name, start) => {
        const a = await hold(await family('codex', 'Account A', 'A1'));
        vmWrites('codex', login('B1'));
        const failed = await settle(await start());
        expectStopped(failed, 'codex');
        vmWrites('codex', login('A2'));
        const done = await settle(await operations.retry(failed.id));
        expect(done.state).toBe('done');
        expect(done.details.familyPull).not.toHaveProperty('unsavedLogins');
        expect(await stored(a)).toBe(login('A2'));
      },
    );

    it.each(starts)(
      'stops the Retry of %s when the sign-in came after a delete that failed',
      async (_name, start) => {
        const a = await hold(await family('codex', 'Account A', 'A1'));
        vmWrites('codex', login('A2'));
        deleteFault = { when: 'before', run: () => vmWrites('codex', login('B1')) };
        const failed = await settle(await start());
        expect(failure(failed)?.step).toBe('destroy');
        expect(await stored(a)).toBe(login('A2'));

        expectStopped(await settle(await operations.retry(failed.id)), 'codex', 'destroy');
        expect(await stored(a)).toBe(login('A2'));

        expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(await stored(a)).toBe(login('A2'));
      },
    );

    describe('because the file holds no complete login', () => {
      const apiKey = JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null });
      const signedOut = JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: '', refresh_token: '', account_id: 'account-A' },
      });
      const cases: Array<[string, string, () => Promise<string>, string]> = [
        ['a Codex API key', 'codex', () => family('codex', 'A', 'A1'), apiKey],
        ['an empty Codex file', 'codex', () => family('codex', 'A', 'A1'), ''],
        ['a Codex file after a sign-out', 'codex', () => family('codex', 'A', 'A1'), signedOut],
        ['an empty Antigravity file', 'agy', () => family('agy', 'G', 'G1'), ''],
        [
          'an OpenCode API key',
          'opencode',
          () => opencode('openai', oauth('A1', 'account-A')),
          JSON.stringify({ openai: { type: 'api', key: 'k' } }),
        ],
      ];

      it.each(cases)('keeps the stored login: %s', async (_name, provider, create, text) => {
        const id = await hold(await create());
        const before = await payload(id);
        vmWrites(provider, text);
        await poll();
        expect(await payload(id)).toEqual(before);
        await writeback.pullFamiliesNow(remoteId);
        expect(await payload(id)).toEqual(before);
        expect(await lastSave(id)).toBeNull();
      });

      it.each(cases)(
        'is not called saved by Release: %s',
        async (_name, provider, create, text) => {
          const id = await hold(await create());
          vmWrites(provider, text);
          expect((await release.release(id)).pullStatus).toBe('no-login');
        },
      );

      it.each(
        cases.flatMap(([name, provider, create, text]) =>
          starts.map(([action, start]) => ({ name, provider, create, text, action, start })),
        ),
      )('does not stop $action: $name', async ({ provider, create, text, start }) => {
        const id = await hold(await create());
        vmWrites(provider, text);
        const done = await settle(await start());
        expect(done).toMatchObject({
          state: 'done',
          details: {
            force: false,
            familyPull: { keptLogins: [{ entryId: id, reason: 'no-login' }] },
          },
        });
        expect(done.details.familyPull).not.toHaveProperty('unsavedLogins');
      });

      it('names each OpenCode login when the VM has no OpenCode file', async () => {
        await hold(await opencode('openai', oauth('A1', 'account-A')));
        await hold(await opencode('xai', oauth('X1', 'account-X')));
        const done = await settle(await destroy());
        const { keptLogins } = done.details.familyPull as { keptLogins: Array<{ name: string }> };
        expect(keptLogins.map(({ name }) => name).sort()).toEqual([
          'opencode:openai',
          'opencode:xai',
        ]);
      });

      it('reports a missing file as no login', async () => {
        const a = await hold(await family('codex', 'Account A', 'A1'));
        vm.files.clear();
        expect((await release.release(a)).pullStatus).toBe('no-login');
      });

      it('saves a new sign-in with the same named account after a sign-out', async () => {
        const a = await hold(await family('codex', 'Account A', 'A1'));
        for (const state of ['A2', 'A3']) {
          vmWrites('codex', login(state));
          await poll();
        }
        vmWrites('codex', signedOut);
        await poll();
        expect(await stored(a)).toBe(login('A3'));
        vmWrites('codex', login('A7'));
        await poll();
        expect(await stored(a)).toBe(login('A7'));
      });

      it('asks after a new Antigravity sign-in, which names no account', async () => {
        const agy = await hold(await family('agy', 'Google', 'G1'));
        vmWrites('agy', '');
        await poll();
        vmWrites('agy', google('H1'));
        expectStopped(await settle(await destroy()), 'agy');
        expect(await stored(agy)).toBe(google('G1'));
      });

      it('does not call a half-written OpenCode file saved', async () => {
        const id = await hold(await opencode('openai', oauth('A1', 'account-A')));
        vmWrites('opencode', '{"openai":{"type":"oa');
        expect((await release.release(id)).pullStatus).toBe('not-saved');
      });

      it.each(starts)('stops an unforced %s for a half-written file', async (_name, start) => {
        const a = await hold(await family('codex', 'Account A', 'A1'));
        vmWrites('codex', login('A2').slice(0, 40));
        expect(await settle(await start())).toMatchObject({ state: 'failed' });
        expect(vm).toMatchObject({ exists: true, claimed: true });
        expect(await stored(a)).toBe(login('A1'));
      });
    });

    describe('because its entry changed during the save', () => {
      let a: string;
      let other: string;

      beforeEach(async () => {
        a = await hold(await family('codex', 'Account A', 'A1'));
        vmWrites('codex', login('A2'));
        ({ id: other } = await storage.createRemote({
          name: 'vm-b',
          kind: 'address',
          baseUrl: 'https://vm-b:3000',
        }));
      });

      /** Runs `change` once: right after the first call of `method` that follows the VM's answer. */
      const during = (
        method: 'listProviderAuthEntries' | 'readProviderAuthPayload',
        change: () => Promise<unknown>,
      ) => {
        const before = saves;
        let pending = true;
        const original = storage[method].bind(storage) as (id?: string) => Promise<unknown>;
        jest.spyOn(storage, method).mockImplementation((async (id?: string) => {
          const result = await original(id);
          if (pending && saves > before) {
            pending = false;
            await change();
          }
          return result;
        }) as never);
        return () => expect(pending).toBe(false);
      };
      const released = () => storage.releaseProviderAuthEntry(a);
      const moved = async () => {
        await released();
        await storage.checkoutProviderAuthEntry(a, other);
      };
      const changed = () =>
        storage.refreshProviderAuthLogin(a, {
          remoteId,
          login: 'codex',
          seen: login('A1'),
          content: login('A9'),
        });
      const changes = [
        ['released', 'the list', 'listProviderAuthEntries', released, 'A1', []],
        ['given to another VM', 'the list', 'listProviderAuthEntries', moved, 'A1', []],
        ['released', 'the read', 'readProviderAuthPayload', released, 'A1', []],
        ['given to another VM', 'the read', 'readProviderAuthPayload', moved, 'A1', []],
        ['changed', 'the read', 'readProviderAuthPayload', changed, 'A9', ['a']],
      ] as const;

      it.each(changes)(
        'writes nothing when the entry was %s after %s',
        async (_what, _when, method, change, content, holds) => {
          const expectChanged = during(method, change);
          const pull = await writeback.pullFamiliesNow(remoteId);
          expectChanged();
          expect(await stored(a)).toBe(login(content));
          expect(await held()).toEqual(holds.map(() => a));
          // The newest login is only on the VM, so the answer must not read as a complete save.
          expect(pull.pulled && !pull.unsavedLogins?.length && !pull.notStored?.length).toBe(false);
        },
      );

      it.each(starts)('stops an unforced %s', async (_name, start) => {
        const expectChanged = during('readProviderAuthPayload', moved);
        const failed = await settle(await start());
        expectChanged();
        expect(failed.state).toBe('failed');
        expect(vm).toMatchObject({ exists: true, claimed: true });
        expect(await stored(a)).toBe(login('A1'));
      });
    });

    describe('while Change logins replaces logins', () => {
      let a: string;
      let c: string;
      let agy: string;
      const change = async (providerAuth: Record<string, string>, force = false) =>
        settle(await operations.updateLogins(remoteId, { providerAuth, force } as never));

      beforeEach(async () => {
        a = await family('codex', 'Account A', 'A1');
        c = await family('codex', 'Account C', 'C1');
        agy = await family('agy', 'Google', 'G1');
      });

      const expectStop = async (
        failed: RemoteOperation,
        lost: string,
        provider: string,
        onVm: string,
      ) => {
        const check = (operation: RemoteOperation) => {
          expect(failure(operation)).toMatchObject({ step: 'pull_families', code: NOT_STORED });
          expect(failure(operation)?.message).toContain(lost);
        };
        check(failed);
        check(await settle(await operations.retry(failed.id)));
        expect(vm.files.get(provider)?.text).toBe(onVm);
      };

      it.each([
        ['another login', () => `reuse:${c}`, () => login('C1')],
        ['the login that the row holds', () => `reuse:${a}`, () => login('A1')],
        ['no login', () => 'skip', () => undefined],
      ])('stops a change of its provider to %s', async (_name, choice, onVm) => {
        await setUp({ codex: `reuse:${a}`, agy: `reuse:${agy}` });
        vmWrites('codex', login('B1'));
        const failed = await change({ codex: choice() });
        await expectStop(failed, 'codex', 'codex', login('B1'));
        expect(await held()).toEqual([a, agy].sort());
        expect(await stored(a)).toBe(login('A1'));

        expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(vm.files.get('codex')?.text).toBe(onVm());
        expect(await stored(a)).toBe(login('A1'));
      });

      it('is not covered by Force, and its Retry takes no Force', async () => {
        await setUp({ codex: `reuse:${a}` });
        vmWrites('codex', login('B1'));
        const failed = await change({ codex: `reuse:${c}` }, true);
        await expectStop(failed, 'codex', 'codex', login('B1'));
        await expect(
          operations.retry(failed.id, undefined, undefined, {
            force: true,
            confirmedUnsavedLogins: question(failed),
          }),
        ).rejects.toThrow('accepts only');
        expect(vm.files.get('codex')?.text).toBe(login('B1'));
      });

      it('stops a change of a provider that DevChain had no login for', async () => {
        await setUp({ agy: `reuse:${agy}` });
        vmWrites('codex', login('B1'));
        const failed = await change({ codex: `reuse:${a}` });
        await expectStop(failed, 'codex', 'codex', login('B1'));
      });

      it('stops a change of OpenCode for the login of another provider in the same file', async () => {
        const [first, second] = [
          await opencode('openai', oauth('A1', 'account-A')),
          await opencode('openai', oauth('C1', 'account-C')),
        ];
        await setUp({ opencode: `reuse:${first}` });
        const onVm = JSON.stringify({ openai: oauth('A2', 'account-A'), xai: oauth('own') });
        vmWrites('opencode', onVm);
        const failed = await change({ opencode: `reuse:${second}` });
        await expectStop(failed, 'xai', 'opencode', onVm);
        expect(await payload(first)).toMatchObject({ entry: oauth('A2', 'account-A') });
      });

      it('does not stop a change of another provider', async () => {
        await setUp({ codex: `reuse:${a}`, agy: `reuse:${agy}` });
        const next = await family('agy', 'Google 2', 'H1');
        vmWrites('codex', login('B1'));
        vmWrites('agy', google('G2'));
        expect(await change({ agy: `reuse:${next}` })).toMatchObject({ state: 'done' });
        expect(await stored(a)).toBe(login('A1'));
        expect(await stored(agy)).toBe(google('G2'));
        expect(vm.files.get('codex')?.text).toBe(login('B1'));
        expect(vm.files.get('agy')?.text).toBe(google('H1'));
      });

      it('saves a refresh of the stored account and goes on', async () => {
        await setUp({ codex: `reuse:${a}` });
        vmWrites('codex', login('A2'));
        expect(await change({ codex: `reuse:${c}` })).toMatchObject({ state: 'done' });
        expect(await stored(a)).toBe(login('A2'));
        expect(vm.files.get('codex')?.text).toBe(login('C1'));
      });

      it('stops the Retry when the sign-in came after the save', async () => {
        await setUp({ codex: `reuse:${a}` });
        jest.spyOn(vault, 'buildClaimBundle').mockRejectedValueOnce(new Error('disk full'));
        const failed = await change({ codex: `reuse:${c}` });
        expect(failure(failed)?.step).toBe('build_bundle');
        vmWrites('codex', login('B1'));
        const retried = await settle(await operations.retry(failed.id));
        expect(vm.files.get('codex')?.text).toBe(login('B1'));
        expect(failure(retried)?.code).toBe(NOT_STORED);
        expect(question(retried)).toMatchObject(named('codex'));

        expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(vm.files.get('codex')?.text).toBe(login('C1'));
      });

      /** Fails after the save, so that a Retry goes on while the write-back is paused. */
      const failBeforeApply = async (choice: Record<string, string>) => {
        jest.spyOn(vault, 'buildClaimBundle').mockRejectedValueOnce(new Error('disk full'));
        const failed = await change(choice);
        expect(failure(failed)?.step).toBe('build_bundle');
        return failed;
      };

      it('gives the old login back on Cancel after that stop and saves again', async () => {
        await setUp({ codex: `reuse:${a}` });
        const failed = await failBeforeApply({ codex: `reuse:${c}` });
        vmWrites('codex', login('B1'));
        expect(failure(await settle(await operations.retry(failed.id)))?.step).toBe('claim');
        await runner.cancel(failed.id);
        expect(await held()).toEqual([a]);
        vmWrites('codex', login('A2'));
        await poll();
        expect(await stored(a)).toBe(login('A2'));
      });

      it('goes on when only the access token changed after the save', async () => {
        await setUp({ agy: `reuse:${agy}` });
        const next = await family('agy', 'Google 2', 'H1');
        const failed = await failBeforeApply({ agy: `reuse:${next}` });
        vmWrites('agy', google('G2'));
        expect(await settle(await operations.retry(failed.id))).toMatchObject({ state: 'done' });
        expect(vm.files.get('agy')?.text).toBe(google('H1'));
      });

      it('stops when the VM cannot be read before the apply', async () => {
        await setUp({ codex: `reuse:${a}` });
        const failed = await failBeforeApply({ codex: `reuse:${c}` });
        answer = 'fails';
        const retried = await settle(await operations.retry(failed.id));
        expect(failure(retried)).toMatchObject({
          step: 'claim',
          code: 'PROVIDER_AUTH_PULL_FAILED',
        });
        expect(vm.files.get('codex')?.text).toBe(login('A1'));
      });

      it('does not stop the removal of one login for a refresh of the new one', async () => {
        await setUp({ codex: `reuse:${a}`, agy: `reuse:${agy}` });
        removeFails = true;
        const failed = await change({ codex: `reuse:${c}`, agy: 'skip' });
        expect(failure(failed)?.step).toBe('remove_dropped');
        removeFails = false;
        vmWrites('codex', login('C2'));
        expect(await settle(await operations.retry(failed.id))).toMatchObject({ state: 'done' });
        await poll();
        expect(await stored(c)).toBe(login('C2'));
      });

      it('stops the Retry when the sign-in came before the removal', async () => {
        await setUp({ codex: `reuse:${a}` });
        removeFails = true;
        const failed = await change({ codex: 'skip' });
        expect(failure(failed)?.step).toBe('remove_dropped');
        removeFails = false;

        vmWrites('codex', login('B1'));
        const retried = await settle(await operations.retry(failed.id));
        expect(failure(retried)).toMatchObject({ step: 'remove_dropped', code: NOT_STORED });
        expect(vm.files.get('codex')?.text).toBe(login('B1'));

        expect(await settle(await confirm(failed.id, 'codex'))).toMatchObject({ state: 'done' });
        expect(vm.files.has('codex')).toBe(false);
      });

      describe('and the login changed after the user confirmed its loss', () => {
        const expectZ = async (stopped: RemoteOperation, step: string) => {
          expect(failure(stopped)).toMatchObject({ step, code: NOT_STORED });
          expect(failure(stopped)?.message).toContain(CHANGED);
          expect(vm.files.get('codex')?.text).toBe(login('Z1'));
          expect(await stored(a)).toBe(login('A1'));
          expect(failure(await settle(await operations.retry(stopped.id)))?.step).toBe(step);
        };

        beforeEach(async () => {
          await setUp({ codex: `reuse:${a}` });
        });

        it('stops before the apply: a login made while the Retry ran', async () => {
          vmWrites('codex', login('B1'));
          const asked = await change({ codex: `reuse:${c}` });
          const build = vault.buildClaimBundle.bind(vault);
          jest.spyOn(vault, 'buildClaimBundle').mockImplementationOnce((selection) => {
            vmWrites('codex', login('Z1'));
            return build(selection);
          });
          const stopped = await settle(await confirm(asked.id, 'codex'));
          await expectZ(stopped, 'claim');
          expect(failure(stopped)?.message).toContain('or cancel');

          const done = await settle(await confirm(asked.id, 'codex'));
          expect(done).toMatchObject({ state: 'done', details: { lostLogins: ['codex'] } });
          expect(vm.files.get('codex')?.text).toBe(login('C1'));
          expect(await stored(a)).toBe(login('A1'));
        });

        it('stops before the removal: a login made between the question and the Retry', async () => {
          removeFails = true;
          const failed = await change({ codex: 'skip' });
          removeFails = false;
          vmWrites('codex', login('B1'));
          const asked = await settle(await operations.retry(failed.id));
          vmWrites('codex', login('Z1'));
          const stopped = await settle(await confirmLogins(asked.id, question(asked)));
          await expectZ(stopped, 'remove_dropped');
          // The first apply ended the Cancel.
          expect(failure(stopped)?.message).toMatch(/Confirm to go on\.$/);

          const done = await settle(await confirm(asked.id, 'codex'));
          expect(done).toMatchObject({ state: 'done', details: { lostLogins: ['codex'] } });
          expect(vm.files.has('codex')).toBe(false);
          expect(await stored(a)).toBe(login('A1'));
        });

        it('asks nothing more when it is unchanged or refreshed', async () => {
          removeFails = true;
          vmWrites('codex', login('B1'));
          const asked = await change({ codex: 'skip' });
          const failed = await settle(await confirm(asked.id, 'codex'));
          expect(failure(failed)).toMatchObject({ step: 'remove_dropped', code: null });
          vmWrites('codex', login('B2'));
          removeFails = false;
          expect(await resumeAfterRestart(failed)).toMatchObject({ state: 'done' });
        });
      });

      it('names each lost login once in the result: one replaced, one removed', async () => {
        await setUp({ codex: `reuse:${a}`, agy: `reuse:${agy}` });
        vmWrites('codex', login('B1'));
        vmWrites('agy', google('H1'));
        const failed = await change({ codex: `reuse:${c}`, agy: 'skip' });
        const done = await settle(await confirm(failed.id, 'codex', 'agy'));
        expect(done).toMatchObject({ state: 'done', details: { lostLogins: ['codex', 'agy'] } });
        expect(question(done)).toEqual([]);
      });

      it('names no loss of a dropped login that is stored again before its removal', async () => {
        await setUp({ codex: `reuse:${a}`, agy: `reuse:${agy}` });
        vmWrites('codex', login('B1'));
        vmWrites('agy', google('H1'));
        const failed = await change({ codex: `reuse:${c}`, agy: 'skip' });
        onApply = () => vmWrites('agy', google('G1'));
        const done = await settle(await confirm(failed.id, 'codex', 'agy'));
        expect(done.state).toBe('done');
        expect(done.details.lostLogins).toEqual(['codex']);
      });

      it('names a lost login once when the apply ran twice', async () => {
        await setUp({ codex: `reuse:${a}` });
        vmWrites('codex', login('B1'));
        const asked = await change({ codex: `reuse:${c}` });
        onApply = () => {
          throw new Error('connection lost');
        };
        const failed = await settle(await confirm(asked.id, 'codex'));
        expect(failure(failed)?.step).toBe('claim');
        const done = await settle(await operations.retry(failed.id));
        expect(done.state).toBe('done');
        expect(done.details.lostLogins).toEqual(['codex']);
      });

      it('names no loss when the user signed in with the stored login again', async () => {
        await setUp({ codex: `reuse:${a}` });
        const failed = await failBeforeApply({ codex: `reuse:${c}` });
        vmWrites('codex', login('B1'));
        expect(failure(await settle(await operations.retry(failed.id)))?.code).toBe(NOT_STORED);
        vmWrites('codex', login('A1'));
        const done = await settle(await operations.retry(failed.id));
        expect(done.state).toBe('done');
        expect(question(done)).toEqual([]);
        expect(done.details).not.toHaveProperty('lostLogins');
      });

      it('refuses a Cancel from the last check on', async () => {
        await setUp({ codex: `reuse:${a}` });
        const read = writeback.loginsOnlyOnVm.bind(writeback);
        let cancelled: unknown;
        jest.spyOn(writeback, 'loginsOnlyOnVm').mockImplementationOnce(async (...args) => {
          const [running] = await storage.listRemoteOperations({
            kinds: ['update_logins'],
            states: ['running'],
          });
          expect(running.details).not.toHaveProperty('applyStarted');
          cancelled = await runner.cancel(running.id).catch((error: unknown) => error);
          return read(...args);
        });
        expect(await change({ codex: `reuse:${c}` })).toMatchObject({ state: 'done' });
        expect(cancelled).toMatchObject({ details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' } });
        expect(await held()).toEqual([c]);
        expect(vm.files.get('codex')?.text).toBe(login('C1'));
      });
    });
  });

  describe('a refresh of the stored login', () => {
    const files = (content: string): ProviderAuthPayload => ({ payloadKind: 'files', content });
    const entry = (state: string): ProviderAuthPayload => ({
      payloadKind: 'opencode-entry',
      providerId: 'openai',
      entry: oauth(state, 'account-A'),
    });
    const kinds: Array<
      [string, string, (state: string) => ProviderAuthPayload, (state: string) => string]
    > = [
      ['Codex', 'codex', (state) => files(login(state)), login],
      ['Antigravity', 'agy', (state) => files(google(state)), google],
      [
        'OpenCode',
        'opencode',
        entry,
        (state) => JSON.stringify({ openai: oauth(state, 'account-A') }),
      ],
      ['OpenCode 2', 'opencode', entry, (state) => opencode2('openai', oauth(state, 'account-A'))],
    ];

    it.each(kinds)(
      'is saved each time, also after a restart of Home: %s',
      async (_name, provider, payloadOf, onVm) => {
        const { id } = await storage.createProviderAuthEntry({
          provider,
          kind: 'family',
          label: 'Account A',
          payload: payloadOf('A1'),
        });
        await vault.checkout(id, remoteId);
        let mtime = Date.now();
        const refresh = async (state: string, by = writeback) => {
          vm.files.set(provider, { text: onVm(state), mtime: (mtime += 1_000) });
          await by.pullIfChanged(remoteId, baseUrl, fixtureTls.cert);
          expect(await storage.readProviderAuthPayload(id)).toEqual(payloadOf(state));
        };
        await refresh('A2');
        await refresh('A3');
        await refresh('A4');

        const saved = (await vault.get(id)).updatedAt;
        const restarted = new ProviderAuthWritebackService(storage, vault, {
          headers: async () => ({}),
        } as never);
        await restarted.pullIfChanged(remoteId, baseUrl, fixtureTls.cert);
        expect((await vault.get(id)).updatedAt).toBe(saved);
        await refresh('A5', restarted);

        const done = await settle(await destroy());
        expect(done).toMatchObject({ state: 'done', details: { familyPull: { pulled: true } } });
        expect(done.details.familyPull).not.toHaveProperty('unsavedLogins');
        expect(await storage.readProviderAuthPayload(id)).toEqual(payloadOf('A5'));
      },
    );
  });
});
