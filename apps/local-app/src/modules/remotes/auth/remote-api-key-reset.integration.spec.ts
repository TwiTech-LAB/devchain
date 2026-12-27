import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sharedVmGuardStub } from '../../../common/test/shared-vm.stub';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { fixtureTls } from '../../../common/test/tls-fixture';
import { IntegrationCredentialCipher } from '../../storage/local/integration-credential-cipher';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { HOST_API_KEY_REJECTED, generateHostApiKey, hashHostApiKey } from '../host-api-key';
import { RemoteHealthService } from '../services/remote-health.service';
import { RemoteApiKeyManagementService } from './remote-api-key-management.service';
import { RemoteApiKeyService } from './remote-api-key.service';

const mockLogged: unknown[] = [];

jest.mock('../../../common/logging/logger', () => {
  const record = (...args: unknown[]) => void mockLogged.push(...args);
  const logger = { info: record, warn: record, error: record, debug: record, trace: record };
  return { ...jest.requireActual('../../../common/logging/logger'), createLogger: () => logger };
});
jest.mock('../../../common/app-version', () => ({ getAppVersion: () => '1.2.3' }));

const REFUSED = 'The VM could not reset its API key.';
const STILL_OLD =
  'The VM did not answer in time. It still uses the old key. If it applies the new key later, DevChain switches to it.';
const UNKNOWN =
  'The VM did not answer. It can have the new key. DevChain checks this at the next health checks.';
const NOT_STORED =
  'The VM has the new key, but DevChain could not store it. DevChain tries again at the next health checks.';

