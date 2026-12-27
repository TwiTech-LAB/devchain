import { mkdtemp, readFile, rm, writeFile, stat, mkdir } from 'fs/promises';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { HooksConfigService } from './hooks-config.service';
import { HookEventSchema } from '../dtos/hook-event.dto';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  }),
}));

describe('HooksConfigService', () => {
  let service: HooksConfigService;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'hooks-config-test-'));
    service = new HooksConfigService(join(tempDir, 'data', 'claude-hooks'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('ensureHooksConfig', () => {
    it('should create settings and relay script when no .claude directory exists', async () => {
      await service.ensureHooksConfig(tempDir);

      // Verify relay script exists
      const scriptPath = join(tempDir, '.claude', 'hooks', 'devchain-relay.sh');
      const scriptContent = await readFile(scriptPath, 'utf-8');
      expect(scriptContent).toContain('#!/bin/bash');
      expect(scriptContent).toContain('DEVCHAIN_API_URL');
      expect(scriptContent).toContain('curl');

      // Verify script is executable
      const scriptStat = await stat(scriptPath);
      const mode = scriptStat.mode & 0o777;
      expect(mode & 0o111).toBeTruthy(); // executable bits set

      // Verify settings file exists and has hooks config
      const settingsPath = join(tempDir, '.claude', 'settings.local.json');
      const settingsContent = JSON.parse(await readFile(settingsPath, 'utf-8'));
      expect(settingsContent.hooks).toBeDefined();
      expect(settingsContent.hooks.SessionStart).toBeInstanceOf(Array);
      expect(settingsContent.hooks.SessionStart).toHaveLength(1);

      // PreToolUse + PostToolUse matcher groups for AskUserQuestion
      expect(settingsContent.hooks.PreToolUse).toHaveLength(1);
      expect(settingsContent.hooks.PreToolUse[0].matcher).toBe('AskUserQuestion');
      expect(settingsContent.hooks.PreToolUse[0].hooks[0].command).toContain('devchain-relay.sh');
      expect(settingsContent.hooks.PostToolUse).toHaveLength(1);
      expect(settingsContent.hooks.PostToolUse[0].matcher).toBe('AskUserQuestion');
      expect(settingsContent.hooks.PostToolUse[0].hooks[0].command).toContain('devchain-relay.sh');
    });

    it('should preserve existing permissions and user keys during merge', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });

      const existingSettings = {
        permissions: { allow: ['mcp__devchain'], deny: [], ask: [] },
        customKey: 'user-value',
      };
      await writeFile(
        join(settingsDir, 'settings.local.json'),
        JSON.stringify(existingSettings, null, 2),
      );

      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      expect(settings.permissions).toEqual({ allow: ['mcp__devchain'], deny: [], ask: [] });
      expect(settings.customKey).toBe('user-value');
      expect(settings.hooks.SessionStart).toHaveLength(1);
    });

    it('should preserve existing user hooks and add DevChain entry', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });

      const existingSettings = {
        hooks: {
          SessionStart: [
            {
              matcher: 'startup',
              hooks: [{ type: 'command', command: '/user/custom-hook.sh' }],
            },
          ],
        },
      };
      await writeFile(
        join(settingsDir, 'settings.local.json'),
        JSON.stringify(existingSettings, null, 2),
      );

      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      // User hook preserved + DevChain hook added
      expect(settings.hooks.SessionStart).toHaveLength(2);
      const userHook = settings.hooks.SessionStart[0];
      expect(userHook.hooks[0].command).toBe('/user/custom-hook.sh');
      const devchainHook = settings.hooks.SessionStart[1];
      expect(devchainHook.hooks[0].command).toContain('devchain-relay.sh');
    });

    it.each([
      ['invalid JSON', '{"permissions": {"deny": ["Bash(rm:*)"]},}\n'],
      ['a root that is not an object', '["Bash(rm:*)"]\n'],
      ['hooks that are not an object', '{"hooks": ["/user/hook.sh"]}\n'],
      ['an event that is not a list', '{"hooks": {"Stop": {"command": "/user/notify.sh"}}}\n'],
    ])('leaves a settings file with %s unchanged', async (_shape, content) => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });
      await writeFile(join(settingsDir, 'settings.local.json'), content);

      await service.ensureHooksConfig(tempDir);

      expect(await readFile(join(settingsDir, 'settings.local.json'), 'utf-8')).toBe(content);
    });

    it('updates the relay entry of a project that moved, and adds no second one', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });
      const oldRelay = '"/old/place/my project/.claude/hooks/devchain-relay.sh"';
      await writeFile(
        join(settingsDir, 'settings.local.json'),
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: oldRelay }] }] } }),
      );

      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      expect(settings.hooks.Stop).toEqual([
        {
          hooks: [
            {
              type: 'command',
              command: `"${join(settingsDir, 'hooks', 'devchain-relay.sh')}"`,
              timeout: 2,
            },
          ],
        },
      ]);
    });

    it('starts a blank settings file empty', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });
      await writeFile(join(settingsDir, 'settings.local.json'), '  \n');

      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      expect(settings.hooks.SessionStart).toHaveLength(1);
    });

    it('keeps the user commands in its own hook group', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });
      const relayCmd = `"${join(settingsDir, 'hooks', 'devchain-relay.sh')}"`;
      await writeFile(
        join(settingsDir, 'settings.local.json'),
        JSON.stringify({
          hooks: {
            Stop: [
              {
                hooks: [
                  { type: 'command', command: relayCmd, timeout: 10 },
                  { type: 'command', command: '/user/notify.sh' },
                  // Only mentions the relay script: the user's command, not DevChain's.
                  { type: 'command', command: '/usr/bin/logger "devchain-relay.sh finished"' },
                ],
              },
            ],
            PreToolUse: [
              {
                matcher: 'AskUserQuestion',
                hooks: [
                  { type: 'command', command: relayCmd, timeout: 10 },
                  { type: 'command', command: '/user/audit.sh', timeout: 5 },
                ],
              },
            ],
          },
        }),
      );

      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      expect(settings.hooks.Stop).toEqual([
        {
          hooks: [
            { type: 'command', command: relayCmd, timeout: 2 },
            { type: 'command', command: '/user/notify.sh' },
            { type: 'command', command: '/usr/bin/logger "devchain-relay.sh finished"' },
          ],
        },
      ]);
      expect(settings.hooks.PreToolUse).toEqual([
        {
          matcher: 'AskUserQuestion',
          hooks: [
            { type: 'command', command: relayCmd, timeout: 10 },
            { type: 'command', command: '/user/audit.sh', timeout: 5 },
          ],
        },
      ]);
    });

    it('should be idempotent — calling twice produces same result', async () => {
      await service.ensureHooksConfig(tempDir);
      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(tempDir, '.claude', 'settings.local.json'), 'utf-8'),
      );
      // One group per event and matcher.
      expect(settings.hooks.SessionStart).toHaveLength(1);
      expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
      expect(settings.hooks.Stop).toHaveLength(1);
      expect(settings.hooks.PreToolUse).toHaveLength(1);
      expect(settings.hooks.PostToolUse).toHaveLength(1);
      expect(settings.hooks.PermissionRequest).toHaveLength(2);
      expect(settings.hooks.SubagentStop).toHaveLength(1);
    });

    it('keeps user turn hooks and updates its own turn hook in place', async () => {
      const settingsDir = join(tempDir, '.claude');
      await mkdir(settingsDir, { recursive: true });
      const relayCmd = `"${join(settingsDir, 'hooks', 'devchain-relay.sh')}"`;
      await writeFile(
        join(settingsDir, 'settings.local.json'),
        JSON.stringify({
          hooks: {
            Stop: [
              { hooks: [{ type: 'command', command: '/user/notify.sh' }] },
              // An older DevChain install with the long relay timeout.
              { hooks: [{ type: 'command', command: relayCmd, timeout: 10 }] },
            ],
            UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/user/lint-prompt.sh' }] }],
            PermissionRequest: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: '/user/allow.sh' }] },
            ],
          },
        }),
      );

      await service.ensureHooksConfig(tempDir);
      await service.ensureHooksConfig(tempDir);

      const settings = JSON.parse(
        await readFile(join(settingsDir, 'settings.local.json'), 'utf-8'),
      );
      expect(settings.hooks.Stop).toEqual([
        { hooks: [{ type: 'command', command: '/user/notify.sh' }] },
        { hooks: [{ type: 'command', command: relayCmd, timeout: 2 }] },
      ]);
      expect(settings.hooks.UserPromptSubmit).toEqual([
        { hooks: [{ type: 'command', command: '/user/lint-prompt.sh' }] },
        { hooks: [{ type: 'command', command: relayCmd, timeout: 2 }] },
      ]);
      expect(settings.hooks.PermissionRequest).toEqual([
        { matcher: 'Bash', hooks: [{ type: 'command', command: '/user/allow.sh' }] },
        { hooks: [{ type: 'command', command: relayCmd, timeout: 2 }] },
        {
          matcher: 'AskUserQuestion',
          hooks: [
            {
              type: 'command',
              command: `"${join(tempDir, 'data', 'claude-hooks', 'devchain-question-answer.sh')}"`,
              timeout: 86400,
            },
          ],
        },
      ]);
    });

    it('fresh-install settings.local.json is byte-stable and Copilot-schema-free (Claude golden)', async () => {
      // Safety net for the P3 hook generalization: the Claude installer output
      // must be byte-for-byte unchanged — exact matcher groups + `command`/
      // `timeout` keys — with NO Copilot schema keys (`bash`/`timeoutSec`) and
      // no Copilot-only event keys leaking into the Claude config.
      await service.ensureHooksConfig(tempDir);
      const settings = JSON.parse(
        await readFile(join(tempDir, '.claude', 'settings.local.json'), 'utf-8'),
      );

      const relayCmd = `"${join(tempDir, '.claude', 'hooks', 'devchain-relay.sh')}"`;
      const expectDevchainEntry = (group: string, matcher?: string, timeout = 10) => {
        expect(settings.hooks[group]).toHaveLength(group === 'PermissionRequest' ? 2 : 1);
        const groupEntry = settings.hooks[group][0];
        if (matcher !== undefined) {
          expect(groupEntry.matcher).toBe(matcher);
        } else {
          expect(groupEntry).not.toHaveProperty('matcher');
        }
        expect(groupEntry.hooks).toHaveLength(1);
        const hook = groupEntry.hooks[0];
        expect(hook).toEqual({ type: 'command', command: relayCmd, timeout });
        // Copilot schema keys must NOT appear in the Claude config.
        expect(hook).not.toHaveProperty('bash');
        expect(hook).not.toHaveProperty('timeoutSec');
      };

      expectDevchainEntry('SessionStart');
      expectDevchainEntry('UserPromptSubmit', undefined, 2);
      expectDevchainEntry('Stop', undefined, 2);
      expectDevchainEntry('PreToolUse', 'AskUserQuestion');
      expectDevchainEntry('PostToolUse', 'AskUserQuestion');
      expectDevchainEntry('PermissionRequest', undefined, 2);
      expectDevchainEntry('SubagentStop', undefined, 2);
      // Exactly the Claude event groups — no Copilot-only keys.
      expect(Object.keys(settings.hooks).sort()).toEqual([
        'PermissionRequest',
        'PostToolUse',
        'PreToolUse',
        'SessionStart',
        'Stop',
        'SubagentStop',
        'UserPromptSubmit',
      ]);
    });

    it('generates a relay with the DEVCHAIN_HOOK_PROVIDER owning-provider guard', async () => {
      await service.ensureHooksConfig(tempDir);
      const script = await readFile(
        join(tempDir, '.claude', 'hooks', 'devchain-relay.sh'),
        'utf-8',
      );
      // Devin also runs the project's .claude hooks — the guard keeps this
      // relay quiet under a non-Claude launch while unset/==claude posts.
      expect(script).toContain('DEVCHAIN_HOOK_PROVIDER');
      expect(script).toMatch(/DEVCHAIN_HOOK_PROVIDER:-\?\}?"? != "claude"|!= "claude"/);
    });

    it('refreshRelayScriptIfPresent rewrites only when the relay exists', async () => {
      const scriptPath = join(tempDir, '.claude', 'hooks', 'devchain-relay.sh');
      // No relay → no file created, no error.
      await service.refreshRelayScriptIfPresent(tempDir);
      await expect(stat(scriptPath)).rejects.toThrow();
      // Existing relay → refreshed to current content (with the provider guard).
      await mkdir(join(tempDir, '.claude', 'hooks'), { recursive: true });
      await writeFile(scriptPath, '#!/bin/bash\necho stale\n');
      await service.refreshRelayScriptIfPresent(tempDir);
      const refreshed = await readFile(scriptPath, 'utf-8');
      expect(refreshed).toContain('DEVCHAIN_HOOK_PROVIDER');
      expect(refreshed).toContain('hook_event_name');
    });
  });

  describe('relay jq extraction (executed against mock hook JSON)', () => {
    let toolsAvailable = false;
    beforeAll(() => {
      try {
        execFileSync('bash', ['-c', 'command -v jq >/dev/null']);
        toolsAvailable = true;
      } catch {
        toolsAvailable = false;
      }
    });
    /**
     * Materializes the real relay script and runs it through bash with a stubbed
     * `curl` (captures the POST body) and a mock PreToolUse hook JSON on stdin.
     * Proves the jq pipeline extracts toolName/toolInput(object)/toolUseId.
     */
    async function runRelay(hookJson: unknown): Promise<Record<string, unknown> | null> {
      return (await runRelayTimed(hookJson))?.payload ?? null;
    }

    /** Runs the relay; `curlDelaySec` makes the stubbed POST slow, `elapsedMs` times the relay. */
    async function runRelayTimed(
      hookJson: unknown,
      {
        curlDelaySec = 0,
        fakeNsDate = false,
        sessionStartSource,
      }: { curlDelaySec?: number; fakeNsDate?: boolean; sessionStartSource?: 'fork' } = {},
    ): Promise<{ payload: Record<string, unknown>; elapsedMs: number; output: string } | null> {
      if (!toolsAvailable) return null;

      const scriptPath = join(tempDir, '.claude', 'hooks', 'devchain-relay.sh');
      const binDir = join(tempDir, 'fakebin');
      const captureFile = join(tempDir, 'captured-payload.json');

      // Fake curl: capture the value passed to -d into captureFile, exit 0.
      const fakeCurl = `#!/bin/bash
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then shift; out="$1"; fi
  shift
done
if [[ "$out" = "@-" ]]; then out="$(cat)"; fi
printf '%s' "$out" > "${captureFile}.tmp" && mv "${captureFile}.tmp" "${captureFile}"
sleep ${curlDelaySec}
exit 0
`;

      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, 'curl'), fakeCurl, { mode: 0o755 });

      if (fakeNsDate) {
        // Non-GNU date (e.g. uutils) emits untruncated 19-digit NANOSECONDS for
        // `+%s%3N`; `+%s` still returns real epoch seconds via the real date.
        const fakeDate = `#!/bin/bash
case "$1" in
  +%s%3N) echo "9999999999999999999" ;;
  *) /usr/bin/date "$@" ;;
esac
`;
        await writeFile(join(binDir, 'date'), fakeDate, { mode: 0o755 });
      }

      const startedAt = Date.now();
      const output = execFileSync('bash', [scriptPath], {
        encoding: 'utf8',
        input: JSON.stringify(hookJson),
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          DEVCHAIN_API_URL: 'http://localhost:9999',
          DEVCHAIN_TMUX_SESSION_NAME: 'devchain-test',
          DEVCHAIN_PROJECT_ID: '11111111-1111-1111-1111-111111111111',
          DEVCHAIN_AGENT_ID: '22222222-2222-2222-2222-222222222222',
          DEVCHAIN_SESSION_ID: '33333333-3333-3333-3333-333333333333',
          DEVCHAIN_SESSION_START_SOURCE: sessionStartSource,
        },
      });

      const elapsedMs = Date.now() - startedAt;

      // The background POST publishes its capture atomically before the simulated delay.
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          const raw = await readFile(captureFile, 'utf8');
          return { payload: JSON.parse(raw) as Record<string, unknown>, elapsedMs, output };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      throw new Error('Relay POST did not capture its payload');
    }

    it.each([
      { source: 'resume', sessionStartSource: 'fork', expected: 'fork' },
      { source: 'resume', sessionStartSource: undefined, expected: 'resume' },
      { source: 'clear', sessionStartSource: 'fork', expected: 'clear' },
      { source: 'compact', sessionStartSource: 'fork', expected: 'compact' },
    ] as const)(
      'relays SessionStart $source with override $sessionStartSource as $expected',
      async ({ source, sessionStartSource, expected }) => {
        await service.ensureHooksConfig(tempDir);

        const result = await runRelayTimed(
          { hook_event_name: 'SessionStart', session_id: 'claude-session-1', source },
          { sessionStartSource },
        );
        if (result === null) return;
        expect(result.payload).toMatchObject({ hookEventName: 'SessionStart', source: expected });
      },
    );

    it('extracts toolName, toolInput (as object), and toolUseId from a PreToolUse hook', async () => {
      await service.ensureHooksConfig(tempDir);

      const payload = await runRelay({
        hook_event_name: 'PreToolUse',
        session_id: 'claude-session-1',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_abc',
        tool_input: {
          questions: [
            {
              question: 'Which color?',
              header: 'Color',
              multiSelect: false,
              options: [{ label: 'Red', description: 'r' }],
            },
          ],
        },
      });

      if (payload === null) {
        // jq/bash unavailable — extraction asserted via script content elsewhere.
        return;
      }

      expect(payload.hookEventName).toBe('PreToolUse');
      expect(payload.toolName).toBe('AskUserQuestion');
      expect(payload.toolUseId).toBe('toolu_abc');
      // toolInput preserved as a nested OBJECT, not a JSON string
      expect(typeof payload.toolInput).toBe('object');
      expect(payload.toolInput).toEqual({
        questions: [
          {
            question: 'Which color?',
            header: 'Color',
            multiSelect: false,
            options: [{ label: 'Red', description: 'r' }],
          },
        ],
      });
      // source omitted for non-SessionStart variants (kept strict-clean)
      expect('source' in payload).toBe(false);
      expect(payload.projectId).toBe('11111111-1111-1111-1111-111111111111');
      expect(Math.abs((payload.firedAtMs as number) - Date.now())).toBeLessThan(60_000);
      expect(HookEventSchema.safeParse(payload).success).toBe(true);
    });

    it('sends only the answers from a large AskUserQuestion result', async () => {
      await service.ensureHooksConfig(tempDir);
      const answers = { Question: 'ü'.repeat(24000) };
      const payload = await runRelay({
        hook_event_name: 'PostToolUse',
        session_id: 'claude-session-1',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'ask',
        tool_input: {},
        tool_response: { answers, questions: ['PRIVATE'], other: 'PRIVATE' },
      });
      if (!payload) return;
      expect(payload.toolResponse).toEqual({ answers });
      expect(HookEventSchema.safeParse(payload).success).toBe(true);
    });

    it('omits tool fields and stamps the hook time for a SessionStart hook', async () => {
      await service.ensureHooksConfig(tempDir);

      const payload = await runRelay({
        hook_event_name: 'SessionStart',
        session_id: 'claude-session-1',
        source: 'startup',
      });

      if (payload === null) return;

      expect(payload.hookEventName).toBe('SessionStart');
      expect(payload.source).toBe('startup');
      expect('toolName' in payload).toBe(false);
      expect('toolInput' in payload).toBe(false);
      expect('toolUseId' in payload).toBe(false);
      expect(Math.abs((payload.firedAtMs as number) - Date.now())).toBeLessThan(60_000);
      expect(HookEventSchema.safeParse(payload).success).toBe(true);
    });

    it.each(['UserPromptSubmit', 'Stop'])(
      'posts a %s turn hook in the background with a valid hook time',
      async (hookEventName) => {
        await service.ensureHooksConfig(tempDir);

        const result = await runRelayTimed(
          {
            hook_event_name: hookEventName,
            session_id: 'claude-session-1',
            transcript_path: '/tmp/transcript.jsonl',
            prompt: 'Refactor the parser',
            background_tasks: [
              { id: 'worker', type: 'shell', command: 'SECRET', description: 'SECRET' },
            ],
            session_crons: [{ id: 'SECRET' }],
          },
          { curlDelaySec: 2 },
        );
        if (result === null) return;

        // The relay returns without waiting for the slow POST.
        expect(result.elapsedMs).toBeLessThan(1000);
        expect(result.payload).toMatchObject({
          hookEventName,
          claudeSessionId: 'claude-session-1',
          sessionId: '33333333-3333-3333-3333-333333333333',
        });
        expect(result.payload).not.toHaveProperty('prompt');
        expect(result.payload.backgroundTasks).toEqual(
          hookEventName === 'Stop' ? [{ id: 'worker', type: 'shell' }] : undefined,
        );
        expect(JSON.stringify(result.payload)).not.toContain('SECRET');
        expect(Math.abs((result.payload.firedAtMs as number) - Date.now())).toBeLessThan(60_000);
        expect(HookEventSchema.safeParse(result.payload).success).toBe(true);
      },
    );

    it.each([
      ['a sub-agent', { agent_id: 'sub-1', agent_type: 'Explore' }],
      ['the main agent', {}],
    ])(
      'reports a permission request of %s without the tool call and without a decision',
      async (_name, agent) => {
        await service.ensureHooksConfig(tempDir);
        const result = await runRelayTimed(
          {
            hook_event_name: 'PermissionRequest',
            session_id: 'claude-session-1',
            transcript_path: '/home/SECRET/transcript.jsonl',
            permission_mode: 'default',
            ...agent,
            tool_name: 'Write',
            tool_use_id: 'SECRET-id',
            // Longer than one argument of a program can be.
            tool_input: { command: 'curl -H SECRET', content: 'SECRET'.repeat(50_000) },
            tool_response: 'SECRET',
            permission_suggestions: [{ rule: 'SECRET' }],
          },
          { curlDelaySec: 2 },
        );
        if (result === null) return;

        expect(result.elapsedMs).toBeLessThan(1000);
        expect(result.output).toBe('');
        expect(result.payload).toEqual({
          hookEventName: 'PermissionRequest',
          claudeSessionId: 'claude-session-1',
          tmuxSessionName: 'devchain-test',
          projectId: '11111111-1111-1111-1111-111111111111',
          agentId: '22222222-2222-2222-2222-222222222222',
          sessionId: '33333333-3333-3333-3333-333333333333',
          toolName: 'Write',
          firedAtMs: expect.any(Number),
          ...('agent_id' in agent && { subagentId: 'sub-1', subagentType: 'Explore' }),
        });
        expect(HookEventSchema.safeParse(result.payload).success).toBe(true);
      },
    );

    it('reports the stop of a sub-agent without its last message', async () => {
      await service.ensureHooksConfig(tempDir);
      const result = await runRelayTimed({
        hook_event_name: 'SubagentStop',
        session_id: 'claude-session-1',
        agent_id: 'sub-1',
        agent_type: 'Explore',
        agent_transcript_path: '/home/SECRET',
        last_assistant_message: 'SECRET',
      });
      if (result === null) return;

      expect(result.output).toBe('');
      expect(result.payload).toMatchObject({
        hookEventName: 'SubagentStop',
        subagentId: 'sub-1',
        subagentType: 'Explore',
        firedAtMs: expect.any(Number),
      });
      expect(JSON.stringify(result.payload)).not.toContain('SECRET');
      expect(HookEventSchema.safeParse(result.payload).success).toBe(true);
    });

    it.each(['UserPromptSubmit', 'Stop'])(
      'posts a %s with a valid hook time even when date emits untruncated nanoseconds for %3N',
      async (hookEventName) => {
        await service.ensureHooksConfig(tempDir);

        const result = await runRelayTimed(
          {
            hook_event_name: hookEventName,
            session_id: 'claude-session-1',
            transcript_path: '/tmp/transcript.jsonl',
          },
          { fakeNsDate: true },
        );
        if (result === null) return;

        // 19-digit nanoseconds must NOT be accepted as ms: the relay falls back
        // to perl/seconds and still posts a real epoch-ms hook time.
        expect(Math.abs((result.payload.firedAtMs as number) - Date.now())).toBeLessThan(60_000);
        expect(HookEventSchema.safeParse(result.payload).success).toBe(true);
      },
    );
  });
});
