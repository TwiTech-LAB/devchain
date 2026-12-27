import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resetEnvConfig } from '../../../common/config/env.config';
import { ChildProcessExecutor } from '../../terminal/services/process-executor/child-process-executor';
import {
  ProcessExecutor,
  type DaemonSpawnOptions,
  type DaemonSpawnResult,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from '../../terminal/services/process-executor/process-executor.port';
import {
  familyFilePaths,
  ProviderAuthWatcherService,
} from '../../provider-auth/provider-auth-watcher.service';
import { HostHelperService } from './host-helper.service';
import type { ProviderCliVersionProbe } from '../../providers/services/provider-cli-version-probe.service';
import {
  HostProviderAuthService,
  parseHostEnvFile,
  renderHostEnvFile,
} from './host-provider-auth.service';

const TOKEN = 'sk-ant-oat01-host-secret-token-value';

/** Prints what `claude auth status` prints, with the auth method it is told to report. */
const FAKE_CLAUDE = `#!/bin/sh
[ "$DISABLE_AUTOUPDATER" = "1" ] || exit 91
echo "stdin=$(readlink /proc/$$/fd/0)" >> "$HOME/stdin.log"
if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo '{"loggedIn":false}'; exit 1; fi
printf '{"loggedIn":true,"authMethod":"%s","apiProvider":"firstParty","token":"%s"}\\n' "$FAKE_AUTH_METHOD" "$CLAUDE_CODE_OAUTH_TOKEN"
`;

/** Records every run's argv so tmux interactions are asserted without a tmux server. */
class RecordingExecutor extends ProcessExecutor {
  readonly argvs: string[][] = [];

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    this.argvs.push([...options.argv]);
    return {
      success: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      truncated: false,
    };
  }

  async spawnDaemon(_options: DaemonSpawnOptions): Promise<DaemonSpawnResult> {
    throw new Error('spawnDaemon is not part of this spec');
  }
}

interface FakeCredential {
  id: string;
  integrationID: string;
  label: string;
  value: Record<string, unknown>;
  /** Epoch ms; the current time by default. */
  created?: number;
}

/**
 * OpenCode 2 on the host: the `auth` commands as OpenCode 2.0.31 runs them on `opencode.db`, with
 * the one-time import of `auth.json` on the first command. Records each command.
 */
class FakeOpencodeExecutor extends RecordingExecutor {
  readonly commands: Array<{ args: string[]; input?: string; authFileExists: boolean }> = [];
  failing: string | null = null;
  /** DevChain stops when it starts this command (counted from 1). */
  stopAt = Infinity;

  constructor(private readonly dataDir: () => string) {
    super();
  }

  async run(options: ProcessExecutorOptions): Promise<ExecutorResult> {
    const result = await super.run(options);
    if (options.argv[0] !== 'opencode') return result;
    const args = options.argv.slice(1);
    if (this.commands.length + 1 >= this.stopAt) throw new Error('DevChain stopped');
    this.commands.push({
      args,
      ...(options.input !== undefined && { input: options.input }),
      authFileExists: existsSync(join(this.dataDir(), 'auth.json')),
    });
    const failed = (stderr: string) => ({ ...result, success: false, exitCode: 1, stderr });
    const [, command, integrationID, id] = args;
    if (command === this.failing) return failed('Failed');
    if (['logout', 'switch'].includes(command) && integrationID === 'my-custom') {
      return failed(`Integration not found: ${integrationID}`);
    }
    const stdout = this.withDb((db) => {
      this.importAuthFileOnce(db);
      if (command === 'logout') this.logout(db, id);
      if (command === 'switch') this.activate(db, id);
      if (command === 'import') {
        const items = JSON.parse(options.input!) as Array<FakeCredential & { active: boolean }>;
        const present = new Set(this.credentials(db).map((credential) => credential.integrationID));
        for (const item of items) {
          this.add(db, item, item.active && !present.has(item.integrationID) ? 1 : 0);
          if (!present.has(item.integrationID)) this.activate(db, item.id);
        }
      }
      return command === 'export' ? JSON.stringify(this.credentials(db)) : 'Anthropic DevChain';
    });
    return { ...result, stdout };
  }

  /** `<provider> <id> <secret>`, with `*` for the active login of the provider. */
  logins(): string[] {
    return this.withDb((db) => this.credentials(db))
      .map(
        ({ id, integrationID, active, value }) =>
          `${integrationID} ${id} ${value.refresh ?? value.key}${active ? ' *' : ''}`,
      )
      .sort();
  }

  signIn(credential: FakeCredential): void {
    this.withDb((db) => {
      this.importAuthFileOnce(db);
      this.add(db, credential, 0);
      this.activate(db, credential.id);
    });
  }

  /** A token refresh changes only the value of the row. */
  renew(id: string, value: Record<string, unknown>): void {
    this.withDb((db) =>
      db
        .prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?')
        .run(JSON.stringify(value), Date.now(), id),
    );
  }

