import { readFile, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { ClaudeAdapter } from './claude.adapter';
import { ensureClaudeProjectTrusted } from '../utils/claude-config';
import { parseProfileOptions } from '../utils/profile-options';
import type { BuildLaunchArgsInput } from './provider-adapter.interface';

jest.mock('fs/promises');
jest.mock('../utils/claude-config', () => ({
  ensureClaudeProjectTrusted: jest.fn(),
}));

const mockEnsureClaudeProjectTrusted = ensureClaudeProjectTrusted as jest.MockedFunction<
  typeof ensureClaudeProjectTrusted
>;

describe('ClaudeAdapter', () => {
  let adapter: ClaudeAdapter;

  beforeEach(() => {
    adapter = new ClaudeAdapter();
    mockEnsureClaudeProjectTrusted.mockReset();
  });

  describe('ProjectProvisioningCapability (trust-only)', () => {
    it('delegates trust provisioning to ensureClaudeProjectTrusted with the exact path', async () => {
      mockEnsureClaudeProjectTrusted.mockResolvedValue({ success: true });

      const result = await adapter.provisionProjectPath('/home/user/project');

      expect(mockEnsureClaudeProjectTrusted).toHaveBeenCalledWith('/home/user/project');
      expect(result).toEqual({ success: true, warnings: [] });
    });

    it('maps a failed trust write to a fixed-code warning without throwing', async () => {
      const secretSentinel = 'FAKE_SECRET_SENTINEL';
      mockEnsureClaudeProjectTrusted.mockResolvedValue({
        success: false,
        error: `Unexpected token near ${secretSentinel}`,
        errorType: 'invalid_config',
      });

      const result = await adapter.provisionProjectPath('/home/user/project');

      expect(result.success).toBe(false);
      expect(result.warnings).toEqual([
        {
          source: 'claude_project_trust',
          level: 'warn',
          message: 'Invalid Claude config: malformed or unsupported structure',
          code: 'CLAUDE_TRUST_PROVISION_FAILED',
        },
      ]);
      expect(JSON.stringify(result)).not.toContain(secretSentinel);
    });

    it('maps a rejection to the same fixed-code warning without throwing', async () => {
      mockEnsureClaudeProjectTrusted.mockRejectedValue(new Error('lock contention'));

      const result = await adapter.provisionProjectPath('/home/user/project');

      expect(result.success).toBe(false);
      expect(result.warnings).toEqual([
        expect.objectContaining({
          code: 'CLAUDE_TRUST_PROVISION_FAILED',
          message: 'lock contention',
        }),
      ]);
    });
  });

  describe('ensureProjectSettings', () => {
    const settingsPath = join('/home/user/project', '.claude', 'settings.local.json');
    const mockReadFile = readFile as jest.MockedFunction<typeof readFile>;
    const mockWriteFile = writeFile as jest.MockedFunction<typeof writeFile>;

    beforeEach(() => {
      mockReadFile.mockReset();
      mockWriteFile.mockReset();
    });

    it('adds the DevChain permission and keeps the user rules', async () => {
      mockReadFile.mockResolvedValue(
        JSON.stringify({
          permissions: { allow: ['Bash(ls:*)'], deny: ['Bash(rm:*)'] },
          model: 'x',
        }),
      );

      await adapter.ensureProjectSettings('/home/user/project');

      expect(mockWriteFile).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockWriteFile.mock.calls[0][1] as string)).toEqual({
        permissions: { allow: ['Bash(ls:*)', 'mcp__devchain'], deny: ['Bash(rm:*)'] },
        model: 'x',
      });
    });

    it('creates the file when it does not exist', async () => {
      mockReadFile.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      await adapter.ensureProjectSettings('/home/user/project');

      expect(mockWriteFile).toHaveBeenCalledWith(
        settingsPath,
        expect.stringContaining('"mcp__devchain"'),
        'utf-8',
      );
    });

    it.each([
      ['not valid JSON', '{"permissions": {"deny": ["Bash(rm:*)"],}}'],
      ['root is not an object', '[]'],
      ['"permissions" is not an object', '{"permissions": "deny all"}'],
      ['"permissions.allow" is not a list', '{"permissions": {"allow": "Bash(ls:*)"}}'],
    ])('leaves a file that it cannot merge unchanged (%s)', async (reason, content) => {
      mockReadFile.mockResolvedValue(content);

      await expect(adapter.ensureProjectSettings('/home/user/project')).rejects.toThrow(
        `${reason}; left unchanged`,
      );
      expect(mockWriteFile).not.toHaveBeenCalled();
    });
  });

  describe('launchInitialPromptBehavior', () => {
    it('exposes preKeys with Enter and preDelayMs of 2000', () => {
      expect(adapter.launchInitialPromptBehavior).toBeDefined();
      expect(adapter.launchInitialPromptBehavior.preKeys).toEqual(['Enter']);
      expect(adapter.launchInitialPromptBehavior.preDelayMs).toBe(2000);
    });
  });

  describe('terminalOutputBehavior', () => {
    it('uses normalized LF handling for live terminal output', () => {
      expect(adapter.terminalOutputBehavior).toEqual({ rawLineEndings: false });
    });
  });

  describe('EffortCapability', () => {
    it('injects the native `--effort <value>` flag', () => {
      const { argv } = adapter.applyEffort(['--verbose'], {}, 'high');
      expect(argv).toEqual(['--effort', 'high', '--verbose']);
    });

    it('strips a conflicting raw `--effort` (both value forms) before injecting', () => {
      expect(adapter.applyEffort(['--effort', 'low', '-x'], {}, 'high').argv).toEqual([
        '--effort',
        'high',
        '-x',
      ]);
      expect(adapter.applyEffort(['--effort=low', '-x'], {}, 'high').argv).toEqual([
        '--effort',
        'high',
        '-x',
      ]);
    });

    it('returns env unchanged (effort is an argv flag, not an env overlay)', () => {
      const env = { FOO: 'bar' };
      expect(adapter.applyEffort([], env, 'medium').env).toBe(env);
    });
  });

  describe('AutoCompactCapability', () => {
    it('injects the standard threshold without rewriting opus', () => {
      const result = adapter.applyAutoCompactConfig(
        ['--model', 'opus'],
        {},
        { autoCompactThreshold: 95 },
      );

      expect(result.argv).toEqual(['--model', 'opus']);
      expect(result.env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '95' });
    });

    it('does not inject a model flag when no model was provided', () => {
      expect(
        adapter.applyAutoCompactConfig(['--verbose'], {}, { autoCompactThreshold: 95 }).argv,
      ).toEqual(['--verbose']);
    });

    it('passes an explicit [1m] model and disable env through unchanged', () => {
      const result = adapter.applyAutoCompactConfig(
        ['--model', 'claude-opus-4-6[1m]'],
        { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
        { autoCompactThreshold: null },
      );

      expect(result).toEqual({
        argv: ['--model', 'claude-opus-4-6[1m]'],
        env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
      });
    });

    it('keeps an explicit auto-compact env value instead of the provider threshold', () => {
      const result = adapter.applyAutoCompactConfig(
        [],
        { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '72' },
        { autoCompactThreshold: 95 },
      );

      expect(result.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('72');
    });

    it('keeps an explicitly empty auto-compact env value', () => {
      const result = adapter.applyAutoCompactConfig(
        [],
        { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '' },
        { autoCompactThreshold: 95 },
      );

      expect(result.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('');
    });
  });

  describe('ProviderPluginCapability', () => {
    it('uses the JSON catalog and normal user-scope install commands', () => {
      expect(adapter.providerPluginCatalog()).toMatchObject({
        transport: 'cli',
        args: ['plugin', 'list', '--available', '--json'],
      });
      expect(adapter.installProviderPlugin('sample@market')).toEqual([
        'plugin',
        'install',
        'sample@market',
        '--scope',
        'user',
      ]);
    });

    it('normalizes available and installed records without losing qualified identity', () => {
      const entries = adapter.parseProviderPluginCatalog(
        JSON.stringify({
          installed: [
            {
              id: 'sample@market',
              version: '1.2.3',
              scope: 'user',
              enabled: true,
            },
            {
              id: 'local-only@private',
              version: '0.4.0',
              scope: 'local',
              enabled: false,
            },
          ],
          available: [
            {
              pluginId: 'sample@market',
              name: 'sample',
              description: 'Sample plugin',
              marketplaceName: 'market',
              version: '1.2.2',
              installCount: 42,
            },
          ],
        }),
      );

      expect(entries).toEqual([
        {
          pluginId: 'sample@market',
          name: 'sample',
          description: 'Sample plugin',
          marketplaceName: 'market',
          version: '1.2.3',
          installed: true,
          available: true,
          providerEnabled: true,
          installationScopes: ['user'],
          installCount: 42,
          installPolicy: null,
          authPolicy: null,
        },
        {
          pluginId: 'local-only@private',
          name: 'local-only',
          description: null,
          marketplaceName: 'private',
          version: '0.4.0',
          installed: true,
          available: false,
          providerEnabled: false,
          installationScopes: ['local'],
          installCount: null,
          installPolicy: null,
          authPolicy: null,
        },
      ]);
    });

    it('rejects malformed catalog JSON', () => {
      expect(() => adapter.parseProviderPluginCatalog('{not-json')).toThrow(
        'claude plugin catalog returned invalid JSON',
      );
    });
  });

  describe('addMcpServer', () => {
    it('builds command with default alias', () => {
      const args = adapter.addMcpServer({
        endpoint: 'http://127.0.0.1:3000/mcp',
      });

      expect(args).toEqual([
        'mcp',
        'add',
        '--transport',
        'http',
        'claude',
        'http://127.0.0.1:3000/mcp',
      ]);
    });

    it('builds command with custom alias', () => {
      const args = adapter.addMcpServer({
        endpoint: 'http://127.0.0.1:3000/mcp',
        alias: 'devchain',
      });

      expect(args).toEqual([
        'mcp',
        'add',
        '--transport',
        'http',
        'devchain',
        'http://127.0.0.1:3000/mcp',
      ]);
    });

    it('includes extra args when provided', () => {
      const args = adapter.addMcpServer({
        endpoint: 'http://127.0.0.1:3000/mcp',
        alias: 'devchain',
        extraArgs: ['--force', '--verbose'],
      });

      expect(args).toEqual([
        'mcp',
        'add',
        '--transport',
        'http',
        'devchain',
        'http://127.0.0.1:3000/mcp',
        '--force',
        '--verbose',
      ]);
    });
  });

  describe('listMcpServers', () => {
    it('builds list command', () => {
      const args = adapter.listMcpServers();
      expect(args).toEqual(['mcp', 'list']);
    });
  });

  describe('removeMcpServer', () => {
    it('builds remove command with alias', () => {
      const args = adapter.removeMcpServer('devchain');
      expect(args).toEqual(['mcp', 'remove', 'devchain']);
    });
  });

  describe('buildLaunchArgs', () => {
    it('returns profileOptionArgs unchanged for mode new', () => {
      const result = adapter.buildLaunchArgs({
        mode: 'new',
        profileOptionArgs: ['--model', 'claude-opus-4-5'],
      });
      expect(result.argv).toEqual(['--model', 'claude-opus-4-5']);
    });

    it('prepends --resume and providerSessionId for mode restore', () => {
      const result = adapter.buildLaunchArgs({
        mode: 'restore',
        providerSessionId: 'session-abc',
        profileOptionArgs: ['--model', 'claude-opus-4-5'],
      });
      expect(result.argv).toEqual(['--resume', 'session-abc', '--model', 'claude-opus-4-5']);
    });

    it('has no fork mode, so a fork cannot start a new conversation', () => {
      // @ts-expect-error A fork launch comes from prepareForkLaunch.
      const input: BuildLaunchArgsInput = { mode: 'fork', profileOptionArgs: [] };
      expect(input.mode).toBe('fork');
    });
  });

  describe('SessionForkCapability', () => {
    const source = {
      providerSessionId: 'ea82b212-f4a6-4deb-b199-f1ec1b45c7c1',
      transcriptPath: '/project/transcripts/ea82b212-f4a6-4deb-b199-f1ec1b45c7c1.jsonl',
      projectId: 'project-id',
      projectPath: '/project',
      providerBinPath: 'claude',
      sessionId: 'save-point-row-id',
      env: null,
      helperEnv: {},
    };

    // Unit fixtures exercise the adapter contract without running a provider process.
    it.each([
      { mode: 'save', suffix: '', label: 'a terminated final record' },
      { mode: 'save', suffix: '{"type":"assistant"}', label: 'an unterminated final record' },
      {
        mode: 'fork',
        suffix: '{"type":"assistant"}',
        label: 'an unterminated final record and a positional prompt',
        prompt: '"read the project notes"',
      },
      {
        mode: 'fork',
        suffix: '{"type":"assistant"}',
        label: 'an unterminated final record and a prompt after --',
        prompt: '-- "read the project notes"',
      },
    ])('$mode copies complete lines with $label', async ({ mode, suffix, prompt }) => {
      const records = [
        { type: 'user', sessionId: source.providerSessionId, message: 'first turn' },
        { type: 'file-history-snapshot', messageId: 'snapshot-id' },
        { type: 'assistant', sessionId: source.providerSessionId, message: 'response' },
      ];
      const transcript = `${records.map((row) => JSON.stringify(row)).join('\n')}\n${suffix}`;
      const sessionId = '97832185-29f6-4c67-a515-538af3286fc8';
      const rowTranscriptPath = join(dirname(source.transcriptPath), `${sessionId}.jsonl`);
      const rowTranscript = '{"type":"user","message":"current turn"}\n';
      const files = new Map([
        [source.transcriptPath, transcript],
        [rowTranscriptPath, rowTranscript],
      ]);
      const read = (path: string): string => {
        const content = files.get(path);
        if (content === undefined) throw new Error(`Missing fixture file ${path}`);
        return content;
      };
      jest.mocked(readFile).mockImplementation(async (path) => read(String(path)));
      jest.mocked(writeFile).mockImplementation(async (path, data) => {
        if (typeof data !== 'string') throw new Error('Expected JSONL text');
        files.set(String(path), data);
      });
      jest.mocked(rename).mockImplementation(async (from, to) => {
        files.set(String(to), read(String(from)));
        files.delete(String(from));
      });
      jest.mocked(rm).mockImplementation(async (path) => {
        files.delete(String(path));
      });

      const profile = [
        '--add-dir /one /two --model claude-opus-4-5 --effort=high --permission-mode plan',
        '--system-prompt-file "system instructions.txt"',
        '--append-system-prompt-file "additional instructions.txt"',
      ].join(' ');
      const profileOptionArgs = parseProfileOptions(`${profile} ${prompt ?? ''}`);
      const fork =
        mode === 'fork'
          ? await adapter.prepareForkLaunch({ ...source, sessionId, profileOptionArgs })
          : null;
      const saved = fork ?? (await adapter.createSavePoint(source));

      if (fork) {
        expect(fork.providerSessionId).not.toBe(sessionId);
        expect(fork.argv).toEqual([
          '--resume',
          fork.providerSessionId,
          ...parseProfileOptions(profile),
        ]);
      }
      expect(saved.providerSessionId).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
      );
      expect(saved.providerSessionId).not.toBe(source.providerSessionId);
      expect(saved.transcriptPath).toBe(
        join(dirname(source.transcriptPath), `${saved.providerSessionId}.jsonl`),
      );
      expect(read(source.transcriptPath)).toBe(transcript);
      const expected = records.map((row) =>
        JSON.stringify({ ...row, sessionId: saved.providerSessionId }),
      );
      expect(read(saved.transcriptPath)).toBe(`${expected.join('\n')}\n`);
      const [tempPath] = jest.mocked(writeFile).mock.lastCall!;
      expect(tempPath).not.toBe(saved.transcriptPath);
      expect(writeFile).toHaveBeenCalledWith(tempPath, expect.any(String), {
        mode: 0o600,
        flag: 'wx',
      });
      expect(rename).toHaveBeenCalledWith(tempPath, saved.transcriptPath);
      expect(read(rowTranscriptPath)).toBe(rowTranscript);

      if (fork) {
        await fork.discardUnboundTranscript?.();
        expect(files.has(fork.transcriptPath)).toBe(false);
        expect(read(rowTranscriptPath)).toBe(rowTranscript);
      }
    });
  });

  describe('parseListOutput', () => {
    it('parses output with multiple entries', () => {
      const stdout = `Checking MCP server health...

devchain: http://127.0.0.1:3000/mcp (HTTP) - ✓ Connected
server2: http://127.0.0.1:4000/mcp (HTTP) - ✓ Connected`;
      const entries = adapter.parseListOutput(stdout);

      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({
        alias: 'devchain',
        endpoint: 'http://127.0.0.1:3000/mcp',
        transport: 'HTTP',
      });
      expect(entries[1]).toEqual({
        alias: 'server2',
        endpoint: 'http://127.0.0.1:4000/mcp',
        transport: 'HTTP',
      });
    });

    it('handles empty output', () => {
      const stdout = '';
      const entries = adapter.parseListOutput(stdout);
      expect(entries).toEqual([]);
    });

    it('handles output with empty lines', () => {
      const stdout = `Checking MCP server health...

devchain: http://127.0.0.1:3000/mcp (HTTP) - ✓ Connected

server2: http://127.0.0.1:4000/mcp (HTTP) - ✗ Failed to connect
`;
      const entries = adapter.parseListOutput(stdout);
      expect(entries).toHaveLength(2);
    });

    it('parses entries with failed connection status', () => {
      const stdout = `devchain: http://127.0.0.1:3000/mcp (HTTP) - ✗ Failed to connect`;
      const entries = adapter.parseListOutput(stdout);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toEqual({
        alias: 'devchain',
        endpoint: 'http://127.0.0.1:3000/mcp',
        transport: 'HTTP',
      });
    });
  });
});
