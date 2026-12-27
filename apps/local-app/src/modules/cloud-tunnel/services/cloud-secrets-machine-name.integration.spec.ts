import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { EncryptedTokenStoreService } from '../../cloud/services/encrypted-token-store.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { E2eePairingService } from '../../e2ee/services/e2ee-pairing.service';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { TunnelKeypairService } from './tunnel-keypair.service';

let mockHost: string;
jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), hostname: () => mockHost }));
jest.mock('os', () => ({ ...jest.requireActual('os'), hostname: () => mockHost }));

/** The content of /etc/machine-id, or the error of its read. */
let mockMachineId: string | { code: string };
jest.mock('node:fs', () => {
  const actual = jest.requireActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    readFileSync: (path: string, ...rest: []) => {
      if (!String(path).endsWith('/machine-id')) return actual.readFileSync(path, ...rest);
      if (path === '/etc/machine-id' && typeof mockMachineId === 'string') return mockMachineId;
      const error = typeof mockMachineId === 'string' ? { code: 'ENOENT' } : mockMachineId;
      throw Object.assign(new Error('read failed'), error);
    },
  };
});

const mockLogged: unknown[] = [];
jest.mock('../../../common/logging/logger', () => {
  const log = (...args: unknown[]) => void mockLogged.push(args);
  return { createLogger: () => ({ info: log, warn: log, error: log, debug: log }) };
});

const E2EE = 'cloud.e2ee.keypair';
const TUNNEL = 'cloud.tunnel.keypair';
const TOKENS = 'cloud.tokens.encrypted';
const INTEGRATION_SALT = 'devchain-integration-credential-store-v1-salt';
interface Column {
  secret: 'cloud' | 'integrations';
  salt: string;
  /** Only the integration key binds a value to its column. */
  aad?: string;
  table: string;
  column: string;
  where: string;
}
const setting = (key: string, salt: string): Column => ({
  secret: 'cloud',
  salt,
  table: 'settings',
  column: 'value',
  where: `key = '${key}'`,
});
const sealedColumn = (table: string, column: string, aad: string): Column => ({
  secret: 'integrations',
  salt: INTEGRATION_SALT,
  aad,
  table,
  column,
  where: '1',
});
/** Every value that one of the two stores seals. */
const COLUMNS: Record<string, Column> = {
  [E2EE]: setting(E2EE, 'devchain-e2ee-keypair-store-v1-salt'),
  [TUNNEL]: setting(TUNNEL, 'devchain-tunnel-keypair-store-v1-salt'),
  [TOKENS]: setting(TOKENS, 'devchain-cloud-token-store-v1-salt'),
  vmApiKey: sealedColumn('remotes', 'credential_ciphertext', 'devchain-remote-api-key-v1'),
  proxmox: sealedColumn(
    'vm_provider_connections',
    'token_secret_ciphertext',
    'devchain-vm-provider-token-v1',
  ),
  login: sealedColumn(
    'provider_auth_entries',
    'payload_ciphertext',
    'devchain-provider-auth-vault-v1',
  ),
  clickup: sealedColumn(
    'integration_connections',
    'credential_ciphertext',
    'devchain-integration-credentials-v1',
  ),
};
const integrationValues = {
  vmApiKey: 'dck_PRIVATE',
  proxmox: 'proxmox-PRIVATE',
  login: { payloadKind: 'files' as const, content: '{"tokens":"login-PRIVATE"}' },
  clickup: { provider: 'clickup' as const, token: 'clickup-PRIVATE' },
};
const MACHINE = 'a1'.repeat(16);
const OTHER_MACHINE = 'b2'.repeat(16);
const root = process.getuid?.() === 0;
const cloudTokens = {
  accessToken: 'access-PRIVATE',
  refreshToken: 'refresh-PRIVATE',
  userId: 'user-1',
  expiresAt: '2099-01-01T00:00:00.000Z',
};

