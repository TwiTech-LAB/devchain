import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpencodeAdapter } from './opencode.adapter';
import { IOError, ValidationError } from '../../../common/errors/error-types';
import { EnvBuilderError } from '../utils/env-builder';
import { parseProfileOptions } from '../utils/profile-options';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';

describe('OpencodeAdapter', () => {
  let adapter: OpencodeAdapter;
  let executor: FakeProcessExecutor;

  beforeEach(() => {
    executor = new FakeProcessExecutor();
    adapter = new OpencodeAdapter(executor);
  });

  // A fake process captures the helper command and supplies replies for the adapter to parse.
  // A canned copy lets the tests compare fork and Restore argv and env at the adapter boundary.
  // The recorded calls show that the v1 guard runs before any helper starts.
  describe('session forks', () => {
    const source = {
      providerSessionId: 'ses_parent',
      transcriptPath: '/test/opencode.db',
      projectPath: '/workspace/プロジェクト with spaces',
      providerBinPath: '/test/bin/opencode',
      projectId: 'project-id',
      sessionId: 'new-row-id',
      cliVersion: 'opencode v2.0.31',
      env: {
        OPENCODE_CONFIG_CONTENT: '{"theme":"system"}',
        DEVCHAIN_SESSION_ID: 'new-row-id',
      },
      helperEnv: { HOME: '/test/home', OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    };
    const child = {
      providerSessionId: 'ses_child',
      transcriptPath: source.transcriptPath,
    };
    const reply = JSON.stringify({ data: { id: child.providerSessionId } });

    // Real descriptor and file I/O exercise the large transcript path without requiring an installed CLI.
    it.each(['success', 'partial import', 'wrong directory', 'lost revert'] as const)(
      'copies rich history through private files and checks the imported session (%s)',
      async (outcome) => {
        const destinationPath = await mkdtemp(join(tmpdir(), 'opencode track-'));
        const original = {
          info: {
            id: source.providerSessionId,
            location: { directory: tmpdir() },
            revert: { messageID: 'msg_user' },
          },
          messages: [
            { id: 'msg_user', type: 'user', text: 'msg_user' },
            {
              id: 'msg_assistant',
              type: 'assistant',
              metadata: { sessionID: source.providerSessionId, messageID: 'msg_user' },
              content: [
                {
                  type: 'tool',
                  id: 'call',
                  state: {
                    input: { sessionID: source.providerSessionId },
                    content: [{ type: 'text', text: 'x'.repeat(2 ** 20) }],
                  },
                },
              ],
            },
            {
              id: 'msg_compact',
              type: 'compaction',
              status: 'completed',
              summary: source.providerSessionId,
              recent: 'msg_assistant',
            },
          ],
        };
        let imported: typeof original | undefined;
        let staging = '';
        const run = jest
          .spyOn(executor, 'run')
          .mockImplementation(async ({ argv, stdoutFd, cwd }) => {
            const action = argv[2];
            if (action === 'export') {
              writeFileSync(stdoutFd!, JSON.stringify(imported ?? original));
            } else if (action === 'import') {
              staging = argv[3];
              expect(cwd).toBe(destinationPath);
              expect(argv.slice(4)).toEqual(['--directory', destinationPath, '--standalone']);
              expect(statSync(staging).mode & 0o777).toBe(0o600);
              imported = JSON.parse(readFileSync(staging, 'utf8'));
              if (outcome === 'lost revert') Reflect.deleteProperty(imported!.info, 'revert');
              if (outcome === 'wrong directory') imported!.info.location.directory = tmpdir();
            }
            return {
              success: action !== 'import' || outcome !== 'partial import',
              exitCode: 0,
              stdout: '',
              stderr: 'private details',
              timedOut: false,
              truncated: false,
            };
          });
        try {
          const result = adapter.prepareForkLaunch({
            ...source,
            projectPath: tmpdir(),
            destinationPath,
            profileOptionArgs: ['--prompt', 'hello', '--auto', '--', '/old'],
          });
          if (outcome === 'success') {
            const copy = await result;
            expect(copy.argv).toEqual([
              '--session',
              copy.providerSessionId,
              '--auto',
              '--standalone',
            ]);
            expect(copy.providerSessionId).toMatch(/^ses_devchain/);
            expect(imported?.info).toEqual({
              id: copy.providerSessionId,
              revert: { messageID: imported!.messages[0].id },
              location: { directory: destinationPath },
            });
            const ids = imported!.messages.map((message) => message.id);
            expect(new Set(ids).size).toBe(3);
            expect(
              ids.every(
                (id) => id.startsWith('msg_') && !original.messages.some((msg) => msg.id === id),
              ),
            ).toBe(true);
            expect(imported?.messages).toEqual([
              { ...original.messages[0], id: ids[0] },
              {
                ...original.messages[1],
                id: ids[1],
                metadata: { sessionID: copy.providerSessionId, messageID: ids[0] },
              },
              { ...original.messages[2], id: ids[2], recent: ids[1] },
            ]);
            expect(run).toHaveBeenCalledTimes(3);
            await copy.discardUnboundTranscript?.();
          } else {
            await expect(result).rejects.toThrow(
              'OpenCode could not establish the destination conversation.',
            );
          }
          expect(existsSync(staging)).toBe(false);
          expect(run.mock.calls.at(-1)?.[0].argv).toEqual([
            source.providerBinPath,
            'session',
            'delete',
            imported?.info.id,
            '--standalone',
          ]);
        } finally {
          await rm(destinationPath, { recursive: true, force: true });
        }
      },
    );

    // OpenCode 2.0.31 rejects a raw non-ASCII header value; the cwd keeps the real path.
    it('copies the source through the v2 API and returns the shared container path', async () => {
      executor.enqueueResponse({ type: 'success', stdout: reply });

      await expect(adapter.createSavePoint(source)).resolves.toEqual({
        ...child,
        discardUnboundTranscript: expect.any(Function),
      });
      expect(executor.calls).toEqual([
        expect.objectContaining({
          argv: [
            source.providerBinPath,
            'api',
            'session.fork',
            '--param',
            'sessionID=ses_parent',
            '--header',
            'x-opencode-directory:%2Fworkspace%2F%E3%83%97%E3%83%AD%E3%82%B8%E3%82%A7%E3%82%AF%E3%83%88%20with%20spaces',
            '-d',
            '{}',
            '--standalone',
          ],
          cwd: source.projectPath,
          mode: 'pipe',
          env: source.helperEnv,
        }),
      ]);
    });

    it.each(['--prompt "read the project notes"', '--prompt="read the project notes"'])(
      'prepares the copied session without %s and preserves the v2 model',
      async (prompt) => {
        executor.enqueueResponse({ type: 'success', stdout: reply });
        const profileOptionArgs = ['--model', 'opencode/beam-free', '--auto'];
        const restore = adapter.buildLaunchArgs({
          mode: 'restore',
          providerSessionId: child.providerSessionId,
          profileOptionArgs,
          cliVersion: source.cliVersion,
          env: source.env,
        });

        await expect(
          adapter.prepareForkLaunch({
            ...source,
            profileOptionArgs: [...parseProfileOptions(prompt), ...profileOptionArgs],
          }),
        ).resolves.toEqual({
          ...child,
          ...restore,
          discardUnboundTranscript: expect.any(Function),
        });
        expect(restore.argv).toEqual([
          '--session',
          child.providerSessionId,
          '--auto',
          '--standalone',
        ]);
        expect(restore.env?.OPENCODE_CONFIG_CONTENT).toBe(
          '{"theme":"system","model":"opencode/beam-free"}',
        );
      },
    );

    // The child exists in OpenCode before DevChain binds it, so each pre-binding failure deletes it.
    it.each([
      { failure: 'a failed binding', env: source.env, failsInAdapter: false },
      {
        failure: 'a launch argv error',
        env: { OPENCODE_CONFIG_CONTENT: '[]' },
        failsInAdapter: true,
      },
    ])('deletes only the copied child after $failure', async ({ env, failsInAdapter }) => {
      executor.enqueueResponse({ type: 'success', stdout: reply }, { type: 'success' });
      const prepared = adapter.prepareForkLaunch({
        ...source,
        env,
        profileOptionArgs: ['--model', 'opencode/beam-free'],
      });
      if (failsInAdapter) {
        await expect(prepared).rejects.toThrow(EnvBuilderError);
      } else {
        await (
          await prepared
        ).discardUnboundTranscript!();
      }
      expect(executor.calls[1]).toEqual(
        expect.objectContaining({
          argv: [source.providerBinPath, 'session', 'delete', 'ses_child', '--standalone'],
          cwd: source.projectPath,
          mode: 'pipe',
          env: source.helperEnv,
        }),
      );
    });

    it('reports no fork support and never starts a helper for a v1 CLI', async () => {
      const cliVersion = '1.18.32';
      expect(adapter.supportsForkForVersion(cliVersion)).toBe(false);
      await expect(adapter.createSavePoint({ ...source, cliVersion })).rejects.toThrow(
        ValidationError,
      );
      expect(executor.calls).toEqual([]);
    });

    it('reports an empty session as a validation error', async () => {
      executor.enqueueResponse({
        type: 'failure',
        stdout: '{"_tag":"InvalidRequestError","kind":"empty_session"}',
        stderr: 'HTTP 400 Bad Request',
      });
      await expect(adapter.createSavePoint(source)).rejects.toMatchObject({
        code: 'validation_error',
        message: 'OpenCode cannot save or fork a session with no messages.',
      });
    });

    it.each(['not JSON', '{"data":{"id":"another-id"}}', '{"data":{"id":"ses_parent"}}'])(
      'rejects an invalid copy response (%s)',
      async (stdout) => {
        executor.enqueueResponse({ type: 'success', stdout });
        await expect(adapter.createSavePoint(source)).rejects.toThrow(IOError);
      },
    );
  });

  describe('EffortCapability (OPENCODE_CONFIG_CONTENT env overlay)', () => {
    const OVERLAY = 'OPENCODE_CONFIG_CONTENT';

    it('builds the per-model overlay at provider.<pid>.models.<mid>.options.reasoningEffort (compact)', () => {
      const { argv, env } = adapter.applyEffort([], {}, 'high', 'anthropic/claude-x');
      // argv untouched — effort is an env overlay, never a flag
      expect(argv).toEqual([]);
      const value = env[OVERLAY];
      expect(JSON.parse(value)).toEqual({
        provider: {
          anthropic: { models: { 'claude-x': { options: { reasoningEffort: 'high' } } } },
        },
      });
      // compact serialization (env-builder rejects newlines/control chars)
      expect(value).not.toMatch(/\n/);
    });

    it('splits pid on the FIRST slash; mid keeps any remaining slashes', () => {
      const { env } = adapter.applyEffort([], {}, 'low', 'openrouter/anthropic/claude-x');
      expect(JSON.parse(env[OVERLAY])).toEqual({
        provider: {
          openrouter: { models: { 'anthropic/claude-x': { options: { reasoningEffort: 'low' } } } },
        },
      });
    });

    it('deep-merges onto a pre-existing OPENCODE_CONFIG_CONTENT, preserving unrelated keys', () => {
      const existing = JSON.stringify({
        theme: 'tokyonight',
        provider: {
          anthropic: { models: { 'other-model': { options: { reasoningEffort: 'minimal' } } } },
          openai: { models: { 'gpt-x': { options: { reasoningEffort: 'low' } } } },
        },
      });
      const { env } = adapter.applyEffort(
        [],
        { [OVERLAY]: existing },
        'high',
        'anthropic/claude-x',
      );
      expect(JSON.parse(env[OVERLAY])).toEqual({
        theme: 'tokyonight',
        provider: {
          anthropic: {
            models: {
              'other-model': { options: { reasoningEffort: 'minimal' } }, // sibling model preserved
              'claude-x': { options: { reasoningEffort: 'high' } }, // new model added
            },
          },
          openai: { models: { 'gpt-x': { options: { reasoningEffort: 'low' } } } }, // sibling provider preserved
        },
      });
    });

    it('preserves other env vars and does not write any file (argv unchanged, env-only mutation)', () => {
      const { argv, env } = adapter.applyEffort(['--flag'], { FOO: 'bar' }, 'medium', 'a/b');
      expect(argv).toEqual(['--flag']);
      expect(env.FOO).toBe('bar');
      expect(env[OVERLAY]).toBeDefined();
    });

    describe('fail-fast paths', () => {
      it('no effectiveModel while effort active → ValidationError (no silent skip)', () => {
        expect(() => adapter.applyEffort([], {}, 'high', undefined)).toThrow(ValidationError);
        expect(() => adapter.applyEffort([], {}, 'high', undefined)).toThrow(/requires a model/);
      });

      it('bare model without "/" → ValidationError', () => {
        expect(() => adapter.applyEffort([], {}, 'high', 'claude-x')).toThrow(ValidationError);
        expect(() => adapter.applyEffort([], {}, 'high', 'claude-x')).toThrow(
          /provider\/model model format/,
        );
      });

      it('trailing-slash model (empty mid) → ValidationError', () => {
        expect(() => adapter.applyEffort([], {}, 'high', 'anthropic/')).toThrow(ValidationError);
      });

      it('pre-existing OPENCODE_CONFIG_CONTENT that is invalid JSON → EnvBuilderError', () => {
        expect(() => adapter.applyEffort([], { [OVERLAY]: '{not json' }, 'high', 'a/b')).toThrow(
          EnvBuilderError,
        );
      });

      it('pre-existing OPENCODE_CONFIG_CONTENT that is a non-object (array/scalar) → EnvBuilderError', () => {
        expect(() => adapter.applyEffort([], { [OVERLAY]: '[1,2]' }, 'high', 'a/b')).toThrow(
          EnvBuilderError,
        );
        expect(() => adapter.applyEffort([], { [OVERLAY]: '"scalar"' }, 'high', 'a/b')).toThrow(
          EnvBuilderError,
        );
      });

      it('merged result exceeding 32KB → EnvBuilderError (fail fast, actionable)', () => {
        const huge = JSON.stringify({ pad: 'x'.repeat(33000) });
        expect(() => adapter.applyEffort([], { [OVERLAY]: huge }, 'high', 'a/b')).toThrow(
          /exceeds 32KB/,
        );
      });
    });
  });

  describe('terminalOutputBehavior', () => {
    it('opts into the terminal alternate screen (full-screen TUI provider)', () => {
      expect(adapter.terminalOutputBehavior).toEqual({ usesAlternateScreen: true });
    });
  });

  describe('configFileName', () => {
    it('returns opencode.json as config file name', () => {
      expect(adapter.configFileName).toBe('opencode.json');
    });
  });

  describe('config-file MCP command fallbacks', () => {
    it.each(['add', 'remove'] as const)('uses the safe version fallback for %s', (operation) => {
      const result =
        operation === 'add'
          ? adapter.addMcpServer({ endpoint: 'http://127.0.0.1:3000/mcp' })
          : adapter.removeMcpServer('devchain');
      expect(result).toEqual(['--version']);
    });
  });

  describe('listMcpServers', () => {
    it('returns mcp list command', () => {
      expect(adapter.listMcpServers()).toEqual(['mcp', 'list']);
    });
  });

  describe('buildLaunchArgs', () => {
    it('returns profileOptionArgs unchanged for mode new', () => {
      const result = adapter.buildLaunchArgs({
        mode: 'new',
        profileOptionArgs: ['--model', 'gpt-4o'],
      });
      expect(result.argv).toEqual(['--model', 'gpt-4o']);
    });

    it.each([undefined, '1.18.32'])(
      'prepends --session and providerSessionId for mode restore (version %s)',
      (cliVersion) => {
        const result = adapter.buildLaunchArgs({
          mode: 'restore',
          providerSessionId: 'ses_abc',
          profileOptionArgs: ['--model', 'gpt-4o'],
          questionPluginDir: '/plugin',
          cliVersion,
        });
        expect(result).toEqual({ argv: ['--session', 'ses_abc', '--model', 'gpt-4o'] });
      },
    );

    describe('OpenCode 2', () => {
      const OVERLAY = 'OPENCODE_CONFIG_CONTENT';
      const cliVersion = 'opencode v2.0.31';

      it.each([[['--model', 'a/b']], [['-m', 'a/b']], [['--model=a/b']], [['-m=a/b']]])(
        'moves the model from %j into OPENCODE_CONFIG_CONTENT',
        (modelArgs) => {
          const result = adapter.buildLaunchArgs({
            mode: 'new',
            profileOptionArgs: [...modelArgs, '--verbose'],
            cliVersion,
          });
          expect(result.argv).toEqual(['--verbose', '--standalone']);
          expect(JSON.parse(result.env![OVERLAY])).toEqual({ model: 'a/b' });
        },
      );

      it('keeps the user OPENCODE_CONFIG_CONTENT keys and other env when it adds the model', () => {
        const result = adapter.buildLaunchArgs({
          mode: 'new',
          profileOptionArgs: ['--model', 'a/b'],
          cliVersion,
          env: { FOO: 'bar', [OVERLAY]: JSON.stringify({ model: 'x/y', theme: 'dark' }) },
        });
        expect(result.env!.FOO).toBe('bar');
        expect(JSON.parse(result.env![OVERLAY])).toEqual({ model: 'a/b', theme: 'dark' });
      });

      // Reusing the real builder catches replacement or duplication of user entries.
      it('appends the folder only once when building the same launch twice', () => {
        const input = {
          mode: 'new' as const,
          cliVersion,
          profileOptionArgs: ['--model', 'a/b'],
          questionPluginDir: '/plugin',
        };
        const first = adapter.buildLaunchArgs({
          ...input,
          env: { [OVERLAY]: '{"plugins":["user","other"]}' },
        });
        const second = adapter.buildLaunchArgs({ ...input, env: first.env });
        expect(second).toEqual(first);
        expect(JSON.parse(second.env![OVERLAY])).toEqual({
          model: 'a/b',
          plugins: ['user', 'other', '/plugin'],
        });
      });

      it('restores with --session and leaves the env alone when there is no model', () => {
        const result = adapter.buildLaunchArgs({
          mode: 'restore',
          providerSessionId: 'ses_abc',
          profileOptionArgs: [],
          cliVersion,
          env: { FOO: 'bar' },
        });
        expect(result).toEqual({ argv: ['--session', 'ses_abc', '--standalone'] });
      });
    });
  });

  describe('parseListOutput', () => {
    it('returns empty array (fallback, config-file mode reads opencode.json)', () => {
      expect(adapter.parseListOutput('some TUI output')).toEqual([]);
    });
  });

  describe('parseProjectConfig', () => {
    it('parses valid opencode.json with single MCP entry', () => {
      const content = JSON.stringify({
        mcp: {
          devchain: { type: 'remote', url: 'http://127.0.0.1:3000/mcp' },
        },
      });

      const entries = adapter.parseProjectConfig(content);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toEqual({
        alias: 'devchain',
        endpoint: 'http://127.0.0.1:3000/mcp',
        transport: 'REMOTE',
      });
    });

    it('parses valid opencode.json with multiple MCP entries', () => {
      const content = JSON.stringify({
        mcp: {
          devchain: { type: 'remote', url: 'http://127.0.0.1:3000/mcp' },
          other: { type: 'remote', url: 'http://127.0.0.1:4000/mcp' },
        },
      });

      const entries = adapter.parseProjectConfig(content);

      expect(entries).toHaveLength(2);
      expect(entries[0].alias).toBe('devchain');
      expect(entries[1].alias).toBe('other');
    });

    it('defaults transport to REMOTE when type is missing', () => {
      const content = JSON.stringify({
        mcp: {
          devchain: { url: 'http://127.0.0.1:3000/mcp' },
        },
      });

      const entries = adapter.parseProjectConfig(content);

      expect(entries).toHaveLength(1);
      expect(entries[0].transport).toBe('REMOTE');
    });

    it('returns empty array when mcp section is missing', () => {
      const content = JSON.stringify({ model: 'anthropic/claude-sonnet-4-5' });
      expect(adapter.parseProjectConfig(content)).toEqual([]);
    });

    it('returns empty array when mcp section is empty object', () => {
      const content = JSON.stringify({ mcp: {} });
      expect(adapter.parseProjectConfig(content)).toEqual([]);
    });

    it('skips entries without a url field', () => {
      const content = JSON.stringify({
        mcp: {
          valid: { type: 'remote', url: 'http://127.0.0.1:3000/mcp' },
          invalid: { type: 'remote' },
        },
      });

      const entries = adapter.parseProjectConfig(content);

      expect(entries).toHaveLength(1);
      expect(entries[0].alias).toBe('valid');
    });

    it('throws on malformed JSON (caller responsibility)', () => {
      expect(() => adapter.parseProjectConfig('not valid json')).toThrow(SyntaxError);
    });
  });

  describe('buildMcpConfigEntry', () => {
    it('returns correct structure with default alias', () => {
      const result = adapter.buildMcpConfigEntry({
        endpoint: 'http://127.0.0.1:3000/mcp',
      });

      expect(result).toEqual({
        key: 'devchain',
        value: {
          type: 'remote',
          url: 'http://127.0.0.1:3000/mcp',
        },
      });
    });

    it('returns correct structure with custom alias', () => {
      const result = adapter.buildMcpConfigEntry({
        endpoint: 'http://127.0.0.1:3000/mcp',
        alias: 'my-server',
      });

      expect(result).toEqual({
        key: 'my-server',
        value: {
          type: 'remote',
          url: 'http://127.0.0.1:3000/mcp',
        },
      });
    });
  });
});
