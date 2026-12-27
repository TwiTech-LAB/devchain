import { execFile, execFileSync, type ExecFileSyncOptions } from 'child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { HooksConfigService } from './hooks-config.service';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { CopilotHooksConfigService } from './copilot-hooks-config.service';
import { HookEventSchema } from '../dtos/hook-event.dto';
import { SESSION_START_SOURCE_ENV } from '../../providers/adapters/capabilities/hook.capability';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  }),
}));

// Redirect os.homedir() to an isolated temp dir — NEVER touch the real ~/.copilot.
// A Proxy keeps every real os property/getter intact and overrides only homedir.
let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return new Proxy(actual, {
    get(target, prop) {
      if (prop === 'homedir') return () => mockHome;
      return target[prop];
    },
  });
});

/**
 * Runs the relay with the hook JSON on stdin. A guard path exits before it reads stdin, so the
 * write can fail with EPIPE; that is still a clean run when the relay exited 0.
 */
function execRelay(args: string[], options: ExecFileSyncOptions): void {
  try {
    execFileSync('bash', args, options);
  } catch (err) {
    const { code, status } = err as NodeJS.ErrnoException & { status?: number | null };
    if (code === 'EPIPE' && status === 0) return;
    throw err;
  }
}

describe('CopilotHooksConfigService', () => {
  let service: CopilotHooksConfigService;
  let fakeHome: string;

  beforeEach(async () => {
    service = new CopilotHooksConfigService();
    fakeHome = await mkdtemp(join(tmpdir(), 'copilot-hooks-home-'));
    mockHome = fakeHome;
  });

  afterEach(async () => {
    await rm(fakeHome, { recursive: true, force: true });
  });

  const hooksDir = () => join(fakeHome, '.copilot', 'hooks');
  const relayPath = () => join(hooksDir(), 'devchain-relay.sh');
  const configPath = () => join(hooksDir(), 'devchain.json');

  describe('ensureHooksConfig — file materialization', () => {
    it('writes an executable relay script at ~/.copilot/hooks/devchain-relay.sh', async () => {
      await service.ensureHooksConfig('/some/project');

      const script = await readFile(relayPath(), 'utf-8');
      expect(script).toContain('#!/bin/bash');
      expect(script).toContain('DEVCHAIN_API_URL');
      expect(script).toContain('curl');
      expect(script).toContain('/api/hooks/events');

      const mode = (await stat(relayPath())).mode & 0o777;
      expect(mode & 0o111).toBeTruthy(); // executable bits set
    });

    it('writes a copilot-shaped hook config (version + bash + timeoutSec, PascalCase keys)', async () => {
      await service.ensureHooksConfig('/some/project');

      const config = JSON.parse(await readFile(configPath(), 'utf-8'));
      expect(config.version).toBe(1);

      // Copilot schema differs from Claude: `bash` (not `command`) + `timeoutSec`.
      expect(config.hooks.SessionStart).toHaveLength(1);
      expect(config.hooks.SessionStart[0].type).toBe('command');
      expect(config.hooks.SessionStart[0].timeoutSec).toBe(10);
      expect(config.hooks.SessionStart[0]).not.toHaveProperty('command');
      expect(config.hooks.SessionStart[0]).not.toHaveProperty('timeout');

      expect(config.hooks.Stop).toHaveLength(1);
      expect(config.hooks.Stop[0].type).toBe('command');
      expect(config.hooks.Stop[0].timeoutSec).toBe(10);
    });

    it('passes the PascalCase event name as the relay arg, with the path quoted', async () => {
      await service.ensureHooksConfig('/some/project');

      const config = JSON.parse(await readFile(configPath(), 'utf-8'));
      const quoted = `"${relayPath()}"`;
      expect(config.hooks.SessionStart[0].bash).toBe(`${quoted} SessionStart`);
      expect(config.hooks.Stop[0].bash).toBe(`${quoted} Stop`);
    });

    it('replaces older files and keeps both files byte-stable on subsequent launches', async () => {
      await mkdir(hooksDir(), { recursive: true });
      await writeFile(relayPath(), '#!/bin/bash\nexit 0\n');
      await writeFile(configPath(), '{}');
      const files = () =>
        Promise.all([readFile(relayPath(), 'utf8'), readFile(configPath(), 'utf8')]);
      await service.ensureHooksConfig('/p');
      const first = await files();
      expect(first[0]).toContain('DEVCHAIN_HOOK_PROVIDER');
      await service.ensureHooksConfig('/p');
      expect(await files()).toEqual(first);
      expect((await readdir(hooksDir())).sort()).toEqual(['devchain-relay.sh', 'devchain.json']);

      const config = JSON.parse(await readFile(configPath(), 'utf-8'));
      expect(config.hooks.SessionStart).toHaveLength(1);
      expect(config.hooks.Stop).toHaveLength(1);
    });

    it('never throws — a write failure is swallowed (non-fatal)', async () => {
      // Force homedir() to a path that cannot be created (a file, not a dir).
      mockHome = '/dev/null';
      await expect(service.ensureHooksConfig('/p')).resolves.toBeUndefined();
    });
  });

  const DEVCHAIN_ENV = {
    DEVCHAIN_HOOK_PROVIDER: 'copilot',
    DEVCHAIN_API_URL: 'http://localhost:9999',
    DEVCHAIN_TMUX_SESSION_NAME: 'devchain-test',
    DEVCHAIN_PROJECT_ID: '11111111-1111-1111-1111-111111111111',
    DEVCHAIN_AGENT_ID: '22222222-2222-2222-2222-222222222222',
    DEVCHAIN_SESSION_ID: '33333333-3333-3333-3333-333333333333',
  };

  // The installed scripts and a loopback listener exercise the actual HTTP boundary.
  it.each(['SessionStart', 'Stop'])(
    'only posts the main Copilot %s to the hook API',
    async (event) => {
      await service.ensureHooksConfig(fakeHome);
      await new HooksConfigService(join(fakeHome, 'claude-hooks')).ensureHooksConfig(fakeHome);
      const received: string[] = [];
      const server = createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          received.push(body);
          res.end('{}');
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing local port');
        const env = {
          ...DEVCHAIN_ENV,
          HOME: fakeHome,
          PATH: process.env.PATH,
          DEVCHAIN_API_URL: `http://127.0.0.1:${address.port}`,
        };
        // Copilot CLI 1.0.129 lifecycle fields, with sanitized IDs and paths.
        const payload = {
          hook_event_name: event,
          session_id: 'cp-main',
          cwd: '/work',
          timestamp: '2026-12-25T23:08:06.248Z',
          ...(event === 'Stop'
            ? {
                transcript_path: '/work/events.jsonl',
                stop_reason: 'end_turn',
                stop_hook_active: false,
              }
            : { source: 'new', initial_prompt: 'FORM_1' }),
        };
        async function run(script: string, provider: string | undefined, input: object) {
          const output = await promisify(execFile)(
            'bash',
            ['-c', 'exec "$1" "$2" <<< "$3"', 'relay', script, event, JSON.stringify(input)],
            { env: { ...env, DEVCHAIN_HOOK_PROVIDER: provider } },
          );
          expect(output).toMatchObject({ stdout: '', stderr: '' });
        }
        await run(relayPath(), 'copilot', {
          ...payload,
          agent_id: 'child',
          session_id: 'cp-child',
        });
        await run(relayPath(), undefined, payload);
        await run(relayPath(), 'claude', payload);
        await run(join(fakeHome, '.claude', 'hooks', 'devchain-relay.sh'), 'copilot', payload);
        expect(received).toEqual([]);
        await run(relayPath(), 'copilot', payload);
        await run(relayPath(), 'copilot', { ...payload, agent_id: '' });
        expect(received.map((body) => HookEventSchema.parse(JSON.parse(body)))).toMatchObject(
          Array(2).fill({
            hookEventName: event,
            providerName: 'copilot',
            providerSessionId: 'cp-main',
          }),
        );
      } finally {
        server.close();
        await once(server, 'close');
      }
    },
  );

  describe('relay script — blast-radius guard + snake_case→DTO normalization', () => {
    /**
     * Materialize the real relay, then run it through bash with a stubbed `curl`
     * (captures the POST body) and a mock copilot hook payload on stdin. Returns
     * `undefined` (no POST captured) when the relay no-ops, or the parsed payload.
     * Returns `null` when jq/bash is unavailable on the host.
     */
    function runRelay(
      eventArg: string,
      hookJson: unknown,
      env: Record<string, string>,
    ): Record<string, unknown> | null | undefined {
      let bashOk = true;
      try {
        execFileSync('bash', ['-c', 'command -v jq >/dev/null && command -v bash >/dev/null']);
      } catch {
        bashOk = false;
      }
      if (!bashOk) return null;

      const binDir = join(fakeHome, 'fakebin');
      const captureFile = join(fakeHome, 'captured-payload.json');

      const fakeCurl = `#!/bin/bash
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then shift; out="$1"; fi
  shift
done
printf '%s' "$out" > "${captureFile}"
exit 0
`;
      execFileSync('mkdir', ['-p', binDir]);
      execFileSync('rm', ['-f', captureFile]);
      execFileSync('bash', [
        '-c',
        `cat > "${join(binDir, 'curl')}" <<'EOF'\n${fakeCurl}EOF\nchmod +x "${join(binDir, 'curl')}"`,
      ]);

      // Strip any inherited DEVCHAIN_* vars (this test harness itself runs inside a
      // devchain session) so each case fully controls the blast-radius guard inputs.
      const baseEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k.startsWith('DEVCHAIN_') || v === undefined) continue;
        baseEnv[k] = v;
      }

      // Never let a subprocess failure propagate as a (circular) ExecException —
      // the relay is fail-open (exit 0) anyway, so a throw here is a test bug.
      try {
        execRelay([relayPath(), eventArg], {
          input: JSON.stringify(hookJson),
          env: { ...baseEnv, PATH: `${binDir}:${process.env.PATH ?? ''}`, ...env },
        });
      } catch (err) {
        throw new Error(`relay subprocess failed: ${(err as Error).message}`);
      }

      const raw = execFileSync('bash', ['-c', `cat "${captureFile}" 2>/dev/null || true`])
        .toString()
        .trim();
      if (raw.length === 0) return undefined;
      return JSON.parse(raw) as Record<string, unknown>;
    }

    it('NO-OPS (no POST) when DEVCHAIN_API_URL is absent — blast-radius guard', async () => {
      await service.ensureHooksConfig('/p');
      const result = runRelay(
        'SessionStart',
        { session_id: 'cp-1', source: 'new' },
        {
          DEVCHAIN_HOOK_PROVIDER: 'copilot',
          DEVCHAIN_SESSION_ID: '33333333-3333-3333-3333-333333333333',
        }, // no API URL
      );
      if (result === null) return; // jq/bash unavailable
      expect(result).toBeUndefined();
    });

    it('NO-OPS (no POST) when DEVCHAIN_SESSION_ID is absent — blast-radius guard', async () => {
      await service.ensureHooksConfig('/p');
      const result = runRelay(
        'SessionStart',
        { session_id: 'cp-1', source: 'new' },
        {
          DEVCHAIN_HOOK_PROVIDER: 'copilot',
          DEVCHAIN_API_URL: 'http://localhost:9999',
          DEVCHAIN_TMUX_SESSION_NAME: 'x',
        }, // no SESSION_ID
      );
      if (result === null) return;
      expect(result).toBeUndefined();
    });

    it('normalizes a SessionStart payload (session_id→providerSessionId, providerName=copilot)', async () => {
      await service.ensureHooksConfig('/p');
      const payload = runRelay(
        'SessionStart',
        { session_id: 'cp-session-1', source: 'new', model: 'claude-sonnet-4.5' },
        DEVCHAIN_ENV,
      );
      if (payload === null || payload === undefined) return;

      expect(payload.hookEventName).toBe('SessionStart');
      expect(payload.providerName).toBe('copilot');
      expect(payload.providerSessionId).toBe('cp-session-1');
      expect(payload.source).toBe('new');
      expect(payload.model).toBe('claude-sonnet-4.5');
      expect(payload.sessionId).toBe('33333333-3333-3333-3333-333333333333');
      expect(payload.projectId).toBe('11111111-1111-1111-1111-111111111111');
      expect(payload.tmuxSessionName).toBe('devchain-test');
      // Stop-only field absent on SessionStart (kept strict-clean).
      expect('stopReason' in payload).toBe(false);
      // End-to-end: the normalized payload satisfies the real P3-2 DTO (.strict()).
      expect(() => HookEventSchema.parse(payload)).not.toThrow();
    });

    it('defaults a missing SessionStart source to "startup" (DTO requires it)', async () => {
      await service.ensureHooksConfig('/p');
      const payload = runRelay('SessionStart', { session_id: 'cp-1' }, DEVCHAIN_ENV);
      if (payload === null || payload === undefined) return;
      expect(payload.source).toBe('startup');
    });

    // Execute the generated relay to verify the source that reaches the hook API.
    it.each([
      [undefined, 'resume', 'resume'],
      ['fork', 'resume', 'fork'],
      ['fork', 'startup', 'startup'],
    ])(
      'relays SessionStart with marker %s and source %s as %s',
      async (marker, source, expected) => {
        await service.ensureHooksConfig('/p');
        const payload = runRelay(
          'SessionStart',
          { session_id: 'cp-1', source },
          { ...DEVCHAIN_ENV, ...(marker && { [SESSION_START_SOURCE_ENV]: marker }) },
        );
        if (payload === null) return;
        expect(HookEventSchema.parse(payload)).toMatchObject({ source: expected });
      },
    );

    it('normalizes a Stop payload (transcript_path→transcriptPath, stop_reason→stopReason)', async () => {
      await service.ensureHooksConfig('/p');
      const payload = runRelay(
        'Stop',
        { session_id: 'cp-2', transcript_path: '/t/x.jsonl', stop_reason: 'end_turn' },
        DEVCHAIN_ENV,
      );
      if (payload === null || payload === undefined) return;

      expect(payload.hookEventName).toBe('Stop');
      expect(payload.providerName).toBe('copilot');
      expect(payload.providerSessionId).toBe('cp-2');
      expect(payload.transcriptPath).toBe('/t/x.jsonl');
      expect(payload.stopReason).toBe('end_turn');
      // SessionStart-only field absent on Stop (kept strict-clean).
      expect('source' in payload).toBe(false);
      // End-to-end: the normalized payload satisfies the real P3-2 DTO (.strict()).
      expect(() => HookEventSchema.parse(payload)).not.toThrow();
    });

    it('NO-OPS for an unrecognized event arg', async () => {
      await service.ensureHooksConfig('/p');
      const result = runRelay('NotAHook', { session_id: 'cp-1' }, DEVCHAIN_ENV);
      if (result === null) return;
      expect(result).toBeUndefined();
    });
  });

  describe('relay script — fail-open hardening (Code Review)', () => {
    // Host must have jq+bash for these to be meaningful (the relay strips jq via a
    // restricted PATH, so the HOST needs jq to prove the contrast). Skip otherwise.
    function hostHasTools(): boolean {
      try {
        execFileSync('bash', ['-c', 'command -v jq >/dev/null && command -v curl >/dev/null']);
        return true;
      } catch {
        return false;
      }
    }

    /**
     * Materialize + run the real relay with RAW stdin (so we can feed malformed
     * JSON) and a controllable PATH (so we can hide jq). The relay is fail-open, so
     * a NON-ZERO exit is the bug we're guarding against — re-thrown as a clean
     * (non-circular) error to fail the test. Returns whether a POST was captured.
     */
    function runRaw(
      eventArg: string,
      rawStdin: string,
      opts: { stripJq?: boolean } = {},
    ): { posted: boolean } {
      const binDir = join(fakeHome, 'failopen-bin');
      const captureFile = join(fakeHome, 'failopen-captured.json');
      execFileSync('mkdir', ['-p', binDir]);
      execFileSync('rm', ['-f', captureFile]);

      const fakeCurl = `#!/bin/bash
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then shift; out="$1"; fi
  shift
done
printf '%s' "$out" > "${captureFile}"
exit 0
`;
      execFileSync('bash', [
        '-c',
        `cat > "${join(binDir, 'curl')}" <<'EOF'\n${fakeCurl}EOF\nchmod +x "${join(binDir, 'curl')}"`,
      ]);

      // Symlink bash into the restricted dir so execFileSync can still resolve the
      // interpreter when PATH is narrowed to ONLY this dir (the stripJq case);
      // otherwise the relay can't be spawned at all (ENOENT) and we'd never reach
      // the in-script `command -v jq` guard we're trying to exercise.
      execFileSync('bash', ['-c', `ln -sf "$(command -v bash)" "${join(binDir, 'bash')}"`]);

      const baseEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k.startsWith('DEVCHAIN_') || v === undefined) continue;
        baseEnv[k] = v;
      }

      // stripJq → PATH is ONLY the fake-curl dir, so `command -v jq` fails and the
      // relay must no-op at the tooling guard. Otherwise jq resolves normally.
      const PATH = opts.stripJq ? binDir : `${binDir}:${process.env.PATH ?? ''}`;

      try {
        execRelay([relayPath(), eventArg], {
          input: rawStdin,
          env: { ...baseEnv, PATH, ...DEVCHAIN_ENV },
        });
      } catch (err) {
        throw new Error(`relay was NOT fail-open (non-zero exit): ${(err as Error).message}`);
      }

      const raw = execFileSync('bash', ['-c', `cat "${captureFile}" 2>/dev/null || true`])
        .toString()
        .trim();
      return { posted: raw.length > 0 };
    }

    it('exits 0 and does NOT POST on malformed stdin JSON', async () => {
      if (!hostHasTools()) return;
      await service.ensureHooksConfig('/p');
      const { posted } = runRaw('SessionStart', '{ this is : not valid json ]');
      expect(posted).toBe(false);
    });

    it('exits 0 and does NOT POST when jq is unavailable (restricted PATH)', async () => {
      if (!hostHasTools()) return;
      await service.ensureHooksConfig('/p');
      const { posted } = runRaw(
        'SessionStart',
        JSON.stringify({ session_id: 'cp-1', source: 'new' }),
        { stripJq: true },
      );
      expect(posted).toBe(false);
    });

    it('still POSTs for a well-formed payload (fail-open guards did not over-block)', async () => {
      if (!hostHasTools()) return;
      await service.ensureHooksConfig('/p');
      const { posted } = runRaw(
        'SessionStart',
        JSON.stringify({ session_id: 'cp-ok', source: 'new' }),
      );
      expect(posted).toBe(true);
    });
  });
});