// Layer: the real stores over one SQLite file and one home folder. The fault is in how they share
// secret.key, the computer name and the file of its earlier names across restarts.
describe('stored secrets when the computer name changes', () => {
  let home: string;
  let secretFile: string;
  let namesFile: string;
  const open: Database.Database[] = [];

  const platform = process.platform;
  beforeAll(() => void Object.defineProperty(process, 'platform', { value: 'linux' }));
  afterAll(() => void Object.defineProperty(process, 'platform', { value: platform }));
  beforeEach(() => {
    mockHost = 'old-name';
    mockMachineId = `${MACHINE}\n`;
    mockLogged.length = 0;
    home = mkdtempSync(join(tmpdir(), 'cloud-secrets-'));
    process.env.HOME = home;
    // Never the developer's own secrets.
    expect(homedir()).toBe(home);
    secretFile = join(home, '.devchain', 'cloud', 'secret.key');
    namesFile = join(home, '.local', 'state', 'devchain', 'machine-names');
  });
  afterEach(() => {
    for (const sqlite of open.splice(0)) sqlite.close();
    rmSync(home, { recursive: true, force: true });
    expect(JSON.stringify(mockLogged)).not.toMatch(
      /PRIVATE|"priv|privateKey|(old|new|third|other)-name|(a1){4}|(b2){4}/,
    );
  });

  /** A start of DevChain, up to the point where a signed-out install stays. */
  function start(file = 'devchain.db') {
    const { sqlite, db } = createTestDatabase(join(home, file));
    open.push(sqlite);
    const e2ee = new E2eeKeypairService(db);
    const tunnel = new TunnelKeypairService(db);
    const tokenStore = new EncryptedTokenStoreService(db);
    const storage = new LocalStorageService(db);
    e2ee.onModuleInit();
    tunnel.onModuleInit();
    tokenStore.onModuleInit();
    const tokens = tokenStore.retrieve();
    const pairs = async () => ({
      e2ee: (await e2ee.getOrCreate()).kid,
      tunnel: (await tunnel.getOrCreate()).publicKey,
    });
    const signIn = () => {
      tokenStore.store(cloudTokens);
      return pairs();
    };
    const saveIntegrations = async () => {
      const remote = await storage.createRemote({
        name: 'vm',
        kind: 'address',
        baseUrl: 'https://vm:3000',
      });
      await storage.saveRemoteApiKey(remote.id, integrationValues.vmApiKey);
      await storage.createVmProviderConnection({
        kind: 'proxmox',
        name: 'Proxmox',
        apiUrl: 'https://proxmox:8006',
        node: 'pve',
        pool: 'devchain',
        storage: 'local-lvm',
        imageStorage: 'local',
        bridge: 'vmbr0',
        vmidMin: 100,
        vmidMax: 200,
        namePrefix: 'dc-',
        tag: 'devchain',
        sslFingerprint: 'fixture',
        tokenId: 'root@pam!devchain',
        tokenSecret: integrationValues.proxmox,
      });
      await storage.createProviderAuthEntry({
        provider: 'codex',
        kind: 'family',
        label: 'Codex',
        payload: integrationValues.login,
      });
      const project = await storage.createProject({
        name: 'Project',
        description: null,
        rootPath: '/tmp/machine-name-project',
        isTemplate: false,
      });
      await storage.replaceIntegrationConnection(
        { projectId: project.id, provider: 'clickup', credentials: integrationValues.clickup },
        async () => undefined,
      );
    };
    /** What the four integration columns open to; `null` for a value that does not open. */
    const integrations = async () => {
      const idOf = (table: string) =>
        (sqlite.prepare(`SELECT id FROM ${table}`).get() as { id: string }).id;
      const orNull = <T>(value: Promise<T>) => value.catch(() => null);
      return {
        vmApiKey: await orNull(storage.readRemoteApiKey(idOf('remotes'))),
        proxmox: await orNull(storage.readVmProviderTokenSecret(idOf('vm_provider_connections'))),
        login: await orNull(storage.readProviderAuthPayload(idOf('provider_auth_entries'))),
        clickup: await orNull(
          storage.getIntegrationConnectionCredentialsById(idOf('integration_connections')),
        ),
      };
    };
    /** Every row of the three cloud stores, with the exact stored text. */
    const rows = () =>
      Object.fromEntries(
        (
          sqlite
            .prepare("SELECT key, value FROM settings WHERE key LIKE 'cloud.%' ORDER BY key")
            .all() as { key: string; value: string }[]
        ).map(({ key, value }) => [key, value]),
      );
    /** Every row of every table. */
    const dump = () =>
      Object.fromEntries(
        (
          sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
            name: string;
          }[]
        ).map(({ name }) => [name, sqlite.prepare(`SELECT * FROM "${name}"`).all()]),
      );
    return {
      sqlite,
      db,
      e2ee,
      tunnel,
      tokenStore,
      storage,
      tokens,
      pairs,
      signIn,
      saveIntegrations,
      integrations,
      rows,
      dump,
    };
  }
  type Started = ReturnType<typeof start>;

  const identity = (host: string) => `${host}:${userInfo().username}`;
  const markOf = (id: string) =>
    createHmac('sha256', id).update('devchain-machine-names-v1').digest('hex').slice(0, 32);
  const nameLines = () => readFileSync(namesFile, 'utf8').split('\n').filter(Boolean);
  /** The state of a computer that had no DevChain with the names file. */
  const forgetNames = () => rmSync(namesFile, { force: true });

  /** The key of the versions without earlier names, made without the current code. */
  function lastReleaseKey({ secret, salt }: Column, host = mockHost): Buffer {
    const file = join(home, '.devchain', secret, 'secret.key');
    if (!existsSync(file)) {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, randomBytes(32));
    }
    const password = Buffer.concat([readFileSync(file), Buffer.from(identity(host), 'utf8')]);
    return scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  }
  function sealAsLastRelease(name: string, text: string): string {
    const column = COLUMNS[name];
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', lastReleaseKey(column), iv, { authTagLength: 16 });
    if (column.aad) cipher.setAAD(Buffer.from(column.aad));
    const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const envelope = Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
    return column.aad ? `v1:${envelope}` : envelope;
  }
  /** Throws when the last release would not open the stored value under the current name. */
  function openAsLastRelease({ sqlite }: Started, name: string): string {
    const column = COLUMNS[name];
    const { value } = sqlite
      .prepare(`SELECT ${column.column} AS value FROM ${column.table} WHERE ${column.where}`)
      .get() as { value: string };
    const data = Buffer.from(value.replace(/^v1:/, ''), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', lastReleaseKey(column), data.subarray(0, 12), {
      authTagLength: 16,
    });
    if (column.aad) decipher.setAAD(Buffer.from(column.aad));
    decipher.setAuthTag(data.subarray(12, 28));
    return decipher.update(data.subarray(28), undefined, 'utf8') + decipher.final('utf8');
  }
  /** Signs in and saves the four integration values. */
  const saveAll = async (started: Started) => {
    const pairs = await started.signIn();
    await started.saveIntegrations();
    return pairs;
  };
  const expectAllOpen = async (started: Started, pairs: Awaited<ReturnType<Started['pairs']>>) => {
    expect(started.tokens).toEqual(cloudTokens);
    expect(await started.integrations()).toEqual(integrationValues);
    expect(await started.pairs()).toEqual(pairs);
    expect(Object.keys(started.rows()).filter((key) => key.includes('.unreadable.'))).toEqual([]);
  };
  const NONE_OPEN = { vmApiKey: null, proxmox: null, login: null, clickup: null };

  it('opens every value after renames and after a rename back', async () => {
    const pairs = await saveAll(start());
    for (const host of ['new-name', 'third-name', 'old-name']) {
      mockHost = host;
      await expectAllOpen(start(), pairs);
    }
    expect(nameLines()).toEqual(
      ['old-name', 'new-name', 'third-name'].map((host) => `${markOf(MACHINE)} ${identity(host)}`),
    );
  });

  it('opens values of the last release after one start and a rename', async () => {
    const old = start();
    const pairs = await saveAll(old);
    for (const [name, { table, column, where }] of Object.entries(COLUMNS)) {
      old.sqlite
        .prepare(`UPDATE ${table} SET ${column} = ? WHERE ${where}`)
        .run(sealAsLastRelease(name, openAsLastRelease(old, name)));
    }
    forgetNames();
    const before = old.dump();

    expect(start().dump()).toEqual(before);
    mockHost = 'new-name';
    const renamed = start();
    await expectAllOpen(renamed, pairs);
    expect(renamed.dump()).toEqual(before);
  });

  it('writes nothing for an install without a secret.key', () => {
    start();
    expect(existsSync(namesFile)).toBe(false);
  });

  it('seals under the current name, so the last release opens new values after a downgrade', async () => {
    await start().signIn();
    mockHost = 'new-name';
    const renamed = start();
    await renamed.saveIntegrations();
    renamed.tokenStore.store(cloudTokens);
    await renamed.tunnel.setInstanceId('c347e143-abaf-4b13-bd33-fbc65649a0e3');
    const pairs = await renamed.pairs();
    // A read does not seal the E2EE pair again, so it keeps the name of its creation.
    for (const name of Object.keys(COLUMNS).filter((key) => key !== E2EE))
      expect(openAsLastRelease(renamed, name)).toEqual(expect.any(String));

    // The last release saves another token under the same name, and then the update runs again.
    const { where } = COLUMNS[TOKENS];
    renamed.sqlite
      .prepare(`UPDATE settings SET value = ? WHERE ${where}`)
      .run(sealAsLastRelease(TOKENS, JSON.stringify(cloudTokens)));
    mockHost = 'third-name';
    await expectAllOpen(start(), pairs);
  });

  it('holds no name in the database or ~/.devchain, so a copy opens nothing on another computer', async () => {
    const pairs = await saveAll(start());
    mockHost = 'new-name';
    const renamed = start();
    await expectAllOpen(renamed, pairs);
    await renamed.signIn();
    renamed.sqlite.pragma('wal_checkpoint(TRUNCATE)');

    const devchain = join(home, '.devchain');
    const files = readdirSync(devchain, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(1);
    for (const file of [...files, join(home, 'devchain.db'), namesFile]) {
      const text = readFileSync(file, 'latin1');
      expect(text).not.toMatch(new RegExp(MACHINE));
      if (file !== namesFile) expect(text).not.toMatch(/(old|new)-name/);
    }

    const other = mkdtempSync(join(tmpdir(), 'cloud-secrets-copy-'));
    try {
      cpSync(devchain, join(other, '.devchain'), { recursive: true });
      cpSync(join(home, 'devchain.db'), join(other, 'devchain.db'));
      process.env.HOME = other;
      mockHost = 'other-name';
      // Even a clone with the same ID has no names here.
      const copy = start(join('..', other.split('/').at(-1)!, 'devchain.db'));
      expect(copy.tokens).toBeNull();
      expect(await copy.integrations()).toEqual(NONE_OPEN);
      expect(await copy.pairs()).not.toEqual(pairs);
    } finally {
      process.env.HOME = home;
      for (const sqlite of open.splice(0)) sqlite.close();
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('opens values of an unknown old name after a person adds it, and changes nothing before', async () => {
    const old = start();
    const pairs = await saveAll(old);
    const before = old.dump();
    forgetNames();
    mockHost = 'new-name';
    const locked = start();
    expect(locked.tokens).toBeNull();
    expect(await locked.integrations()).toEqual(NONE_OPEN);
    expect(locked.dump()).toEqual(before);

    appendFileSync(namesFile, `${identity('old-name')}\n`);
    await expectAllOpen(start(), pairs);
  });

  describe('with a names file that cannot be used', () => {
    const inFolder = (make: () => void) => () => {
      rmSync(namesFile, { force: true });
      make();
    };
    const faults: Array<[string, () => void, () => void]> = [
      [
        'a folder',
        inFolder(() => mkdirSync(namesFile)),
        () => rmSync(namesFile, { recursive: true }),
      ],
      [
        'a link',
        inFolder(() => symlinkSync(join(home, 'nowhere'), namesFile)),
        () => rmSync(namesFile),
      ],
      [
        'no text',
        inFolder(() => writeFileSync(namesFile, Buffer.from([0, 1, 2, 255]))),
        () => rmSync(namesFile),
      ],
      ...(root
        ? []
        : ([
            [
              'a file without rights',
              () => chmodSync(namesFile, 0o000),
              () => chmodSync(namesFile, 0o600),
            ],
          ] as Array<[string, () => void, () => void]>)),
    ];
    const machineIdFault: (typeof faults)[number] = [
      'a machine ID without read rights',
      () => (mockMachineId = { code: 'EACCES' }),
      () => (mockMachineId = MACHINE),
    ];

    it.each([...faults, machineIdFault])(
      'works as before while the computer name is the same: %s',
      async (_what, damage) => {
        const pairs = await saveAll(start());
        damage();
        mockLogged.length = 0;
        const started = start();
        await expectAllOpen(started, pairs);
        await started.signIn();
        await started.storage.saveRemoteApiKey(
          (started.sqlite.prepare('SELECT id FROM remotes').get() as { id: string }).id,
          'dck_PRIVATE-2',
        );
        expect(await start().integrations()).toEqual({
          ...integrationValues,
          vmApiKey: 'dck_PRIVATE-2',
        });
        const warnings = mockLogged.filter((entry) => JSON.stringify(entry).includes('Repair'));
        expect(warnings).toHaveLength(1);
      },
    );

    it.each([...faults, machineIdFault])(
      'makes no new pair after a rename, and opens the old one after the repair: %s',
      async (_what, damage, repair) => {
        const old = start();
        const pairs = await saveAll(old);
        const lines = readFileSync(namesFile);
        const before = old.dump();
        damage();
        mockHost = 'new-name';
        const locked = start();
        expect(locked.tokens).toBeNull();
        expect(locked.tunnel.getInstanceId()).toBeNull();
        await locked.tunnel.setInstanceId('other');
        for (const key of ['e2ee', 'tunnel'] as const)
          await expect(locked[key].getOrCreate()).rejects.toMatchObject({
            code: 'MACHINE_NAMES_UNKNOWN',
          });
        expect(await locked.integrations()).toEqual(NONE_OPEN);
        expect(locked.dump()).toEqual(before);

        repair();
        writeFileSync(namesFile, lines);
        await expectAllOpen(start(), pairs);
      },
    );
  });

  describe('with a name in the database, as development builds saved it', () => {
    const KEYS = [E2EE, TUNNEL, TOKENS].map((key) => `${key}.machineIdentity`);
    const saveNames = ({ sqlite }: Started, host: string) => {
      for (const key of KEYS)
        sqlite
          .prepare(
            "INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, '', '')",
          )
          .run(key, key, identity(host));
    };
    const savedNames = (started: Started) =>
      Object.keys(started.rows()).filter((key) => KEYS.includes(key));

    it('removes the rows of the current name and still opens after a rename', async () => {
      const old = start();
      const pairs = await saveAll(old);
      forgetNames();
      saveNames(old, 'old-name');
      const upgraded = start();
      expect(savedNames(upgraded)).toEqual([]);
      expect(nameLines()).toEqual([`${markOf(MACHINE)} ${identity('old-name')}`]);
      mockHost = 'new-name';
      await expectAllOpen(start(), pairs);
    });

    it('uses another name only after a person confirms it', async () => {
      const old = start();
      const pairs = await saveAll(old);
      forgetNames();
      saveNames(old, 'old-name');
      mockHost = 'new-name';
      const upgraded = start();
      expect(savedNames(upgraded)).toEqual([]);
      expect(upgraded.tokens).toBeNull();
      expect(await upgraded.integrations()).toEqual(NONE_OPEN);
      expect(nameLines().filter((line) => line.includes('old-name'))).toEqual([
        `# ${identity('old-name')}`,
      ]);
      expect(
        mockLogged.filter((entry) => JSON.stringify(entry).includes('until you confirm')),
      ).toHaveLength(1);

      writeFileSync(namesFile, readFileSync(namesFile, 'utf8').replace('# old-name', 'old-name'));
      await expectAllOpen(start(), pairs);
    });

    it('keeps the rows while the file cannot be written', async () => {
      const old = start();
      await saveAll(old);
      forgetNames();
      mkdirSync(namesFile);
      saveNames(old, 'old-name');
      mockHost = 'new-name';
      const upgraded = start();
      expect(savedNames(upgraded).sort()).toEqual([...KEYS].sort());
      expect(upgraded.tokens).toBeNull();
    });
  });

  describe('with one home folder for two computers', () => {
    /** Runs a step as one of the two computers. */
    const as = (id: string, host: string) => {
      mockMachineId = id;
      mockHost = host;
    };

    it('lets each one open only its own values after renames', async () => {
      as(MACHINE, 'old-name');
      const first = await saveAll(start('a.db'));
      as(OTHER_MACHINE, 'other-name');
      const second = await saveAll(start('b.db'));

      as(MACHINE, 'new-name');
      await expectAllOpen(start('a.db'), first);
      const foreign = start('b.db');
      expect(foreign.tokens).toBeNull();
      expect(await foreign.integrations()).toEqual(NONE_OPEN);
      as(OTHER_MACHINE, 'third-name');
      await expectAllOpen(start('b.db'), second);
      expect(await start('a.db').integrations()).toEqual(NONE_OPEN);
    });

    it('sets the pair of the other computer aside in one database', async () => {
      as(MACHINE, 'old-name');
      const first = start();
      const pairs = await saveAll(first);
      const sealed = first.rows();
      as(OTHER_MACHINE, 'other-name');
      const second = start();
      expect(second.tokens).toBeNull();
      expect(await second.integrations()).toEqual(NONE_OPEN);
      const created = await second.pairs();
      expect(created.e2ee).not.toBe(pairs.e2ee);
      expect(created.tunnel).not.toBe(pairs.tunnel);
      const kept = Object.entries(second.rows()).filter(([key]) => key.includes('.unreadable.'));
      expect(kept.map(([, value]) => value).sort()).toEqual([sealed[E2EE], sealed[TUNNEL]].sort());
    });
  });

  it('works as the last release without a machine ID', async () => {
    mockMachineId = '';
    const pairs = await saveAll(start());
    await expectAllOpen(start(), pairs);
    expect(existsSync(namesFile)).toBe(false);
    mockHost = 'new-name';
    const renamed = start();
    expect(renamed.tokens).toBeNull();
    expect(await renamed.integrations()).toEqual(NONE_OPEN);
    expect((await renamed.pairs()).e2ee).not.toBe(pairs.e2ee);
  });

  describe.each(['name', 'secret.key'] as const)('with a wrong %s and no saved name', (wrong) => {
    let before: Awaited<ReturnType<Started['pairs']>>;
    let sealed: Record<string, string>;

    beforeEach(async () => {
      const old = start();
      before = await old.signIn();
      forgetNames();
      sealed = old.rows();
      if (wrong === 'name') mockHost = 'new-name';
      else {
        renameSync(secretFile, `${secretFile}.old`);
        writeFileSync(secretFile, randomBytes(32));
      }
    });

    it('changes nothing at start, and opens all rows when the old one returns', async () => {
      const locked = start();
      expect(locked.tokens).toBeNull();
      expect(locked.tunnel.getInstanceId()).toBeNull();
      await locked.tunnel.setInstanceId('other');
      expect(locked.rows()).toEqual(sealed);

      if (wrong === 'name') mockHost = 'old-name';
      else renameSync(`${secretFile}.old`, secretFile);
      const restored = start();
      expect(restored.tokens).toEqual(cloudTokens);
      expect(await restored.pairs()).toEqual(before);
    });

    it('creates new pairs after a sign-in and keeps both old pair rows', async () => {
      const locked = start();
      const created = await locked.signIn();
      expect(created.e2ee).not.toBe(before.e2ee);
      expect(created.tunnel).not.toBe(before.tunnel);

      const again = start();
      expect(again.tokens).toEqual(cloudTokens);
      expect(await again.pairs()).toEqual(created);
      const rows = again.rows();
      for (const key of [E2EE, TUNNEL]) {
        const kept = Object.keys(rows).filter((name) => name.startsWith(`${key}.unreadable.`));
        expect(kept.map((name) => rows[name])).toEqual([sealed[key]]);
      }
    });
  });

  it('starts and changes nothing while secret.key cannot be read', async () => {
    const old = start();
    const before = await old.signIn();
    forgetNames();
    const sealed = old.rows();
    renameSync(secretFile, `${secretFile}.old`);
    mkdirSync(secretFile);

    const broken = start();
    expect(broken.tokens).toBeNull();
    expect(broken.tunnel.getInstanceId()).toBeNull();
    await broken.tunnel.setInstanceId('other');
    await expect(broken.e2ee.getOrCreate()).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(broken.tunnel.getOrCreate()).rejects.toMatchObject({ code: 'EISDIR' });
    expect(broken.rows()).toEqual(sealed);

    rmSync(secretFile, { recursive: true });
    renameSync(`${secretFile}.old`, secretFile);
    const repaired = start();
    expect(repaired.tokens).toEqual(cloudTokens);
    expect(await repaired.pairs()).toEqual(before);
  });

  it('creates a missing secret.key only for a write', async () => {
    const before = await start().signIn();
    rmSync(secretFile);
    const signedOut = start();
    expect(signedOut.tokens).toBeNull();
    expect(signedOut.tunnel.getInstanceId()).toBeNull();
    expect(existsSync(secretFile)).toBe(false);

    const created = await signedOut.signIn();
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    expect(created.e2ee).not.toBe(before.e2ee);
    expect(created.tunnel).not.toBe(before.tunnel);
    const again = start();
    expect(again.tokens).toEqual(cloudTokens);
    expect(await again.pairs()).toEqual(created);
  });

  it('opens each of two databases of a home folder after a rename', async () => {
    const first = await start('a.db').signIn();
    mockHost = 'second-name';
    const second = await start('b.db').signIn();
    mockHost = 'third-name';
    for (const [file, pairs] of [
      ['a.db', first],
      ['b.db', second],
    ] as const) {
      const renamed = start(file);
      expect(renamed.tokens).toEqual(cloudTokens);
      expect(await renamed.pairs()).toEqual(pairs);
    }
  });

  it.each(['new', 'older'] as const)(
    'gives two connections one pair of each kind on a %s database',
    async (kind) => {
      if (kind === 'older') {
        const old = start();
        await old.signIn();
        forgetNames();
        mockHost = 'new-name';
      }
      const first = start();
      const second = start();
      // The first connection commits between the read and the transaction of the second one.
      const exec = second.sqlite.exec.bind(second.sqlite);
      const race = async (key: 'e2ee' | 'tunnel') => {
        let done: Promise<unknown> | undefined;
        jest.spyOn(second.sqlite, 'exec').mockImplementation((sql) => {
          if (sql === 'BEGIN IMMEDIATE') done ??= first[key].getOrCreate();
          mockHost = 'other-name';
          return exec(sql);
        });
        await second[key].getOrCreate();
        expect(done).toBeDefined();
        await done;
      };
      const firstName = mockHost;
      await race('e2ee');
      mockHost = firstName;
      await race('tunnel');
      const winner = await first.pairs();
      expect(await second.pairs()).toEqual(winner);
      expect(await start().pairs()).toEqual(winner);
      expect(Object.keys(second.rows()).filter((key) => key.includes('.unreadable.'))).toHaveLength(
        kind === 'older' ? 2 : 0,
      );
    },
  );

  it('sets only the E2EE pair aside for a QR sign-in under another name', async () => {
    const old = start();
    const before = await old.signIn();
    forgetNames();
    const sealed = old.rows();
    mockHost = 'new-name';
    const locked = start();
    const pairing = new E2eePairingService(locked.e2ee, {} as never);
    const { pcEncKid } = await pairing.beginQrPairing('channel');
    expect(pcEncKid).not.toBe(before.e2ee);

    mockHost = 'old-name';
    const returned = start();
    expect(returned.tokens).toEqual(cloudTokens);
    expect(await returned.pairs()).toEqual({ e2ee: pcEncKid, tunnel: before.tunnel });
    const kept = Object.entries(returned.rows()).filter(([key]) => key.includes('.unreadable.'));
    expect(kept).toEqual([[expect.stringMatching(/^cloud\.e2ee\.keypair\./), sealed[E2EE]]]);
  });

  it.each(['e2ee', 'tunnel'] as const)(
    'puts an old %s row back when its new pair cannot be stored',
    async (key) => {
      const old = start();
      await old.signIn();
      forgetNames();
      mockHost = 'new-name';
      const locked = start();
      const sealed = locked.rows();
      locked.sqlite.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON settings
        WHEN NEW.key IN ('${E2EE}', '${TUNNEL}') BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      await expect(locked[key].getOrCreate()).rejects.toThrow('disk full');
      expect(locked.rows()).toEqual(sealed);

      locked.sqlite.exec('DROP TRIGGER full');
      const created = await locked.pairs();
      expect(await start().pairs()).toEqual(created);
    },
  );

  it('sets a record of the wrong shape aside', async () => {
    const started = start();
    await started.signIn();
    const broken = sealAsLastRelease(
      TUNNEL,
      JSON.stringify({ publicKey: 'only', note: 'PRIVATE' }),
    );
    started.sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(broken, TUNNEL);
    const { privateKey } = await started.tunnel.getOrCreate();
    expect(privateKey).toEqual(expect.any(String));
    const kept = Object.entries(started.rows()).filter(([key]) => key.includes('.unreadable.'));
    expect(kept.map(([, value]) => value)).toEqual([broken]);
  });
});