  private withDb<T>(work: (db: Database.Database) => T): T {
    const db = new Database(join(this.dataDir(), 'opencode.db'));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS credential (id text PRIMARY KEY, integration_id text,
        label text NOT NULL, value text NOT NULL, connector_id text, method_id text, active integer,
        time_created integer NOT NULL, time_updated integer NOT NULL)`);
      return work(db);
    } finally {
      db.close();
    }
  }

  private credentials(db: Database.Database) {
    const rows = db
      .prepare('SELECT * FROM credential ORDER BY active DESC, time_created DESC, id DESC')
      .all() as Array<{ id: string; integration_id: string; label: string; value: string }>;
    return rows.map((row, index) => ({
      id: row.id,
      integrationID: row.integration_id,
      label: row.label,
      active: rows.findIndex((other) => other.integration_id === row.integration_id) === index,
      value: JSON.parse(row.value) as Record<string, unknown>,
    }));
  }

  private add(db: Database.Database, credential: FakeCredential, active: number | null): void {
    const { id, integrationID, label, value, created = Date.now() } = credential;
    db.prepare('INSERT OR IGNORE INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)').run(
      id,
      integrationID,
      label,
      JSON.stringify(value),
      active,
      created,
      created,
    );
  }

  private activate(db: Database.Database, id: string): void {
    db.prepare(
      `UPDATE credential SET active = (id = ?)
       WHERE integration_id = (SELECT integration_id FROM credential WHERE id = ?)`,
    ).run(id, id);
  }

  private logout(db: Database.Database, id: string): void {
    const removed = this.credentials(db).find((credential) => credential.id === id)!;
    db.prepare('DELETE FROM credential WHERE id = ?').run(id);
    const next = db
      .prepare(
        'SELECT id FROM credential WHERE integration_id = ? ORDER BY time_created DESC, id DESC',
      )
      .get(removed.integrationID) as { id: string } | undefined;
    if (removed.active && next) this.activate(db, next.id);
  }

  private importAuthFileOnce(db: Database.Database): void {
    if (db.pragma('user_version', { simple: true }) === 1) return;
    db.pragma('user_version = 1');
    const file = join(this.dataDir(), 'auth.json');
    if (!existsSync(file)) return;
    const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    for (const [providerId, entry] of Object.entries(entries)) {
      const integrationID = providerId.replace(/\/+$/, '');
      const oauth = entry.type === 'oauth';
      const value = oauth
        ? { ...entry, methodID: 'oauth' }
        : { type: 'key', key: entry.type === 'wellknown' ? entry.token : entry.key };
      const label = oauth ? 'OAuth' : 'API key';
      this.add(db, { id: `cred_copy_${integrationID}`, integrationID, label, value }, null);
    }
  }
}

// Layer: backend integration. Real files in a temp home and a real child
// process (a fake `claude` on PATH) through the process executor.
describe('HostProviderAuthService', () => {
  let root: string;
  let home: string;
  let etcDir: string;
  let service: HostProviderAuthService;
  let watcher: ProviderAuthWatcherService;
  let saved: NodeJS.ProcessEnv;
  let executor: ProcessExecutor;
  let opencodeVersion: string;
  const versionProbe = {
    probe: async () => opencodeVersion,
  } as unknown as ProviderCliVersionProbe;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'devchain-host-auth-'));
    home = join(root, 'home');
    etcDir = join(root, 'etc');
    mkdirSync(join(home, '.devchain'), { recursive: true });
    mkdirSync(etcDir);
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin', 'claude'), FAKE_CLAUDE);
    chmodSync(join(root, 'bin', 'claude'), 0o755);
    writeFileSync(join(etcDir, 'claim.json'), '{}');
    writeFileSync(
      join(home, '.devchain', 'host.env'),
      renderHostEnvFile({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, OTHER: 'a"b$c' }),
      { mode: 0o600 },
    );
    saved = { ...process.env };
    process.env.HOME = home;
    process.env.DISABLE_AUTOUPDATER = '0';
    process.env.PATH = `${join(root, 'bin')}:/usr/bin:/bin`;
    process.env.DEVCHAIN_HOST_ETC_DIR = etcDir;
    resetEnvConfig();
    executor = new ChildProcessExecutor();
    watcher = new ProviderAuthWatcherService();
    watcher.onModuleInit();
    opencodeVersion = '1.18.32';
    service = new HostProviderAuthService(
      new HostHelperService(executor),
      executor,
      watcher,
      { listProviders: async () => ({ items: [] }) } as never,
      versionProbe,
    );
  });

  afterEach(() => {
    watcher?.onModuleDestroy();
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    resetEnvConfig();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['claude', { DISABLE_AUTOUPDATER: '1' }],
    ['copilot', { COPILOT_AUTO_UPDATE: 'false' }],
    ['opencode', { OPENCODE_DISABLE_AUTOUPDATE: 'true' }],
    ['agy', { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }],
    ['codex', {}],
  ] as const)(
    'enforces the %s policy over inherited and host env',
    async (provider, expectedEnv) => {
      const conflicts = Object.fromEntries(
        Object.keys(expectedEnv).map((key) => [key, 'conflict']),
      );
      Object.assign(process.env, conflicts);
      writeFileSync(join(home, '.devchain', 'host.env'), renderHostEnvFile(conflicts));
      const run = jest.spyOn(executor, 'run').mockResolvedValue({
        success: true,
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      });
      await service.verify(provider, []);
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ env: expect.objectContaining(expectedEnv) }),
      );
      if (provider === 'codex')
        expect(run.mock.calls[0][0].argv.slice(1, 3)).toEqual([
          '-c',
          'check_for_update_on_startup=false',
        ]);
    },
  );

  it.each([
    ['1.18.32', ['opencode', 'auth', 'list']],
    ['opencode v2.0.31', ['opencode', 'auth', 'list', '--standalone']],
  ])('checks an OpenCode %s login with %j', async (version, argv) => {
    opencodeVersion = version;
    const run = jest.spyOn(executor, 'run').mockResolvedValue({
      success: true,
      exitCode: 0,
      stdout: 'OpenAI OAuth stored',
      stderr: '',
      timedOut: false,
      truncated: false,
    });

    await expect(service.verify('opencode', ['openai'])).resolves.toMatchObject({ ok: true });
    expect(run.mock.calls[0][0].argv).toEqual(argv);
  });

  it('fails an unsupported OpenCode version without running the check', async () => {
    opencodeVersion = 'opencode v3.0.0';
    const run = jest.spyOn(executor, 'run');

    const result = await service.verify('opencode', ['openai']);

    expect(result).toMatchObject({ ok: false, summary: '' });
    expect(result.hint).toContain("Unsupported OpenCode version 'opencode v3.0.0'");
    expect(run).not.toHaveBeenCalled();
  });

  it('reads host.env back exactly as the bootstrap writes it', () => {
    const env = { A: 'plain', B: 'quote " dollar $ tick ` slash \\' };
    expect(parseHostEnvFile(renderHostEnvFile(env))).toEqual(env);
  });

  it('fails Claude with the .credentials.json hint when it does not use the token', async () => {
    process.env.FAKE_AUTH_METHOD = 'claude.ai';

    const result = await service.verify('claude', []);

    expect(result.ok).toBe(false);
    expect(result.hint).toContain('remove ~/.claude/.credentials.json');
    expect(result.summary).toContain('"authMethod":"claude.ai"');
    expect(result.summary).not.toContain(TOKEN);
    expect(result.summary).toContain('[redacted]');
  });

  it('passes Claude with oauth_token, running with stdin from /dev/null and host.env', async () => {
    process.env.FAKE_AUTH_METHOD = 'oauth_token';
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

    const result = await service.verify('claude', []);

    expect(result).toMatchObject({ ok: true, hint: null });
    expect(result.summary).not.toContain(TOKEN);
    expect(readFileSync(join(home, 'stdin.log'), 'utf8').trim()).toBe('stdin=/dev/null');
  });

  it.each(['verify', 'families', 'apply'] as const)(
    'refuses %s on an instance that is not a claimed host',
    async (method) => {
      rmSync(join(etcDir, 'claim.json'));
      const result =
        method === 'verify'
          ? service.verify('claude', [])
          : method === 'families'
            ? service.families(0)
            : service.apply({ env: {}, files: [] });
      await expect(result).rejects.toMatchObject({ details: { code: 'NOT_A_HOST' } });
    },
  );

  it('applies files 0600 in 0700 dirs and merges env into host.env', async () => {
    const result = await service.apply({
      env: { COPILOT_GITHUB_TOKEN: 'gho_new' },
      files: [
        {
          path: join(home, '.codex', 'auth.json'),
          mode: '0600',
          contentBase64: Buffer.from('{"a":1}').toString('base64'),
        },
      ],
    });

    expect(result).toEqual({
      envKeys: ['COPILOT_GITHUB_TOKEN'],
      files: [join(home, '.codex', 'auth.json')],
      removed: { envKeys: [], files: [] },
    });
    expect(readFileSync(join(home, '.codex', 'auth.json'), 'utf8')).toBe('{"a":1}');
    expect(statSync(join(home, '.codex', 'auth.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.codex')).mode & 0o777).toBe(0o700);
    expect(parseHostEnvFile(readFileSync(join(home, '.devchain', 'host.env'), 'utf8'))).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      OTHER: 'a"b$c',
      COPILOT_GITHUB_TOKEN: 'gho_new',
    });
    expect(statSync(join(home, '.devchain', 'host.env')).mode & 0o777).toBe(0o600);
    expect(process.env.COPILOT_GITHUB_TOKEN).toBe('gho_new');
  });

  it('refuses files outside home, the Claude credentials file, reserved env keys, and symlinks', async () => {
    const file = (path: string) => ({ path, mode: '0600' as const, contentBase64: 'e30=' });
    await expect(
      service.apply({ env: {}, files: [file(join(root, 'outside.json'))] }),
    ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_outside_home' } });
    await expect(
      service.apply({ env: {}, files: [file(join(home, '.claude', '.credentials.json'))] }),
    ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_refused' } });
    await expect(service.apply({ env: { PATH: '/x' }, files: [] })).rejects.toMatchObject({
      details: { reason: 'provider_auth_env_key_refused' },
    });
    symlinkSync(root, join(home, 'link'));
    await expect(
      service.apply({ env: {}, files: [file(join(home, 'link', 'x.json'))] }),
    ).rejects.toMatchObject({ details: { reason: 'provider_auth_symlink' } });
    expect(existsSync(join(root, 'x.json'))).toBe(false);
  });

  describe('removing logins on apply', () => {
    const CODEX_PATH = () => join(home, '.codex', 'auth.json');
    const OPENCODE_PATH = () => join(home, '.local', 'share', 'opencode', 'auth.json');
    let recorder: RecordingExecutor;
    let removing: HostProviderAuthService;

    beforeEach(() => {
      recorder = new RecordingExecutor();
      removing = new HostProviderAuthService(
        new HostHelperService(recorder),
        recorder,
        watcher,
        { listProviders: async () => ({ items: [] }) } as never,
        versionProbe,
      );
    });

    const DEVIN_PATH = () => join(home, '.local', 'share', 'devin', 'credentials.toml');
    const removeFiles = (...files: string[]) =>
      removing.apply({ remove: { envKeys: [], files }, env: {}, files: [] });
    const writeLogin = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'synthetic-login', { mode: 0o600 });
    };

    it.each([
      ['Codex', '.codex/auth.json'],
      ['Antigravity', '.gemini/antigravity-cli/antigravity-oauth-token'],
      ['OpenCode', '.local/share/opencode/auth.json'],
      ['Devin', '.local/share/devin/credentials.toml'],
    ])('removes the placed %s login file', async (_provider, relativePath) => {
      const path = join(home, relativePath);
      writeLogin(path);

      await removeFiles(path);

      expect(existsSync(path)).toBe(false);
    });

    it('removes the Devin key, the Devin file and another login file in one request', async () => {
      writeFileSync(
        join(home, '.devchain', 'host.env'),
        renderHostEnvFile({ WINDSURF_API_KEY: 'synthetic-key' }),
      );
      writeLogin(DEVIN_PATH());
      writeLogin(CODEX_PATH());

      await removing.apply({
        remove: { envKeys: ['WINDSURF_API_KEY'], files: [DEVIN_PATH(), CODEX_PATH()] },
        env: {},
        files: [],
      });

      expect(parseHostEnvFile(readFileSync(join(home, '.devchain', 'host.env'), 'utf8'))).toEqual(
        {},
      );
      expect(existsSync(DEVIN_PATH())).toBe(false);
      expect(existsSync(CODEX_PATH())).toBe(false);
    });

    // A Devin file here would block a Devin change while sessions run.
    it('keeps only the login files that a CLI rewrites in the watched list', () => {
      expect(familyFilePaths().map(({ provider }) => provider)).toEqual([
        'codex',
        'agy',
        'opencode',
      ]);
    });

    it('refuses other files of the Devin folder, and symlinks at or above the Devin file', async () => {
      await expect(
        removeFiles(join(home, '.local', 'share', 'devin', 'other.toml')),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_not_family' } });

      writeFileSync(join(root, 'real.toml'), 'real');
      mkdirSync(dirname(DEVIN_PATH()), { recursive: true });
      symlinkSync(join(root, 'real.toml'), DEVIN_PATH());
      await expect(removeFiles(DEVIN_PATH())).rejects.toMatchObject({
        details: { reason: 'provider_auth_symlink' },
      });

      rmSync(dirname(DEVIN_PATH()), { recursive: true });
      writeLogin(join(root, 'target', 'credentials.toml'));
      symlinkSync(join(root, 'target'), dirname(DEVIN_PATH()));
      await expect(removeFiles(DEVIN_PATH())).rejects.toMatchObject({
        details: { reason: 'provider_auth_symlink' },
      });

      expect(existsSync(join(root, 'real.toml'))).toBe(true);
      expect(existsSync(join(root, 'target', 'credentials.toml'))).toBe(true);
    });

    it('removes env keys and family files before applying the writes', async () => {
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(CODEX_PATH(), '{"old":"login"}', { mode: 0o600 });
      process.env.OTHER = 'legacy';

      const result = await removing.apply({
        remove: {
          envKeys: ['OTHER', 'NEVER_PRESENT_KEY'],
          files: [CODEX_PATH(), OPENCODE_PATH()],
        },
        env: { COPILOT_GITHUB_TOKEN: 'gho_new' },
        files: [
          {
            path: CODEX_PATH(),
            mode: '0600',
            contentBase64: Buffer.from('{"new":"login"}').toString('base64'),
          },
        ],
      });

      expect(result).toEqual({
        envKeys: ['COPILOT_GITHUB_TOKEN'],
        files: [CODEX_PATH()],
        removed: { envKeys: ['OTHER'], files: [CODEX_PATH()] },
      });
      // Removal ran before the write: the re-sent file carries the new login.
      expect(readFileSync(CODEX_PATH(), 'utf8')).toBe('{"new":"login"}');
      // The missing OpenCode file was a no-op and stays absent.
      expect(existsSync(OPENCODE_PATH())).toBe(false);
      // host.env was rewritten without the removed key and with the merge.
      expect(parseHostEnvFile(readFileSync(join(home, '.devchain', 'host.env'), 'utf8'))).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
        COPILOT_GITHUB_TOKEN: 'gho_new',
      });
      expect(process.env.OTHER).toBeUndefined();
      expect(process.env.COPILOT_GITHUB_TOKEN).toBe('gho_new');
      // The fake executor saw the unset before the set, in that order.
      const unsetAt = recorder.argvs.findIndex(
        (argv) => argv.join(' ') === 'tmux set-environment -gu OTHER',
      );
      const setAt = recorder.argvs.findIndex(
        (argv) => argv.join(' ') === 'tmux set-environment -g COPILOT_GITHUB_TOKEN gho_new',
      );
      expect(unsetAt).toBeGreaterThanOrEqual(0);
      expect(setAt).toBeGreaterThan(unsetAt);
    });

    it('reports nothing removed when every target is already gone', async () => {
      const result = await removing.apply({
        remove: { envKeys: ['NEVER_PRESENT_KEY'], files: [OPENCODE_PATH()] },
        env: {},
        files: [],
      });

      expect(result.removed).toEqual({ envKeys: [], files: [] });
      expect(parseHostEnvFile(readFileSync(join(home, '.devchain', 'host.env'), 'utf8'))).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
        OTHER: 'a"b$c',
      });
    });

    it('refuses reserved and malformed env keys, and non-family, refused, outside and unknown paths', async () => {
      const remove = (spec: { envKeys: string[]; files: string[] }) =>
        removing.apply({ remove: spec, env: {}, files: [] });
      await expect(remove({ envKeys: ['PATH'], files: [] })).rejects.toMatchObject({
        details: { reason: 'provider_auth_env_key_refused' },
      });
      await expect(remove({ envKeys: ['BAD-KEY'], files: [] })).rejects.toMatchObject({
        details: { reason: 'provider_auth_env_key_refused' },
      });
      await expect(
        remove({ envKeys: [], files: [join(root, 'outside.json')] }),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_outside_home' } });
      await expect(
        remove({ envKeys: [], files: [join(home, '.devchain', 'host.env')] }),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_refused' } });
      await expect(
        remove({ envKeys: [], files: [join(home, '.codex', 'other.json')] }),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_file_not_family' } });
    });

    it('refuses a symlinked family file and a symlinked parent, leaving the targets alone', async () => {
      writeFileSync(join(root, 'real.json'), '{"real":1}', { mode: 0o600 });
      mkdirSync(join(root, 'target'), { recursive: true });
      writeFileSync(join(root, 'target', 'auth.json'), '{"real":2}', { mode: 0o600 });
      mkdirSync(join(home, '.codex'));
      symlinkSync(join(root, 'real.json'), CODEX_PATH());
      symlinkSync(join(root, 'target'), join(home, '.local'));

      await expect(
        removing.apply({ remove: { envKeys: [], files: [CODEX_PATH()] }, env: {}, files: [] }),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_symlink' } });
      await expect(
        removing.apply({ remove: { envKeys: [], files: [OPENCODE_PATH()] }, env: {}, files: [] }),
      ).rejects.toMatchObject({ details: { reason: 'provider_auth_symlink' } });

      expect(readFileSync(join(root, 'real.json'), 'utf8')).toBe('{"real":1}');
      expect(readFileSync(join(root, 'target', 'auth.json'), 'utf8')).toBe('{"real":2}');
    });

    it('removes a family file that exists and rewrites host.env without the removed keys', async () => {
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(CODEX_PATH(), '{"old":"login"}', { mode: 0o600 });
      process.env.OTHER = 'legacy';

      const result = await removing.apply({
        remove: { envKeys: ['OTHER'], files: [CODEX_PATH()] },
        env: {},
        files: [],
      });

      expect(result.removed).toEqual({ envKeys: ['OTHER'], files: [CODEX_PATH()] });
      expect(existsSync(CODEX_PATH())).toBe(false);
      expect(parseHostEnvFile(readFileSync(join(home, '.devchain', 'host.env'), 'utf8'))).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      });
      expect(process.env.OTHER).toBeUndefined();
      expect(recorder.argvs).toContainEqual(['tmux', 'set-environment', '-gu', 'OTHER']);
    });
  });

  describe('OpenCode 2 logins', () => {
    const DATA_DIR = () => join(home, '.local', 'share', 'opencode');
    const OPENCODE_PATH = () => join(DATA_DIR(), 'auth.json');
    const oauth = (refresh: string) => ({ type: 'oauth', refresh, access: 'a', expires: 1 });
    const AUTH_FILE = { anthropic: oauth('r') };
    let fake: FakeOpencodeExecutor;
    let host: HostProviderAuthService;

    /** A login that the user made with `opencode auth login`: the provider name is its label. */
    const own = (integrationID: string, value: Record<string, unknown> = { ...oauth('own') }) =>
      fake.signIn({ id: `cred_own_${integrationID}`, integrationID, label: 'Name', value });
    const change = (entries: object) =>
      host.apply({
        env: {},
        files: [
          {
            path: OPENCODE_PATH(),
            mode: '0600',
            contentBase64: Buffer.from(JSON.stringify(entries)).toString('base64'),
          },
        ],
      });
    const none = () =>
      host.apply({ env: {}, files: [], remove: { envKeys: [], files: [OPENCODE_PATH()] } });
    const newHost = (familyWatcher = watcher) => {
      host = new HostProviderAuthService(
        new HostHelperService(fake),
        fake,
        familyWatcher,
        { listProviders: async () => ({ items: [] }) } as never,
        versionProbe,
      );
    };
    const newFake = () => {
      rmSync(DATA_DIR(), { recursive: true, force: true });
      mkdirSync(DATA_DIR(), { recursive: true });
      fake = new FakeOpencodeExecutor(DATA_DIR);
      newHost();
    };
    const someoneRunsOpencode = async () => {
      await fake.run({ argv: ['opencode', 'auth', 'list', '--standalone'], mode: 'pipe' });
      fake.commands.length = 0;
    };
    /** OpenCode 2 replaced OpenCode 1 while DevChain ran on, and an agent already used it. */
    const updatedWhileRunning = async (entries: object) => {
      newFake();
      writeFileSync(OPENCODE_PATH(), JSON.stringify(entries));
      await someoneRunsOpencode();
    };
    /** What the VM tells home that changed after `since`; undefined without a change. */
    const reported = async (since: number) => {
      const [report] = await host.families(since);
      if (!report) return undefined;
      const [{ contentBase64, mtime }] = report.files;
      const entries: unknown = JSON.parse(Buffer.from(contentBase64, 'base64').toString());
      return { entries, mtime };
    };

    beforeEach(() => {
      opencodeVersion = 'opencode v2.0.31';
      newFake();
      const value = { type: 'key', key: 'k' };
      fake.signIn({
        id: 'cred_devchain_openai',
        integrationID: 'openai',
        label: 'DevChain',
        value,
      });
      own('xai');
    });

    it('imports a pending auth.json at startup: replaces the DevChain logins, keeps the own ones, then deletes it', async () => {
      own('anthropic');
      writeFileSync(OPENCODE_PATH(), JSON.stringify(AUTH_FILE));

      await host.onModuleInit();

      expect(fake.commands).toEqual([
        { args: ['auth', 'export', '--standalone'], authFileExists: true },
        {
          args: ['auth', 'logout', 'openai', 'cred_devchain_openai', '--standalone'],
          authFileExists: true,
        },
        {
          args: ['auth', 'import', '--standalone'],
          input: expect.any(String),
          authFileExists: true,
        },
        {
          args: ['auth', 'switch', 'anthropic', 'cred_devchain_anthropic', '--standalone'],
          authFileExists: true,
        },
      ]);
      expect(JSON.parse(fake.commands[2].input!)).toEqual([
        {
          id: 'cred_devchain_anthropic',
          integrationID: 'anthropic',
          label: 'DevChain',
          active: true,
          value: { type: 'oauth', methodID: 'oauth', refresh: 'r', access: 'a', expires: 1 },
        },
      ]);
      expect(fake.logins()).toEqual([
        'anthropic cred_devchain_anthropic r *',
        'anthropic cred_own_anthropic own',
        'xai cred_own_xai own *',
      ]);
      expect(existsSync(OPENCODE_PATH())).toBe(false);
    });

    it('keeps the login of the user that has the same API key, also after None', async () => {
      own('groq', { type: 'key', key: 'same' });

      await change({ groq: { type: 'api', key: 'same' } });
      expect(fake.logins()).toEqual([
        'groq cred_devchain_groq same *',
        'groq cred_own_groq same',
        'xai cred_own_xai own *',
      ]);
      await none();

      expect(fake.logins()).toEqual(['groq cred_own_groq same *', 'xai cred_own_xai own *']);
    });

    it('imports an auth.json that OpenCode 2 imported itself first, without a second copy', async () => {
      newFake();
      const extra = { methodID: 'special', metadata: { a: 'b' } };
      writeFileSync(OPENCODE_PATH(), JSON.stringify({ anthropic: { ...oauth('r'), ...extra } }));

      await host.onModuleInit();

      expect(fake.logins()).toEqual(['anthropic cred_devchain_anthropic r *']);
      const [{ value }] = JSON.parse(fake.commands.at(-1)!.input!) as FakeCredential[];
      expect(value).toMatchObject(extra);
    });

    it('runs only export, logouts and import when the user has no login of the provider', async () => {
      await change({ anthropic: oauth('new'), groq: { type: 'api', key: 'k' } });
      fake.commands.length = 0;

      await change({ anthropic: oauth('new') });

      expect(fake.commands.map(({ args }) => args.slice(1, 4).join(' '))).toEqual([
        'export --standalone',
        'logout groq cred_devchain_groq',
        'logout anthropic cred_devchain_anthropic',
        'import --standalone',
      ]);
      expect(fake.logins()).toEqual([
        'anthropic cred_devchain_anthropic new *',
        'xai cred_own_xai own *',
      ]);
    });

    it('makes the login of the user active again when DevChain delivers its provider no longer', async () => {
      own('anthropic');
      for (let times = 0; times < 2; times += 1) {
        await change({ anthropic: oauth('new') });
        expect(fake.logins()).toEqual([
          'anthropic cred_devchain_anthropic new *',
          'anthropic cred_own_anthropic own',
          'xai cred_own_xai own *',
        ]);
      }

      await change({ groq: { type: 'api', key: 'k' } });

      expect(fake.logins()).toEqual([
        'anthropic cred_own_anthropic own *',
        'groq cred_devchain_groq k *',
        'xai cred_own_xai own *',
      ]);
    });

    it('keeps a login that the user brought from OpenCode 1 before DevChain delivered the same key', async () => {
      await updatedWhileRunning({ groq: { type: 'api', key: 'same' } });
      const later = new Date(Date.now() + 1000);
      utimesSync(OPENCODE_PATH(), later, later);

      await host.onModuleInit();
      expect(fake.logins()).toEqual(['groq cred_copy_groq same', 'groq cred_devchain_groq same *']);
      await none();

      expect(fake.logins()).toEqual(['groq cred_copy_groq same *']);
    });

    it('keeps a token that was renewed after an import that did not finish', async () => {
      own('anthropic');
      writeFileSync(OPENCODE_PATH(), JSON.stringify(AUTH_FILE));
      fake.stopAt = 4;
      await host.onModuleInit();
      expect(fake.logins()).toContain('anthropic cred_devchain_anthropic r');
      fake.renew('cred_devchain_anthropic', { ...oauth('renewed'), methodID: 'oauth' });
      fake.stopAt = Infinity;

      await host.onModuleInit();

      expect(fake.logins()).toContain('anthropic cred_devchain_anthropic renewed *');
      expect(existsSync(OPENCODE_PATH())).toBe(false);
    });

    describe('after an update from OpenCode 1 while DevChain runs', () => {
      const OLD = { anthropic: oauth('old'), groq: { type: 'api', key: 'k' } };
      const renewed = { ...oauth('renewed'), methodID: 'oauth' };

      it.each([
        ['another provider', { openai: oauth('new') }, ['openai cred_devchain_openai new *']],
        [
          'the same provider',
          { anthropic: oauth('new') },
          ['anthropic cred_devchain_anthropic new *'],
        ],
      ])(
        'Change logins to %s removes the old DevChain logins',
        async (_name, entries, expected) => {
          await updatedWhileRunning(OLD);
          own('xai');
          fake.renew('cred_copy_anthropic', renewed);

          await change(entries);
          expect(fake.logins()).toEqual([...expected, 'xai cred_own_xai own *']);
          await none();

          expect(fake.logins()).toEqual(['xai cred_own_xai own *']);
        },
      );

      it('None removes the old DevChain logins and reports it', async () => {
        await updatedWhileRunning(OLD);
        own('xai');

        const { removed } = await none();

        expect(removed.files).toEqual([OPENCODE_PATH()]);
        expect(fake.logins()).toEqual(['xai cred_own_xai own *']);
        expect(existsSync(OPENCODE_PATH())).toBe(false);
      });

      it('reports the logins of the waiting auth.json with their renewed tokens', async () => {
        await updatedWhileRunning(OLD);
        const first = await reported(0);
        expect(first?.entries).toEqual(OLD);

        fake.renew('cred_copy_anthropic', renewed);

        expect((await reported(first!.mtime))?.entries).toEqual({
          ...OLD,
          anthropic: oauth('renewed'),
        });
      });

      it.each(['runs on', 'starts again'])(
        'reports a renewed token to a home that read the file on OpenCode 1: DevChain %s',
        async (how) => {
          newFake();
          opencodeVersion = '1.18.32';
          writeFileSync(OPENCODE_PATH(), JSON.stringify(OLD));
          const { mtime } = (await reported(0))!;
          await new Promise((resolve) => setTimeout(resolve, 5));

          opencodeVersion = 'opencode v2.0.31';
          await someoneRunsOpencode();
          fake.renew('cred_copy_anthropic', renewed);
          const restarted = new ProviderAuthWatcherService();
          if (how === 'starts again') newHost(restarted);

          try {
            const now = await reported(mtime);
            expect(now?.entries).toEqual({ ...OLD, anthropic: oauth('renewed') });
            expect(await reported(now!.mtime)).toBeUndefined();
          } finally {
            restarted.onModuleDestroy();
          }
        },
      );

      it.each(['https://example.com', 'https://example.com/'])(
        'finds the copy of a wellknown login: %s',
        async (url) => {
          const entries = { [url]: { type: 'wellknown', key: 'ENV_NAME', token: 't' } };
          const copy = 'https://example.com cred_copy_https://example.com t *';
          for (const act of [none, () => change({ openai: oauth('new') })]) {
            await updatedWhileRunning(entries);
            expect(fake.logins()).toEqual([copy]);
            await act();
            expect(fake.logins()).not.toContain(copy);
          }

          await updatedWhileRunning(entries);
          await host.onModuleInit();
          expect(fake.logins()).toEqual([
            'https://example.com cred_devchain_https://example.com t *',
          ]);
          await none();
          expect(fake.logins()).toEqual([]);
        },
      );

      it.each([
        [
          'a change to the same provider',
          () => change({ azure: { type: 'api', key: 'new' } }),
          ['azure cred_devchain_azure new *', 'azure cred_own_azure mine'],
        ],
        [
          'a change to another provider',
          () => change({ openai: oauth('new') }),
          ['azure cred_own_azure mine *', 'openai cred_devchain_openai new *'],
        ],
        ['None', () => none(), ['azure cred_own_azure mine *']],
        [
          'a host start',
          () => host.onModuleInit(),
          ['azure cred_devchain_azure dc', 'azure cred_own_azure mine *'],
        ],
      ])('keeps an own key that has the label of a copy: %s', async (_name, act, expected) => {
        await updatedWhileRunning({ azure: { type: 'api', key: 'dc' } });
        fake.signIn({
          id: 'cred_own_azure',
          integrationID: 'azure',
          label: 'API key',
          value: { type: 'key', key: 'mine' },
        });

        await act();

        expect(fake.logins()).toEqual(expected);
      });

      it.each([
        ['auth.json', OPENCODE_PATH],
        ['its folder', DATA_DIR],
      ])('refuses a change and None before any write when %s is a link', async (_name, link) => {
        await updatedWhileRunning(OLD);
        fake.renew('cred_copy_anthropic', renewed);
        const target = join(root, 'moved');
        renameSync(link(), target);
        symlinkSync(target, link());
        const before = fake.logins();

        for (const act of [none, () => change({ openai: oauth('new') })]) {
          await expect(act()).rejects.toMatchObject({
            details: { reason: 'provider_auth_symlink' },
          });
        }
        // A start writes the renewed token first, so it stops too.
        await host.onModuleInit();

        expect(fake.commands.filter(({ args }) => args[1] !== 'export')).toEqual([]);
        expect(fake.logins()).toEqual(before);
        expect(readFileSync(OPENCODE_PATH(), 'utf8')).toBe(JSON.stringify(OLD));
      });

      it('takes no credential for a copy when OpenCode has other columns', async () => {
        await updatedWhileRunning(OLD);
        const db = new Database(join(DATA_DIR(), 'opencode.db'));
        db.exec('ALTER TABLE credential RENAME COLUMN label TO title');
        db.close();

        expect((await reported(0))?.entries).toEqual(OLD);
      });

      it('runs no import when OpenCode 2 knows none of the providers', async () => {
        await updatedWhileRunning({ 'my-custom': { type: 'api', key: 'c' } });

        await host.onModuleInit();

        expect(fake.commands.map(({ args }) => args[1])).toEqual(['export', 'logout']);
        expect(fake.logins()).toEqual(['my-custom cred_copy_my-custom c *']);
        expect(existsSync(OPENCODE_PATH())).toBe(false);
      });

      it('keeps the renewed token and the choice of the user at the next start', async () => {
        await updatedWhileRunning(OLD);
        fake.renew('cred_copy_anthropic', renewed);
        own('groq', { type: 'key', key: 'own' });

        await host.onModuleInit();

        expect(fake.logins()).toEqual([
          'anthropic cred_devchain_anthropic renewed *',
          'groq cred_devchain_groq k',
          'groq cred_own_groq own *',
        ]);
        expect(existsSync(OPENCODE_PATH())).toBe(false);
      });

      it('leaves a login whose provider OpenCode 2 does not know, and replaces the others', async () => {
        const custom = { 'my-custom': { type: 'api', key: 'c' } };
        await updatedWhileRunning({ ...OLD, ...custom });

        await host.onModuleInit();
        expect(fake.logins()).toEqual([
          'anthropic cred_devchain_anthropic old *',
          'groq cred_devchain_groq k *',
          'my-custom cred_copy_my-custom c *',
        ]);
        await change({ openai: oauth('new') });

        expect(fake.logins()).toEqual([
          'my-custom cred_copy_my-custom c *',
          'openai cred_devchain_openai new *',
        ]);
      });

      it.each([
        ['Change logins', () => change({ openai: oauth('new') }), 5],
        ['a host start', () => host.onModuleInit(), 4],
      ])('loses no login when DevChain stops at any command of %s', async (name, act, commands) => {
        const old = [
          'anthropic cred_devchain_anthropic renewed *',
          'groq cred_devchain_groq k *',
          'openai cred_own_openai own *',
        ];
        const changed = ['openai cred_devchain_openai new *', 'openai cred_own_openai own'];
        for (let stopAt = 1; stopAt <= commands; stopAt += 1) {
          await updatedWhileRunning(OLD);
          fake.renew('cred_copy_anthropic', renewed);
          own('openai');
          fake.stopAt = stopAt;
          await act().catch(() => undefined);
          expect(fake.commands).toHaveLength(stopAt - 1);
          fake.stopAt = Infinity;

          await host.onModuleInit();

          expect(existsSync(OPENCODE_PATH())).toBe(false);
          expect(name === 'Change logins' ? [old, changed] : [old]).toContainEqual(fake.logins());
          await change({ openai: oauth('new') });
          expect(fake.logins()).toEqual(changed);
        }
      });
    });

    it('fails the login check until the delivered login is imported', async () => {
      own('anthropic');
      writeFileSync(OPENCODE_PATH(), JSON.stringify(AUTH_FILE));
      fake.failing = 'import';
      await host.onModuleInit();
      await expect(host.verify('opencode', ['anthropic'])).resolves.toEqual({
        ok: false,
        summary: '',
        hint: 'DevChain could not import the OpenCode logins.',
      });

      fake.failing = null;

      await expect(host.verify('opencode', ['anthropic'])).resolves.toMatchObject({ ok: true });
      expect(fake.logins()).toContain('anthropic cred_devchain_anthropic r *');
    });

    it('leaves the OpenCode credentials alone when apply carries only a Claude login', async () => {
      writeFileSync(OPENCODE_PATH(), JSON.stringify(AUTH_FILE));

      await host.apply({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-new' }, files: [] });

      expect(fake.commands).toEqual([]);
      expect(existsSync(OPENCODE_PATH())).toBe(true);
    });

    it('logs out only the DevChain credentials when the OpenCode login is removed', async () => {
      const result = await host.apply({
        env: {},
        files: [],
        remove: { envKeys: [], files: [OPENCODE_PATH()] },
      });

      expect(fake.commands.map((command) => command.args)).toEqual([
        ['auth', 'export', '--standalone'],
        ['auth', 'logout', 'openai', 'cred_devchain_openai', '--standalone'],
      ]);
      expect(result.removed.files).toEqual([OPENCODE_PATH()]);
    });

    it('keeps the written auth.json and runs no OpenCode command on a v1 host', async () => {
      opencodeVersion = '1.18.32';
      const content = JSON.stringify(AUTH_FILE);

      await host.apply({
        env: {},
        files: [
          {
            path: OPENCODE_PATH(),
            mode: '0600',
            contentBase64: Buffer.from(content).toString('base64'),
          },
        ],
      });

      expect(fake.commands).toEqual([]);
      expect(readFileSync(OPENCODE_PATH(), 'utf8')).toBe(content);
    });
  });

  describe('families report', () => {
    const CODEX_REFRESHED = '{"tokens":{"refresh_token":"rotated"}}';

    function writeCodexAuth(content: string): number {
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'auth.json'), content, { mode: 0o600 });
      return statSync(join(home, '.codex', 'auth.json')).mtimeMs;
    }

    it('serves a changed family file with content and filters by since', async () => {
      const mtime = writeCodexAuth(CODEX_REFRESHED);

      const changed = await service.families(0);
      expect(changed).toEqual([
        {
          provider: 'codex',
          files: [
            {
              path: '.codex/auth.json',
              contentBase64: Buffer.from(CODEX_REFRESHED, 'utf8').toString('base64'),
              mtime,
            },
          ],
        },
      ]);

      // Nothing newer than the reported mtime: the cheap empty answer.
      await expect(service.families(mtime)).resolves.toEqual([]);
    });

    it('picks up a refresh that happens after a first report', async () => {
      writeCodexAuth(CODEX_REFRESHED);
      const [first] = await service.families(0);

      const refreshed = '{"tokens":{"refresh_token":"rotated-again"}}';
      writeCodexAuth(refreshed);
      // ext filesystems stamp back-to-back writes with the same coarse mtime;
      // force the refresh to be strictly newer than the reported one.
      const codexAuth = join(home, '.codex', 'auth.json');
      utimesSync(codexAuth, new Date(first.files[0].mtime + 5), new Date(first.files[0].mtime + 5));
      const [second] = await service.families(first.files[0].mtime);

      expect(Buffer.from(second.files[0].contentBase64, 'base64').toString('utf8')).toBe(refreshed);
    });

    describe('on OpenCode 2', () => {
      const credential = (refresh: string) =>
        JSON.stringify({ type: 'oauth', methodID: 'oauth', refresh, access: 'a', expires: 1 });
      let db: Database.Database;

      beforeEach(() => {
        opencodeVersion = 'opencode v2.0.31';
        mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true });
        db = new Database(join(home, '.local', 'share', 'opencode', 'opencode.db'));
        db.pragma('journal_mode = WAL');
        db.exec(`CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
          value text NOT NULL, connector_id text, method_id text, active integer,
          time_created integer NOT NULL, time_updated integer NOT NULL);
          CREATE TABLE session_message (id text PRIMARY KEY, data text)`);
        const insert = db.prepare(
          'INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 1, ?)',
        );
        insert.run('cred_devchain_anthropic', 'anthropic', 'DevChain', credential('r1'), 1000);
        insert.run('cred_users_own', 'xai', 'Mine', credential('user'), 5000);
      });

      afterEach(() => db.close());

      const reportedAuthFile = (report: { files: Array<{ contentBase64: string }> }) =>
        JSON.parse(Buffer.from(report.files[0].contentBase64, 'base64').toString('utf8'));

      it('reports a refreshed DevChain credential once, as auth.json, at its time_updated', async () => {
        const [first] = await service.families(0);
        expect(first.files[0]).toMatchObject({
          path: '.local/share/opencode/auth.json',
          mtime: 1000,
        });
        expect(reportedAuthFile(first)).toEqual({
          anthropic: { type: 'oauth', refresh: 'r1', access: 'a', expires: 1 },
        });
        await expect(service.families(1000)).resolves.toEqual([]);

        db.prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?').run(
          credential('r2'),
          2000,
          'cred_devchain_anthropic',
        );
        const changed = await service.families(1000);

        expect(changed).toHaveLength(1);
        expect(changed[0].files[0].mtime).toBe(2000);
        expect(reportedAuthFile(changed[0]).anthropic.refresh).toBe('r2');
      });

      it('reports nothing new for DB writes that leave the DevChain logins unchanged', async () => {
        const [first] = await service.families(0);

        db.prepare('INSERT INTO session_message VALUES (?, ?)').run('msg_1', '{}');
        db.prepare('UPDATE credential SET label = ?, time_updated = ? WHERE id = ?').run(
          'Renamed',
          3000,
          'cred_devchain_anthropic',
        );

        await expect(service.families(first.files[0].mtime)).resolves.toEqual([]);
      });
    });

    it('reports nothing when no family file exists', async () => {
      await expect(service.families(0)).resolves.toEqual([]);
    });
  });
});
