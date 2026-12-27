import { createTestDatabase } from '../../common/test/test-database.helper';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { AppError, NotFoundError, ValidationError } from '../../common/errors/error-types';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import type {
  ClaudeAdapter,
  CodexAdapter,
  CopilotAdapter,
  DevinAdapter,
  OpencodeAdapter,
} from '../providers/adapters';
import type { AntigravityAdapter } from '../providers/adapters/antigravity.adapter';
import type { StorageService } from '../storage/interfaces/storage.interface';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { IntegrationCredentialCipher } from '../storage/local/integration-credential-cipher';
import { PROVIDER_AUTH_ADAPTERS, PROVIDER_AUTH_VERIFY } from './provider-auth-adapters';
import { ProviderAuthVaultService } from './provider-auth-vault.service';
import { OpencodePcLoginsReader } from './opencode-pc-logins.service';
import type { ProviderCliVersionProbe } from '../providers/services/provider-cli-version-probe.service';
import type {
  ExecutorResult,
  ProcessExecutor,
  ProcessExecutorOptions,
} from '../terminal/services/process-executor/process-executor.port';

jest.mock('node:os', () => {
  const actual = jest.requireActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: jest.fn(actual.homedir) };
});

// Layer: backend integration. The vault's contract is SQLite behavior —
// the FK release on remote deletion and the ciphertext column — plus the
// real cipher file, which only a migrated schema with a secret directory exercises.
describe('ProviderAuthVaultService', () => {
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let service: ProviderAuthVaultService;
  let secretDirectory: string;
  let pcHome: string;
  let remoteA: string;
  let remoteB: string;
  /** The PC's OpenCode binary: its `--version` and its `auth export` output. */
  let pcOpencode: { version: string; exportOutput: string };
  let pcCommands: string[][];

  beforeEach(async () => {
    const database = createTestDatabase();
    sqlite = database.sqlite;
    const db = database.db;
    sqlite.pragma('foreign_keys = ON');
    secretDirectory = mkdtempSync(join(os.tmpdir(), 'devchain-provider-auth-'));
    pcHome = mkdtempSync(join(os.tmpdir(), 'devchain-provider-auth-home-'));
    storage = new LocalStorageService(
      db,
      new IntegrationCredentialCipher({
        secretDirectory,
        machineIdentity: 'provider-auth-test:test-user',
      }),
    );
    pcOpencode = { version: '1.18.32', exportOutput: '[]' };
    pcCommands = [];
    const result = (stdout: string): ExecutorResult => ({
      success: true,
      exitCode: 0,
      stdout,
      stderr: '',
      timedOut: false,
      truncated: false,
    });
    const executor = {
      run: async ({ argv }: ProcessExecutorOptions) => {
        pcCommands.push([...argv]);
        // `which opencode` must name an executable file; this process's own binary is one.
        return result(argv[0] === 'which' ? process.execPath : pcOpencode.exportOutput);
      },
    } as unknown as ProcessExecutor;
    const probe = {
      probe: async () => pcOpencode.version,
    } as unknown as ProviderCliVersionProbe;
    service = new ProviderAuthVaultService(
      storage,
      fakeAdapterFactory(),
      new OpencodePcLoginsReader(probe, executor, storage),
    );

    remoteA = (
      await storage.createRemote({
        name: 'vm-a',
        baseUrl: 'http://127.0.0.1:4001',
        kind: 'address',
      })
    ).id;
    remoteB = (
      await storage.createRemote({
        name: 'vm-b',
        baseUrl: 'http://127.0.0.1:4002',
        kind: 'address',
      })
    ).id;
  });

  afterEach(() => {
    sqlite.close();
    rmSync(secretDirectory, { recursive: true, force: true });
    rmSync(pcHome, { recursive: true, force: true });
  });

  function fakeAdapterFactory(): ProviderAdapterFactory {
    return {
      isSupported: (provider: string) => provider.toLowerCase() in PROVIDER_AUTH_ADAPTERS,
      getSupportedProviders: () => Object.keys(PROVIDER_AUTH_ADAPTERS),
    } as unknown as ProviderAdapterFactory;
  }

  const createClaudeStatic = (label = 'Claude token') =>
    service.createStatic({ provider: 'claude', label, token: 'sk-ant-test-token' });

  const createCodexFamily = async () => {
    // Families are normally produced by the isolated-login generator; here a
    // row is seeded directly through storage the same way that generator will.
    return storage.createProviderAuthEntry({
      provider: 'codex',
      kind: 'family',
      label: 'Codex login',
      payload: { payloadKind: 'files', content: '{"auth_mode":"chatgpt"}' },
    });
  };

  async function writePcOpencodeAuth(entries: Record<string, unknown>) {
    const opencodeDir = join(pcHome, '.local/share/opencode');
    mkdirSync(opencodeDir, { recursive: true });
    await writeFile(join(opencodeDir, 'auth.json'), JSON.stringify(entries), 'utf8');
    jest.mocked(os.homedir).mockReturnValue(pcHome);
  }

  it('keeps the adapter table aligned with the registered provider set', () => {
    // The real factory's map is the ground truth; the vault must cover it exactly.
    const fakeAdapters = {
      claude: {} as ClaudeAdapter,
      codex: {} as CodexAdapter,
      opencode: {} as OpencodeAdapter,
      agy: {} as AntigravityAdapter,
      copilot: {} as CopilotAdapter,
      devin: {} as DevinAdapter,
    };
    const factory = new ProviderAdapterFactory(
      {} as StorageService,
      fakeAdapters.claude,
      fakeAdapters.codex,
      fakeAdapters.opencode,
      fakeAdapters.agy,
      fakeAdapters.copilot,
      fakeAdapters.devin,
    );
    expect([...factory.getSupportedProviders()].sort()).toEqual(
      Object.keys(PROVIDER_AUTH_ADAPTERS).sort(),
    );
  });

  it('encrypts payloads at rest and never returns them from list', async () => {
    const entry = await createClaudeStatic();

    const row = sqlite
      .prepare('SELECT payload_ciphertext FROM provider_auth_entries WHERE id = ?')
      .get(entry.id) as { payload_ciphertext: string };
    expect(row.payload_ciphertext).toMatch(/^v1:/);
    expect(row.payload_ciphertext).not.toContain('sk-ant-test-token');
    const rawTable = JSON.stringify(sqlite.prepare('SELECT * FROM provider_auth_entries').all());
    expect(rawTable).not.toContain('sk-ant-test-token');

    const listed = await service.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: entry.id,
      provider: 'claude',
      kind: 'static',
      label: 'Claude token',
      payloadKind: 'env',
      checkedOutRemoteId: null,
    });
    expect(JSON.stringify(listed)).not.toContain('ciphertext');
    expect(JSON.stringify(listed)).not.toContain('sk-ant-test-token');

    // Only the claim path decrypts: the payload round-trips through readProviderAuthPayload.
    await expect(storage.readProviderAuthPayload(entry.id)).resolves.toEqual({
      payloadKind: 'env',
      envKey: 'CLAUDE_CODE_OAUTH_TOKEN',
      value: 'sk-ant-test-token',
    });
  });

  it('checks a family out to one remote at a time and releases it for the next', async () => {
    const family = await createCodexFamily();

    await expect(service.checkout(family.id, remoteA)).resolves.toMatchObject({
      checkedOutRemoteId: remoteA,
    });
    await expect(service.checkout(family.id, remoteA)).resolves.toMatchObject({
      checkedOutRemoteId: remoteA,
    });
    await expect(service.checkout(family.id, remoteB)).rejects.toMatchObject({
      details: { code: 'PROVIDER_AUTH_ALREADY_CHECKED_OUT' },
    });
    await expect(
      service.checkout(family.id, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toBeInstanceOf(NotFoundError);

    await expect(service.release(family.id)).resolves.toMatchObject({ checkedOutRemoteId: null });
    await expect(service.release(family.id)).resolves.toMatchObject({ checkedOutRemoteId: null });
    await expect(service.checkout(family.id, remoteB)).resolves.toMatchObject({
      checkedOutRemoteId: remoteB,
    });
  });

  it('refuses to check out a static entry and lets claims use it from two remotes', async () => {
    const claude = await createClaudeStatic();

    await expect(service.checkout(claude.id, remoteA)).rejects.toMatchObject({
      details: { code: 'PROVIDER_AUTH_NOT_A_FAMILY' },
    });

    // A static entry composes into the claim for either remote's home path.
    for (const homePath of ['/home/dev', '/home/ops']) {
      await expect(service.buildClaimBundle({ entryIds: [claude.id], homePath })).resolves.toEqual({
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-test-token' },
        files: [],
      });
    }
  });

  it('composes a Devin static entry into env plus its derived credentials.toml', async () => {
    // The env var alone does not log the CLI in; the claim must also write the
    // credentials.toml `devin -p` requires (remote acceptance proved this gap).
    const devin = await service.createStatic({
      provider: 'devin',
      label: 'Devin key',
      token: 'ws-key-test',
    });

    const bundle = await service.buildClaimBundle({
      entryIds: [devin.id],
      homePath: '/home/dev',
    });
    expect(bundle.env).toEqual({ WINDSURF_API_KEY: 'ws-key-test' });
    expect(bundle.files).toHaveLength(1);
    expect(bundle.files[0]).toMatchObject({
      path: '/home/dev/.local/share/devin/credentials.toml',
      mode: '0600',
    });
    const toml = Buffer.from(bundle.files[0].contentBase64, 'base64').toString('utf8');
    expect(toml).toBe(
      [
        'windsurf_api_key = "ws-key-test"',
        'api_server_url = "https://server.codeium.com"',
        'devin_webapp_host = "app.devin.ai"',
        'devin_api_url = "https://api.devin.ai"',
        '',
      ].join('\n'),
    );
  });

  it('escapes quotes and backslashes in the derived credentials.toml', async () => {
    const devin = await service.createStatic({
      provider: 'devin',
      label: 'Devin key',
      token: 'a"b\\c',
    });

    const bundle = await service.buildClaimBundle({
      entryIds: [devin.id],
      homePath: '/home/dev',
    });
    const toml = Buffer.from(bundle.files[0].contentBase64, 'base64').toString('utf8');
    expect(toml).toContain('windsurf_api_key = "a\\"b\\\\c"');
  });

  it('escapes control characters in the derived credentials.toml as TOML escapes', async () => {
    // C0 controls + DEL are invalid inside a TOML basic string; they must be
    // written as escape sequences, never as raw bytes.
    const devin = await service.createStatic({
      provider: 'devin',
      label: 'Devin key',
      token: 'a\tb\bc\fd\x01e\x7f"g\\h',
    });

    const bundle = await service.buildClaimBundle({
      entryIds: [devin.id],
      homePath: '/home/dev',
    });
    const toml = Buffer.from(bundle.files[0].contentBase64, 'base64').toString('utf8');
    expect(toml).toContain('windsurf_api_key = "a\\tb\\bc\\fd\\u0001e\\u007f\\"g\\\\h"');
    expect(toml).not.toMatch(/[\x00-\x08\x0b\x0e-\x1f\x7f]/);
  });

  describe('importDevin', () => {
    const DEVIN_KEY = 'ws-pc-secret-key';
    const STANDARD_TOML = [
      `windsurf_api_key = "${DEVIN_KEY}"`,
      'api_server_url = "https://server.codeium.com"',
      'devin_webapp_host = "app.devin.ai"',
      'devin_api_url = "https://api.devin.ai"',
      '',
    ].join('\n');
    const savedXdgDataHome = process.env.XDG_DATA_HOME;

    afterEach(() => {
      if (savedXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = savedXdgDataHome;
    });

    /** Writes the PC login file under `dataHome` and points HOME at the test PC home. */
    async function writePcDevinLogin(dataHome: string, content: string) {
      mkdirSync(join(dataHome, 'devin'), { recursive: true });
      await writeFile(join(dataHome, 'devin/credentials.toml'), content, 'utf8');
      jest.mocked(os.homedir).mockReturnValue(pcHome);
    }

    it.each([
      ['XDG_DATA_HOME', (home: string) => join(home, 'xdg-data')],
      ['the default data folder', (home: string) => join(home, '.local/share')],
    ])('stores the login under %s as a pasted key would be stored', async (_case, dataHome) => {
      if (_case === 'XDG_DATA_HOME') process.env.XDG_DATA_HOME = dataHome(pcHome);
      else delete process.env.XDG_DATA_HOME;
      await writePcDevinLogin(dataHome(pcHome), STANDARD_TOML);

      const imported = await service.importDevin('Devin from this PC');
      const pasted = await service.createStatic({
        provider: 'devin',
        label: 'Pasted',
        token: DEVIN_KEY,
      });

      expect(imported).toMatchObject({ provider: 'devin', kind: 'static', payloadKind: 'env' });
      await expect(storage.readProviderAuthPayload(imported.id)).resolves.toEqual(
        await storage.readProviderAuthPayload(pasted.id),
      );
    });

    it('accepts a login file that leaves the server addresses at their defaults', async () => {
      delete process.env.XDG_DATA_HOME;
      await writePcDevinLogin(join(pcHome, '.local/share'), `windsurf_api_key = "${DEVIN_KEY}"\n`);

      const imported = await service.importDevin('Devin');

      await expect(storage.readProviderAuthPayload(imported.id)).resolves.toEqual({
        payloadKind: 'env',
        envKey: 'WINDSURF_API_KEY',
        value: DEVIN_KEY,
      });
    });

    it.each([
      [
        'other server addresses',
        STANDARD_TOML.replace('https://api.devin.ai', 'https://api.corp.example'),
        ValidationError,
        'This Devin login uses other server addresses. VM logins support only the standard Devin servers.',
      ],
      [
        'a file that is not TOML',
        `windsurf_api_key = "${DEVIN_KEY}\n[[[`,
        ValidationError,
        'The Devin login file on this PC is not valid TOML.',
      ],
      [
        'a file without windsurf_api_key',
        'api_server_url = "https://server.codeium.com"\n',
        ValidationError,
        'The Devin login file on this PC has no windsurf_api_key.',
      ],
      [
        'a multi-line key',
        `windsurf_api_key = "${DEVIN_KEY}\\nsecond-line"\n`,
        ValidationError,
        'The windsurf_api_key in the Devin login file on this PC is not a single-line value.',
      ],
      ['no login file', null, AppError, 'No Devin login on this PC'],
    ])(
      'refuses %s with a fixed message and stores nothing',
      async (_case, content, errorType, message) => {
        delete process.env.XDG_DATA_HOME;
        jest.mocked(os.homedir).mockReturnValue(pcHome);
        if (content !== null) await writePcDevinLogin(join(pcHome, '.local/share'), content);

        const error = await service.importDevin('Devin').catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(errorType);
        const appError = error as AppError;
        expect(appError.message).toContain(message);
        const exposed = JSON.stringify({ message: appError.message, details: appError.details });
        expect(exposed).not.toContain(DEVIN_KEY);
        expect(exposed).not.toContain('[[[');
        await expect(service.list()).resolves.toEqual([]);
      },
    );

    it('names the path rule when the PC has no Devin login', async () => {
      process.env.XDG_DATA_HOME = join(pcHome, 'xdg-data');

      const error = (await service
        .importDevin('Devin')
        .catch((caught: unknown) => caught)) as AppError;

      expect(error.statusCode).toBe(404);
      expect(error.message).toContain(join(pcHome, 'xdg-data/devin/credentials.toml'));
      expect(error.message).toContain('~/.local/share/devin/credentials.toml');
    });

    it('says the login file cannot be read, not that it is missing, when it exists but is unreadable', async () => {
      delete process.env.XDG_DATA_HOME;
      jest.mocked(os.homedir).mockReturnValue(pcHome);
      const path = join(pcHome, '.local/share/devin/credentials.toml');
      mkdirSync(path, { recursive: true }); // a folder in place of the file: EISDIR

      const error = await service.importDevin('Devin').catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as AppError).message).toContain(
        `DevChain cannot read the Devin login file on this PC: ${path}.`,
      );
      expect((error as AppError).details).toMatchObject({ reason: 'devin_login_unreadable' });
      await expect(service.list()).resolves.toEqual([]);
    });
  });

  it('imports three OpenCode providers as one encrypted static group and reports refused/missing ids', async () => {
    const auth = {
      'zai-coding-plan': { type: 'api', key: 'sk-zai-test' },
      github: { type: 'wellknown', key: 'gh', token: 'gh-wellknown-test-token' },
      anthropic: { type: 'api', key: 'sk-anthropic-test' },
    };
    await writePcOpencodeAuth({
      ...auth,
      openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, accountId: 'acc' },
      unknown: { type: 'deviceflow' },
    });

    const results = await service.importOpencode([
      'zai-coding-plan',
      'openai',
      'github',
      'absent',
      'anthropic',
      'unknown',
    ]);
    const listed = await service.list();
    expect(listed).toHaveLength(1);
    const group = listed[0];

    expect(results).toEqual([
      { providerId: 'zai-coding-plan', outcome: 'imported', entryId: group.id },
      {
        providerId: 'openai',
        outcome: 'refused',
        reason: 'oauth entries refresh on use; generate a family instead',
      },
      { providerId: 'github', outcome: 'imported', entryId: group.id },
      { providerId: 'absent', outcome: 'missing' },
      { providerId: 'anthropic', outcome: 'imported', entryId: group.id },
      { providerId: 'unknown', outcome: 'refused', reason: 'unknown auth entry type' },
    ]);
    expect(group).toMatchObject({
      provider: 'opencode',
      kind: 'static',
      label: 'zai-coding-plan, github, anthropic',
      payloadKind: 'opencode-entries',
    });
    await expect(storage.readProviderAuthPayload(group.id)).resolves.toEqual({
      payloadKind: 'opencode-entries',
      entries: auth,
    });
    const stored = JSON.stringify(sqlite.prepare('SELECT * FROM provider_auth_entries').all());
    for (const secret of ['sk-zai-test', 'sk-anthropic-test', 'gh-wellknown-test-token']) {
      expect(stored).not.toContain(secret);
      expect(JSON.stringify(listed)).not.toContain(secret);
    }

    const bundle = await service.buildClaimBundle({ entryIds: [group.id], homePath: '/home/dev' });
    expect(bundle.env).toEqual({});
    expect(bundle.files).toHaveLength(1);
    expect(bundle.files[0]).toMatchObject({
      path: '/home/dev/.local/share/opencode/auth.json',
      mode: '0600',
    });
    expect(
      JSON.parse(Buffer.from(bundle.files[0].contentBase64, 'base64').toString('utf8')),
    ).toEqual(auth);
    const ids = await service.opencodeProviderIds([group.id]);
    expect(ids).toEqual(Object.keys(auth));
    expect(
      PROVIDER_AUTH_VERIFY.opencode.check('ZAI Coding Plan api\nGitHub wellknown\nAnthropic api', {
        opencodeProviderIds: ids,
      }),
    ).toEqual({ ok: true });
    expect(
      PROVIDER_AUTH_VERIFY.opencode.check('ZAI Coding Plan api\nGitHub wellknown', {
        opencodeProviderIds: ids,
      }),
    ).toEqual({ ok: false, hint: 'OpenCode does not list anthropic.' });
    const logins = await service.listOpencodeLogins();
    expect(logins.filter((login) => login.imported).map((login) => login.providerId)).toEqual(
      Object.keys(auth),
    );

    await expect(service.importOpencode(['zai-coding-plan'])).resolves.toHaveLength(1);
    expect(await service.list()).toHaveLength(2);
  });

  it('creates no group when every selected provider is missing or refused', async () => {
    await writePcOpencodeAuth({
      openai: { type: 'oauth', access: 'a', refresh: 'r' },
      unknown: { type: 'deviceflow' },
      malformed: 'not-an-object',
    });
    await expect(
      service.importOpencode(['absent', 'openai', 'unknown', 'malformed']),
    ).resolves.toEqual([
      { providerId: 'absent', outcome: 'missing' },
      {
        providerId: 'openai',
        outcome: 'refused',
        reason: 'oauth entries refresh on use; generate a family instead',
      },
      { providerId: 'unknown', outcome: 'refused', reason: 'unknown auth entry type' },
      { providerId: 'malformed', outcome: 'missing' },
    ]);
    expect(await service.list()).toEqual([]);
  });

  it('bounds group labels and stores repeated selected ids only once', async () => {
    const ids = ['a'.repeat(70), 'b'.repeat(70), 'c'.repeat(70)];
    const auth = Object.fromEntries(ids.map((id) => [id, { type: 'api', key: 'secret' }]));
    await writePcOpencodeAuth(auth);
    const results = await service.importOpencode([...ids, ids[0]]);
    const [group] = await service.list();
    expect(group.label).toBe(ids.join(', ').slice(0, 128));
    expect(group.label).toHaveLength(128);
    expect(results).toEqual(
      [...ids, ids[0]].map((providerId) => ({
        providerId,
        outcome: 'imported',
        entryId: group.id,
      })),
    );
    await expect(service.opencodeProviderIds([group.id])).resolves.toEqual(ids);
    expect(await service.list()).toHaveLength(1);
  });

  it('lists and imports the same logins from auth export on an OpenCode 2 PC', async () => {
    // The v1 file is left behind on an upgraded PC and must be ignored.
    await writePcOpencodeAuth({ stale: { type: 'api', key: 'sk-stale-v1-file' } });
    pcOpencode = {
      version: 'opencode v2.0.31',
      exportOutput: JSON.stringify([
        {
          id: 'cred_1',
          integrationID: 'zai-coding-plan',
          label: 'API key',
          active: true,
          value: { type: 'key', key: 'sk-zai-v2' },
        },
        {
          id: 'cred_2',
          integrationID: 'openai',
          label: 'OAuth',
          active: true,
          value: {
            type: 'oauth',
            methodID: 'chatgpt-browser',
            refresh: 'r',
            access: 'a',
            expires: 1,
          },
        },
        {
          id: 'cred_3',
          integrationID: 'anthropic',
          label: 'API key',
          active: false,
          value: { type: 'key', key: 'sk-inactive' },
        },
      ]),
    };

    await expect(service.listOpencodeLogins()).resolves.toEqual([
      { providerId: 'zai-coding-plan', type: 'api', importable: true, imported: false },
      { providerId: 'openai', type: 'oauth', importable: false, imported: false },
    ]);
    const results = await service.importOpencode([
      'zai-coding-plan',
      'openai',
      'anthropic',
      'stale',
    ]);

    const [group] = await service.list();
    expect(results.map((result) => result.outcome)).toEqual([
      'imported',
      'refused',
      'missing',
      'missing',
    ]);
    await expect(storage.readProviderAuthPayload(group.id)).resolves.toEqual({
      payloadKind: 'opencode-entries',
      entries: { 'zai-coding-plan': { type: 'api', key: 'sk-zai-v2' } },
    });
    expect(pcCommands).toContainEqual([process.execPath, 'auth', 'export', '--standalone']);
  });

  it('answers not-found when the PC has no OpenCode auth file', async () => {
    jest.mocked(os.homedir).mockReturnValue(pcHome);

    await expect(service.importOpencode(['zai-coding-plan'])).rejects.toBeInstanceOf(NotFoundError);
  });

  it("lists the PC's OpenCode logins as ids, fixed types and flags without any value", async () => {
    const opencodeDir = join(pcHome, '.local/share/opencode');
    mkdirSync(opencodeDir, { recursive: true });
    await writeFile(
      join(opencodeDir, 'auth.json'),
      JSON.stringify({
        'zai-coding-plan': { type: 'api', key: 'sk-zai-list-secret' },
        openai: {
          type: 'oauth',
          access: 'oc-access-secret',
          refresh: 'oc-refresh-secret',
          expires: 1,
          accountId: 'oc-account',
        },
        github: { type: 'wellknown', key: 'gh-key-secret', token: 'gh-token-secret' },
        'device-flow': { type: 'deviceflow' },
        raw: 'not-an-object',
        'has space': { type: 'api', key: 'space-key-secret' },
      }),
      'utf8',
    );
    jest.mocked(os.homedir).mockReturnValue(pcHome);

    await storage.createProviderAuthEntry({
      provider: 'opencode',
      kind: 'static',
      label: 'zai-coding-plan',
      payload: {
        payloadKind: 'opencode-entry',
        providerId: 'zai-coding-plan',
        entry: { type: 'api', key: 'sk-zai-list-secret' },
      },
    });
    await storage.createProviderAuthEntry({
      provider: 'opencode',
      kind: 'family',
      label: 'openai',
      payload: {
        payloadKind: 'opencode-entry',
        providerId: 'openai',
        entry: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, accountId: 'acc' },
      },
    });

    const logins = await service.listOpencodeLogins();

    // Only ids and fixed types: exact rows, no extra entry field, and a family
    // (oauth) entry does not count as imported.
    expect(logins).toEqual([
      { providerId: 'zai-coding-plan', type: 'api', importable: true, imported: true },
      { providerId: 'openai', type: 'oauth', importable: false, imported: false },
      { providerId: 'github', type: 'wellknown', importable: true, imported: false },
      { providerId: 'device-flow', type: 'other', importable: false, imported: false },
      { providerId: 'raw', type: 'other', importable: false, imported: false },
      { providerId: 'has space', type: 'api', importable: false, imported: false },
    ]);

    const serialized = JSON.stringify(logins);
    for (const secret of [
      'sk-zai-list-secret',
      'oc-access-secret',
      'oc-refresh-secret',
      'oc-account',
      'gh-key-secret',
      'gh-token-secret',
      'space-key-secret',
      'deviceflow',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  // Real file keys and the vault listing must agree without normalizing credential identities.
  it.each(['api', 'wellknown'])(
    'marks padded %s file keys non-importable alongside the canonical key',
    async (type) => {
      const paddedIds = [' openai', 'openai ', ' openai ', '\topenai', 'openai\t', 'openai\n'];
      const opencodeDir = join(pcHome, '.local/share/opencode');
      mkdirSync(opencodeDir, { recursive: true });
      await writeFile(
        join(opencodeDir, 'auth.json'),
        JSON.stringify(
          Object.fromEntries([
            ['openai', { type, key: 'canonical-secret' }],
            ...paddedIds.map((id) => [id, { type, key: 'padded-secret' }]),
          ]),
        ),
        'utf8',
      );
      jest.mocked(os.homedir).mockReturnValue(pcHome);

      await expect(service.listOpencodeLogins()).resolves.toEqual([
        { providerId: 'openai', type, importable: true, imported: false },
        ...paddedIds.map((providerId) => ({
          providerId,
          type,
          importable: false,
          imported: false,
        })),
      ]);
    },
  );

  it('lists no logins when the PC has no OpenCode auth file', async () => {
    jest.mocked(os.homedir).mockReturnValue(pcHome);

    await expect(service.listOpencodeLogins()).resolves.toEqual([]);
  });

  it('lists no logins when the auth file is not a plain JSON object, while import keeps its 404', async () => {
    const opencodeDir = join(pcHome, '.local/share/opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const authPath = join(opencodeDir, 'auth.json');
    jest.mocked(os.homedir).mockReturnValue(pcHome);

    for (const content of ['not json', '["array"]', 'null', '"scalar"']) {
      await writeFile(authPath, content, 'utf8');
      await expect(service.listOpencodeLogins()).resolves.toEqual([]);
      await expect(service.importOpencode(['zai-coding-plan'])).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
  });

  it('releases checked-out families when their remote is deleted', async () => {
    const codex = await createCodexFamily();
    const agy = await storage.createProviderAuthEntry({
      provider: 'agy',
      kind: 'family',
      label: 'Agy login',
      payload: { payloadKind: 'files', content: '{"token":{"access_token":"a"}}' },
    });
    await service.checkout(codex.id, remoteA);
    await service.checkout(agy.id, remoteA);
    await service.checkout(
      (
        await storage.createProviderAuthEntry({
          provider: 'codex',
          kind: 'family',
          label: 'Codex login B',
          payload: { payloadKind: 'files', content: '{}' },
        })
      ).id,
      remoteB,
    );

    await storage.deleteRemote(remoteA);

    expect(await storage.getProviderAuthEntry(codex.id)).toMatchObject({
      checkedOutRemoteId: null,
    });
    expect(await storage.getProviderAuthEntry(agy.id)).toMatchObject({ checkedOutRemoteId: null });
    // The other remote's family stays checked out.
    const remaining = (await service.list()).filter((entry) => entry.checkedOutRemoteId !== null);
    expect(remaining).toEqual([expect.objectContaining({ label: 'Codex login B' })]);

    // The released family can move to the other remote.
    await expect(service.checkout(agy.id, remoteB)).resolves.toMatchObject({
      checkedOutRemoteId: remoteB,
    });
  });

  it('saves a login from the VM although another held entry cannot be read', async () => {
    const content = (state: string) =>
      JSON.stringify({ tokens: { access_token: state, refresh_token: 'r1' } });
    const codex = await storage.createProviderAuthEntry({
      provider: 'codex',
      kind: 'family',
      label: 'Codex login',
      payload: { payloadKind: 'files', content: content('old') },
    });
    const broken = await storage.createProviderAuthEntry({
      provider: 'opencode',
      kind: 'family',
      label: 'OpenCode login',
      payload: { payloadKind: 'opencode-entry', providerId: 'openai', entry: { type: 'oauth' } },
    });
    await service.checkout(codex.id, remoteA);
    await service.checkout(broken.id, remoteA);
    sqlite
      .prepare('UPDATE provider_auth_entries SET payload_ciphertext = ? WHERE id = ?')
      .run('unreadable', broken.id);
    await expect(storage.readProviderAuthPayload(broken.id)).rejects.toThrow();

    const contentBase64 = Buffer.from(content('new')).toString('base64');
    const result = await service.writeBackFamilies(
      remoteA,
      [{ provider: 'codex', files: [{ path: '/auth.json', contentBase64, mtime: 1 }] }],
      'operation',
    );
    expect(await storage.readProviderAuthPayload(codex.id)).toMatchObject({
      content: content('new'),
    });
    expect(result.keptLogins).toEqual([
      { entryId: broken.id, name: 'opencode', reason: 'no-login' },
    ]);
  });

  it('deletes an entry and reports a missing one', async () => {
    const entry = await createClaudeStatic();
    await service.delete(entry.id);
    await expect(service.list()).resolves.toEqual([]);
    await expect(service.delete(entry.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('renames an entry and keeps a held login exactly as stored apart from the label', async () => {
    const family = await createCodexFamily();
    await service.checkout(family.id, remoteA);
    const before = sqlite
      .prepare('SELECT * FROM provider_auth_entries WHERE id = ?')
      .get(family.id) as Record<string, string | null>;

    const renamed = await service.rename(family.id, 'Work login');

    expect(renamed).toMatchObject({
      id: family.id,
      label: 'Work login',
      checkedOutRemoteId: remoteA,
    });
    const after = sqlite
      .prepare('SELECT * FROM provider_auth_entries WHERE id = ?')
      .get(family.id) as Record<string, string | null>;
    expect(after['label']).toBe('Work login');
    expect(after['payload_ciphertext']).toBe(before['payload_ciphertext']);
    expect(after['payload_kind']).toBe(before['payload_kind']);
    expect(after['checked_out_remote_id']).toBe(remoteA);
    expect(after['last_verified_at']).toBe(before['last_verified_at']);
    expect(after['last_writeback_at']).toBe(before['last_writeback_at']);
    expect(Date.parse(after['updated_at'] as string)).toBeGreaterThanOrEqual(
      Date.parse(before['updated_at'] as string),
    );
    await expect(storage.readProviderAuthPayload(family.id)).resolves.toEqual({
      payloadKind: 'files',
      content: '{"auth_mode":"chatgpt"}',
    });
    await expect(
      service.rename('00000000-0000-4000-8000-000000000000', 'Nope'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  describe('buildClaimBundle', () => {
    it('composes env entries, provider files, and one OpenCode auth.json', async () => {
      await createClaudeStatic();
      await service.createStatic({
        provider: 'copilot',
        label: 'Copilot token',
        token: 'gho_test-token',
      });
      const codex = await createCodexFamily();
      await storage.createProviderAuthEntry({
        provider: 'agy',
        kind: 'family',
        label: 'Agy login',
        payload: { payloadKind: 'files', content: '{"token":{"access_token":"agy"}}' },
      });
      await storage.createProviderAuthEntry({
        provider: 'opencode',
        kind: 'static',
        label: 'zai-coding-plan',
        payload: {
          payloadKind: 'opencode-entry',
          providerId: 'zai-coding-plan',
          entry: { type: 'api', key: 'sk-zai-test' },
        },
      });
      await storage.createProviderAuthEntry({
        provider: 'opencode',
        kind: 'family',
        label: 'openai',
        payload: {
          payloadKind: 'opencode-entry',
          providerId: 'openai',
          entry: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, accountId: 'acc' },
        },
      });
      await storage.createProviderAuthEntry({
        provider: 'opencode',
        kind: 'static',
        label: 'anthropic, github',
        payload: {
          payloadKind: 'opencode-entries',
          entries: {
            anthropic: { type: 'api', key: 'anthropic-secret' },
            github: { type: 'wellknown', key: 'gh', token: 'github-secret' },
          },
        },
      });

      const bundle = await service.buildClaimBundle({
        entryIds: (await service.list()).map((entry) => entry.id),
        homePath: '/home/dev',
      });

      expect(bundle.env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-test-token',
        COPILOT_GITHUB_TOKEN: 'gho_test-token',
      });
      expect(bundle.files).toHaveLength(3);
      const byPath = new Map(bundle.files.map((file) => [file.path, file]));

      const codexFile = byPath.get('/home/dev/.codex/auth.json')!;
      expect(codexFile).toMatchObject({ mode: '0600' });
      expect(Buffer.from(codexFile.contentBase64, 'base64').toString('utf8')).toBe(
        '{"auth_mode":"chatgpt"}',
      );

      const agyFile = byPath.get('/home/dev/.gemini/antigravity-cli/antigravity-oauth-token')!;
      expect(agyFile).toMatchObject({ mode: '0600' });
      expect(Buffer.from(agyFile.contentBase64, 'base64').toString('utf8')).toContain(
        '"access_token":"agy"',
      );

      // One composed auth.json carries every selected OpenCode provider id.
      const opencodeFile = byPath.get('/home/dev/.local/share/opencode/auth.json')!;
      expect(opencodeFile).toMatchObject({ mode: '0600' });
      const composed = JSON.parse(
        Buffer.from(opencodeFile.contentBase64, 'base64').toString('utf8'),
      ) as Record<string, unknown>;
      expect(Object.keys(composed).sort()).toEqual([
        'anthropic',
        'github',
        'openai',
        'zai-coding-plan',
      ]);
      expect(composed['zai-coding-plan']).toEqual({ type: 'api', key: 'sk-zai-test' });
      expect(composed.anthropic).toEqual({ type: 'api', key: 'anthropic-secret' });
      expect(composed.github).toEqual({ type: 'wellknown', key: 'gh', token: 'github-secret' });
      const ids = await service.opencodeProviderIds(
        (await service.list()).map((entry) => entry.id),
      );
      expect(ids.sort()).toEqual(['anthropic', 'github', 'openai', 'zai-coding-plan']);
      expect(
        PROVIDER_AUTH_VERIFY.opencode.check(
          'ZAI Coding Plan api\nOpenAI oauth\nAnthropic api\nGitHub wellknown',
          {
            opencodeProviderIds: ids,
          },
        ),
      ).toEqual({ ok: true });
      expect(codex.id).toBeDefined();
    });

    it.each(['legacy', 'group'] as const)(
      'refuses overlapping provider ids between a group and a %s entry in either order',
      async (variant) => {
        await writePcOpencodeAuth({
          anthropic: { type: 'api', key: 'secret' },
          github: { type: 'wellknown', key: 'gh', token: 'tok' },
        });
        await service.importOpencode(['anthropic', 'github']);
        const [group] = await service.list();
        const other = await storage.createProviderAuthEntry({
          provider: 'opencode',
          kind: 'static',
          label: 'anthropic',
          payload:
            variant === 'legacy'
              ? {
                  payloadKind: 'opencode-entry',
                  providerId: 'anthropic',
                  entry: { type: 'api', key: 'other' },
                }
              : {
                  payloadKind: 'opencode-entries',
                  entries: { anthropic: { type: 'api', key: 'other' } },
                },
        });
        for (const entryIds of [
          [group.id, other.id],
          [other.id, group.id],
        ]) {
          await expect(
            service.buildClaimBundle({ entryIds, homePath: '/home/dev' }),
          ).rejects.toMatchObject({
            details: { reason: 'opencode_provider_id_duplicate' },
          });
        }
      },
    );

    it('refuses duplicate env keys, file paths, and OpenCode provider ids', async () => {
      await createClaudeStatic();
      const generic = await service.createStatic({
        provider: 'claude',
        label: 'Anthropic auth token',
        envKey: 'ANTHROPIC_AUTH_TOKEN',
        value: 'sk-ant-other',
      });
      await expect(
        service.buildClaimBundle({
          entryIds: (await service.list()).map((entry) => entry.id),
          homePath: '/home/dev',
        }),
      ).resolves.toEqual({
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-test-token',
          ANTHROPIC_AUTH_TOKEN: 'sk-ant-other',
        },
        files: [],
      });
      await service.delete(generic.id);

      const secondClaude = await createClaudeStatic('Claude token 2');
      await expect(
        service.buildClaimBundle({ entryIds: [secondClaude.id], homePath: '/home/dev' }),
      ).resolves.toEqual({
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-test-token' },
        files: [],
      });
      await expect(
        service.buildClaimBundle({
          entryIds: [...(await service.list()).map((entry) => entry.id), secondClaude.id],
          homePath: '/home/dev',
        }),
      ).rejects.toMatchObject({
        details: { reason: 'provider_auth_env_duplicate' },
      });

      for (const homePath of ['relative/path', '/home/../etc']) {
        await expect(
          service.buildClaimBundle({ entryIds: [secondClaude.id], homePath }),
        ).rejects.toBeInstanceOf(ValidationError);
      }
    });
  });

  it('rejects unknown providers and non-token providers at creation', async () => {
    await expect(
      service.createStatic({ provider: 'gemini', label: 'Nope', token: 'x' }),
    ).rejects.toMatchObject({
      details: { reason: 'provider_not_supported' },
    });
    await expect(
      service.createStatic({
        provider: 'codex',
        label: 'Not a token',
        envKey: 'SOME_KEY',
        value: 'v',
      }),
    ).resolves.toMatchObject({ provider: 'codex', kind: 'static', payloadKind: 'env' });
    await expect(
      service.createStatic({ provider: 'codex', label: 'Not pasteable', token: 'x' }),
    ).rejects.toMatchObject({ details: { reason: 'provider_not_env_static' } });
  });
});