// The real services, storage and pinned HTTPS prove which key each side holds after a lost answer.
describe('Reset API key when the answer of the VM is lost', () => {
  let sqlite: Database.Database;
  let secrets: string;
  let storage: LocalStorageService;
  let keys: RemoteApiKeyService;
  let health: RemoteHealthService;
  let management: RemoteApiKeyManagementService;
  let server: Server;
  let remoteId: string;
  let oldKey: string;
  /** States that home published, in order. */
  let published: Array<{ online: boolean; apiKeyRejected: boolean }>;
  let lost: jest.Mock;
  let errors: unknown[];

  let vm: {
    /** The hash of the key that the VM accepts. */
    hash: string;
    /** The hash of each reset request, in order. */
    resets: string[];
    /** `applies`: writes the hash first, as the real host does, and then loses the answer. */
    reset: 'answers' | 'applies' | 'ignores' | number;
    /** Runs when a stats request arrives; false loses the answer. */
    onStats: (hash: string) => boolean;
    /** The hashes of the keys that stats requests carried. */
    statsHashes: string[];
  };

  const bearerHash = (request: IncomingMessage) =>
    hashHostApiKey((request.headers.authorization ?? '').replace('Bearer ', ''));
  const answer = (response: ServerResponse, status: number, body?: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url === '/api/runtime') return answer(response, 200, { version: '1.2.3' });
    const sent = bearerHash(request);
    if (request.url === '/api/host/stats') {
      vm.statsHashes.push(sent);
      if (!vm.onStats(sent)) return void request.socket.destroy();
      return sent === vm.hash
        ? answer(response, 200, { cpuPercent: 5 })
        : answer(response, 401, { code: HOST_API_KEY_REJECTED });
    }
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { sha256 } = JSON.parse(body) as { sha256: string };
    vm.resets.push(sha256);
    if (vm.reset === 'ignores') return void request.socket.destroy();
    if (sent !== vm.hash) return answer(response, 401, { code: HOST_API_KEY_REJECTED });
    if (typeof vm.reset === 'number') return answer(response, vm.reset, {});
    vm.hash = sha256;
    if (vm.reset === 'applies') return void request.socket.destroy();
    response.writeHead(204).end();
  };

  /** New services on the same database, as after a restart of DevChain. */
  const startHome = () => {
    const none = { pushIfChanged: async () => undefined, useHealth: () => undefined };
    keys = new RemoteApiKeyService(storage);
    health = new RemoteHealthService(
      storage,
      {
        broadcastEvent: (_topic: string, _type: string, state: (typeof published)[number]) =>
          published.push(state),
      } as never,
      { pullIfChanged: async () => undefined } as never,
      {} as never,
      { ...none, createPollCycle: () => () => null, prune: () => undefined } as never,
      none as never,
      none as never,
      none as never,
      { registerRemoteCheck: () => () => undefined } as never,
      keys,
      sharedVmGuardStub(),
      { poll: async () => undefined, prune: () => undefined } as never,
      none as never,
      { ...none, noteReport: () => undefined } as never,
      { ...none, reconcile: () => undefined } as never,
      { exchange: async () => undefined, useHealth: () => undefined } as never,
    );
    lost = jest.fn();
    health.registerPollListener({ polled: () => undefined, lost });
    management = new RemoteApiKeyManagementService(storage, keys, health);
  };
  const poll = () => health.refresh(remoteId);
  const pendingRow = () =>
    sqlite
      .prepare("SELECT value FROM settings WHERE key LIKE 'remotes.home.pendingApiKey.%'")
      .get();
  const reset = async () => {
    try {
      await management.reset(remoteId);
      return 'done';
    } catch (error) {
      errors.push(error);
      return { message: (error as Error).message, code: (error as { code?: string }).code };
    }
  };
  const unknownAnswer = (message: string) => ({ message, code: 'HOST_API_KEY_REQUEST_FAILED' });
  /** Home holds the key of the last reset request, the VM accepts it, and nothing is pending. */
  const expectSwitched = async () => {
    const key = (await storage.readRemoteApiKey(remoteId))!;
    expect(key).not.toBe(oldKey);
    expect(hashHostApiKey(key)).toBe(vm.resets.at(-1));
    expect(hashHostApiKey(key)).toBe(vm.hash);
    expect(pendingRow()).toBeUndefined();
    expect(health.getState(remoteId)).toMatchObject({
      online: true,
      apiKeyRejected: false,
      stats: { cpuPercent: 5 },
    });
  };
  /** The first reset: the VM neither answers nor applies the key before the tests of home end. */
  const loseFirstReset = async () => {
    vm.reset = 'ignores';
    expect(await reset()).toEqual(unknownAnswer(STILL_OLD));
    vm.reset = 'answers';
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
    return vm.resets[0];
  };

  beforeEach(async () => {
    mockLogged.length = 0;
    errors = [];
    published = [];
    oldKey = generateHostApiKey();
    vm = {
      hash: hashHostApiKey(oldKey),
      resets: [],
      reset: 'answers',
      onStats: () => true,
      statsHashes: [],
    };
    server = createServer(
      { key: fixtureTls.key, cert: fixtureTls.cert },
      (request, response) => void handle(request, response),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    secrets = mkdtempSync(join(tmpdir(), 'devchain-api-key-reset-'));
    const database = createTestDatabase();
    sqlite = database.sqlite;
    storage = new LocalStorageService(
      database.db,
      new IntegrationCredentialCipher({ secretDirectory: secrets, machineIdentity: 'test:u' }),
    );
    ({ id: remoteId } = await storage.createRemote({
      name: 'vm',
      kind: 'address',
      baseUrl: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
      tlsCertificate: fixtureTls.cert,
    }));
    await storage.saveRemoteApiKey(remoteId, oldKey);
    startHome();
    await poll();
    published = [];
    lost.mockClear();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
    rmSync(secrets, { recursive: true, force: true });
    const text = [...mockLogged, ...errors]
      .map((item) =>
        item instanceof Error
          ? `${item.message} ${item.stack} ${JSON.stringify(item)}`
          : JSON.stringify(item),
      )
      .join('\n');
    // Every key starts with it.
    expect(text).not.toContain('dck_');
  });

  it('succeeds when the VM applied the key and the answer was lost', async () => {
    vm.reset = 'applies';
    expect(await reset()).toBe('done');
    await expectSwitched();
    expect(lost).not.toHaveBeenCalled();
  });

  it('switches at the next health check when the VM applies the key after both tests', async () => {
    const sent = await loseFirstReset();
    vm.hash = sent;
    await poll();
    await expectSwitched();
    expect(lost).not.toHaveBeenCalled();
    expect(published.filter(({ apiKeyRejected }) => apiKeyRejected)).toEqual([]);
  });

  it('says that the key is unknown when the VM answers no test, and finds it out later', async () => {
    vm.reset = 'applies';
    vm.onStats = () => false;
    expect(await reset()).toEqual(unknownAnswer(UNKNOWN));
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
    vm.onStats = () => true;
    await poll();
    await expectSwitched();
  });

  it('still finds the pending key after a restart', async () => {
    vm.hash = await loseFirstReset();
    startHome();
    await poll();
    await expectSwitched();
    expect(lost).not.toHaveBeenCalled();
  });

  it('sends the same key again at a second reset', async () => {
    const sent = await loseFirstReset();
    expect(await reset()).toBe('done');
    expect(vm.resets).toEqual([sent, sent]);
    await expectSwitched();
  });

  it('makes a new key for the next reset after a finished one', async () => {
    vm.reset = 'applies';
    await reset();
    await reset();
    expect(new Set(vm.resets).size).toBe(2);
    await expectSwitched();
  });

  it('does not reset to the key that the VM already has', async () => {
    await storage.savePendingRemoteApiKey(remoteId, oldKey);
    expect(await reset()).toBe('done');
    await expectSwitched();
  });

  it('repairs a second reset that the VM refuses because it applied the first one late', async () => {
    vm.hash = await loseFirstReset();
    expect(await reset()).toEqual({ message: REFUSED, code: 'HOST_API_KEY_RESET_FAILED' });
    expect(health.getState(remoteId).apiKeyRejected).toBe(true);
    await poll();
    await expectSwitched();
  });

  it.each([400, 401])('keeps the old key when the VM answers %s', async (status) => {
    vm.reset = status;
    expect(await reset()).toEqual({ message: REFUSED, code: 'HOST_API_KEY_RESET_FAILED' });
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
    await poll();
    expect(health.getState(remoteId)).toMatchObject({ online: true, apiKeyRejected: false });
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
  });

  it('sends nothing when the new key cannot be stored', async () => {
    sqlite.exec(`CREATE TRIGGER refuse_pending BEFORE INSERT ON settings
      WHEN NEW.key LIKE 'remotes.home.pendingApiKey.%' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(await reset()).toMatchObject({ code: 'HOST_API_KEY_SAVE_FAILED' });
    expect(vm.resets).toEqual([]);
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
  });

  it.each(['answers', 'applies'] as const)(
    'stores the key at a later health check when the save failed: the VM %s',
    async (how) => {
      vm.reset = how;
      sqlite.exec(`CREATE TRIGGER refuse_key BEFORE UPDATE ON remotes
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      expect(await reset()).toEqual({ message: NOT_STORED, code: 'HOST_API_KEY_SAVE_FAILED' });
      expect(pendingRow()).toBeDefined();
      await poll();
      expect(health.getState(remoteId)).toMatchObject({ online: true, apiKeyRejected: true });

      sqlite.exec('DROP TRIGGER refuse_key');
      await poll();
      await expectSwitched();
    },
  );

  it('uses the current key when a reset ends while a health check runs', async () => {
    let rotated: Promise<unknown> | undefined;
    vm.onStats = (hash) => {
      // The check carries the old key; the VM has the new one before it looks at it.
      if (hash === hashHostApiKey(oldKey) && !rotated) {
        const key = generateHostApiKey();
        vm.resets.push(hashHostApiKey(key));
        vm.hash = hashHostApiKey(key);
        rotated = keys.save(remoteId, key);
      }
      return true;
    };
    await poll();
    await rotated;
    await expectSwitched();
    expect(lost).not.toHaveBeenCalled();
  });

  describe('when the VM has another key, made in its shell', () => {
    let pending: string;
    let shellKey: string;
    const minutes = (count: number) => count * 60_000;
    /** Polls once and tells whether home sent the pending key. */
    const triesPending = async () => {
      vm.statsHashes = [];
      await poll();
      return vm.statsHashes.includes(pending);
    };

    beforeEach(async () => {
      pending = await loseFirstReset();
      shellKey = generateHostApiKey();
      vm.hash = hashHostApiKey(shellKey);
    });

    it('changes nothing', async () => {
      await poll();
      expect(health.getState(remoteId)).toMatchObject({ online: true, apiKeyRejected: true });
      expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
      expect(pendingRow()).toBeDefined();
    });

    it('stays online and rejected when the VM does not answer the pending key', async () => {
      vm.onStats = (hash) => hash !== pending;
      for (let i = 0; i < 4; i += 1) expect(await triesPending()).toBe(true);
      expect(health.getState(remoteId)).toMatchObject({ online: true, apiKeyRejected: true });
    });

    it('tries the pending key three times, then once in ten minutes, and again after a restart', async () => {
      const start = Date.now();
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      const tries: boolean[] = [];
      for (let i = 0; i < 5; i += 1) tries.push(await triesPending());
      expect(tries).toEqual([true, true, true, false, false]);

      now.mockReturnValue(start + minutes(10) - 1);
      expect(await triesPending()).toBe(false);
      now.mockReturnValue(start + minutes(10));
      expect([await triesPending(), await triesPending()]).toEqual([true, false]);
      now.mockReturnValue(start + minutes(20));
      expect([await triesPending(), await triesPending()]).toEqual([true, false]);

      startHome();
      expect(await triesPending()).toBe(true);
    });

    it('starts the tries again at a new reset', async () => {
      for (let i = 0; i < 4; i += 1) await triesPending();
      expect(await triesPending()).toBe(false);
      vm.hash = hashHostApiKey(oldKey);
      await poll();
      await reset();
      expect(vm.resets).toEqual([pending, pending]);
      await expectSwitched();

      vm.reset = 'ignores';
      await reset();
      vm.hash = vm.resets.at(-1)!;
      await poll();
      await expectSwitched();
    });

    it('forgets the pending key at Enter API key', async () => {
      await management.enter(remoteId, shellKey);
      expect(await storage.readRemoteApiKey(remoteId)).toBe(shellKey);
      expect(pendingRow()).toBeUndefined();
      expect(health.getState(remoteId).apiKeyRejected).toBe(false);
    });

    it('forgets the pending key at Remove', async () => {
      await storage.deleteRemote(remoteId);
      expect(pendingRow()).toBeUndefined();
      expect(await storage.readPendingRemoteApiKey(remoteId)).toBeNull();
    });
  });

  it('asks the VM nothing with a stored key that does not open, and works with a new key', async () => {
    const sealed = () => sqlite.prepare('SELECT credential_ciphertext FROM remotes').get();
    const before = sealed();
    storage = new LocalStorageService(
      drizzle(sqlite),
      new IntegrationCredentialCipher({
        secretDirectory: secrets,
        machineIdentity: 'renamed:u',
        namesFile: join(secrets, 'no-names'),
      }),
    );
    startHome();
    vm.statsHashes = [];
    expect(await poll()).toMatchObject({ online: false, apiKeyUnreadable: true });
    expect(vm.statsHashes).toEqual([]);
    expect(sealed()).toEqual(before);

    await management.enter(remoteId, oldKey);
    expect(health.getState(remoteId)).toMatchObject({ online: true, apiKeyUnreadable: false });
    expect(await storage.readRemoteApiKey(remoteId)).toBe(oldKey);
  });
});
