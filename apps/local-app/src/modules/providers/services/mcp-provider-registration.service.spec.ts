import * as path from 'path';
import { McpProviderRegistrationService } from './mcp-provider-registration.service';
import type { Provider } from '../../storage/models/domain.models';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import {
  ProviderAdapterFactory,
  ClaudeAdapter,
  CodexAdapter,
  CopilotAdapter,
  DevinAdapter,
} from '../adapters';
import { OpencodeAdapter } from '../adapters/opencode.adapter';
import { AntigravityAdapter } from '../adapters/antigravity.adapter';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';
import { McpRegistrationPort } from './mcp-registration/mcp-registration.port';
import { CliMcpRegistrationAdapter } from './mcp-registration/cli-mcp-registration.adapter';
import { ConfigFileMcpRegistrationAdapter } from './mcp-registration/config-file-mcp-registration.adapter';
import { AntigravityMcpRegistrationAdapter } from './mcp-registration/antigravity-mcp-registration.adapter';

jest.mock('fs/promises', () => ({
  access: jest.fn(),
  readFile: jest.fn(),
  writeFile: jest.fn(),
  rename: jest.fn(),
  mkdir: jest.fn(),
}));

jest.mock('../../../common/logging/logger', () => {
  const instance = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => instance, __mockLogger: instance };
});
const mockLogger = jest.requireMock('../../../common/logging/logger').__mockLogger as {
  warn: jest.Mock;
};

const accessMock = jest.requireMock('fs/promises').access as jest.Mock;
const readFileMock = jest.requireMock('fs/promises').readFile as jest.Mock;
const writeFileMock = jest.requireMock('fs/promises').writeFile as jest.Mock;
const renameMock = jest.requireMock('fs/promises').rename as jest.Mock;
const mkdirMock = jest.requireMock('fs/promises').mkdir as jest.Mock;

describe('McpProviderRegistrationService', () => {
  let service: McpProviderRegistrationService;
  let factory: ProviderAdapterFactory;
  let storage: { updateProviderMcpMetadata: jest.Mock };
  let fakeExecutor: FakeProcessExecutor;

  const baseProvider: Provider = {
    id: 'provider-1',
    name: 'claude',
    binPath: '/usr/local/bin/claude',
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    vmOwned: false,
    env: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const opencodeProvider: Provider = {
    id: 'provider-oc',
    name: 'opencode',
    binPath: '/usr/local/bin/opencode',
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    vmOwned: false,
    env: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const devinProvider: Provider = {
    id: 'provider-dv',
    name: 'devin',
    binPath: '/usr/local/bin/devin',
    mcpConfigured: false,
    mcpEndpoint: null,
    mcpRegisteredAt: null,
    autoCompactThreshold: null,
    claudeLaunchSettingsJson: null,
    vmOwned: false,
    env: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  beforeEach(() => {
    storage = {
      updateProviderMcpMetadata: jest.fn(),
    };
    const opencodeAdapter = new OpencodeAdapter();
    factory = new ProviderAdapterFactory(
      storage as unknown as StorageService,
      new ClaudeAdapter(),
      new CodexAdapter(),
      opencodeAdapter,
      // MCP methods don't use the injected trust/auth services, so stub them.
      new AntigravityAdapter(undefined as never),
      new CopilotAdapter(undefined as never, undefined as never),
      new DevinAdapter(),
    );
    fakeExecutor = new FakeProcessExecutor();
    const cliAdapter = new CliMcpRegistrationAdapter(factory, fakeExecutor);
    // A separate executor: the git-exclude lookup is not a provider CLI call.
    const configFileAdapter = new ConfigFileMcpRegistrationAdapter(
      factory,
      new FakeProcessExecutor(),
    );
    const antigravityAdapter = new AntigravityMcpRegistrationAdapter(factory);
    const port = new McpRegistrationPort(
      cliAdapter,
      configFileAdapter,
      antigravityAdapter,
      factory,
    );
    service = new McpProviderRegistrationService(
      port,
      cliAdapter,
      factory,
      storage as unknown as StorageService,
    );
    accessMock.mockReset();
    readFileMock.mockReset();
    writeFileMock.mockReset();
    renameMock.mockReset();
    mkdirMock.mockReset();
    mockLogger.warn.mockReset();

    writeFileMock.mockResolvedValue(undefined);
    renameMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
  });

  describe('resolveBinary', () => {
    it('returns configured binPath when accessible', async () => {
      accessMock.mockResolvedValue(undefined);

      const result = await service.resolveBinary(baseProvider);

      expect(result.success).toBe(true);
      expect(result.binaryPath).toBe(baseProvider.binPath);
      expect(result.source).toBe('configured');
      expect(accessMock).toHaveBeenCalledWith(baseProvider.binPath, expect.any(Number));
    });

    it("falls back to 'which' lookup when binPath missing", async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({ type: 'success', stdout: '/usr/bin/codex\n' });

      const provider = { ...baseProvider, name: 'codex', binPath: null };
      const result = await service.resolveBinary(provider);

      expect(fakeExecutor.calls[0].argv).toEqual(['which', 'codex']);
      expect(result.success).toBe(true);
      expect(result.binaryPath).toBe('/usr/bin/codex');
      expect(result.source).toBe('which');
    });

    it('returns failure when discovery fails', async () => {
      const provider = { ...baseProvider, name: 'codex', binPath: null };
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1 });

      const result = await service.resolveBinary(provider);

      expect(result.success).toBe(false);
      expect(result.message).toContain('Unable to resolve binary');
    });
  });

  describe('registerProvider', () => {
    it('runs registration command with resolved binary', async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'ok' });

      const result = await service.registerProvider(baseProvider, {
        endpoint: 'http://127.0.0.1:4000/mcp',
      });

      expect(result.success).toBe(true);
      expect(result.stdout).toContain('ok');
      expect(fakeExecutor.calls[0].argv).toEqual([
        baseProvider.binPath,
        'mcp',
        'add',
        '--transport',
        'http',
        'claude',
        'http://127.0.0.1:4000/mcp',
      ]);
      expect(fakeExecutor.calls[0].mode).toBe('pipe');
    });

    it('returns failure when command errors', async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1, stderr: 'spawn failed' });

      const result = await service.registerProvider(baseProvider, {
        endpoint: 'ws://localhost:4000',
      });

      expect(result.success).toBe(false);
    });
  });

  describe('listRegistrations', () => {
    it('executes list command and returns normalized entries', async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({
        type: 'success',
        stdout: 'devchain: http://127.0.0.1:3000/mcp (http) - ✓ Connected',
      });

      const result = await service.listRegistrations(baseProvider);
      expect(result.success).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toEqual({
        alias: 'devchain',
        endpoint: 'http://127.0.0.1:3000/mcp',
        transport: 'HTTP',
      });
      expect(fakeExecutor.calls[0].argv).toEqual([baseProvider.binPath, 'mcp', 'list']);
      expect(fakeExecutor.calls[0].mode).toBe('pipe');
    });

    it('returns empty entries on command failure', async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({ type: 'failure', exitCode: 1 });

      const result = await service.listRegistrations(baseProvider);
      expect(result.success).toBe(false);
      expect(result.entries).toEqual([]);
    });
  });

  describe('removeRegistration', () => {
    it('executes remove command with adapter', async () => {
      accessMock.mockResolvedValue(undefined);
      fakeExecutor.enqueueResponse({ type: 'success', stdout: 'removed' });

      const result = await service.removeRegistration(baseProvider, 'devchain');
      expect(result.success).toBe(true);
      expect(result.stdout).toContain('removed');
      expect(fakeExecutor.calls[0].argv).toEqual([
        baseProvider.binPath,
        'mcp',
        'remove',
        'devchain',
      ]);
    });
  });

  describe('unsupported provider handling', () => {
    const unsupportedProvider: Provider = {
      ...baseProvider,
      name: 'unsupported-provider',
    };

    beforeEach(() => {
      accessMock.mockResolvedValue(undefined);
    });

    it('registerProvider returns failure for unsupported provider', async () => {
      const result = await service.registerProvider(unsupportedProvider, {
        endpoint: 'http://127.0.0.1:3000/mcp',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('Unsupported provider');
      expect(result.message).toContain('unsupported-provider');
    });

    it('listRegistrations returns failure for unsupported provider', async () => {
      const result = await service.listRegistrations(unsupportedProvider);

      expect(result.success).toBe(false);
      expect(result.message).toContain('Unsupported provider');
      expect(result.entries).toEqual([]);
    });

    it('removeRegistration returns failure for unsupported provider', async () => {
      const result = await service.removeRegistration(unsupportedProvider, 'devchain');

      expect(result.success).toBe(false);
      expect(result.message).toContain('Unsupported provider');
    });
  });

  // ── Config-file mode (project_config) tests ────────────────────────

  describe('config-file mode — listRegistrations', () => {
    it('reads opencode.json and returns parsed entries', async () => {
      const configContent = JSON.stringify({
        mcp: {
          devchain: { type: 'remote', url: 'http://127.0.0.1:3000/mcp' },
        },
      });
      readFileMock.mockResolvedValue(configContent);

      const result = await service.listRegistrations(opencodeProvider, {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toEqual({
        alias: 'devchain',
        endpoint: 'http://127.0.0.1:3000/mcp',
        transport: 'REMOTE',
      });
      expect(readFileMock).toHaveBeenCalledWith('/projects/myapp/opencode.json', 'utf-8');
      expect(fakeExecutor.calls).toHaveLength(0);
    });

    it('returns success with empty entries when file not found', async () => {
      const enoent = new Error('ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      readFileMock.mockRejectedValue(enoent);

      const result = await service.listRegistrations(opencodeProvider, {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.entries).toEqual([]);
      expect(result.message).toContain('not found');
    });

    it('returns error for malformed JSON', async () => {
      readFileMock.mockResolvedValue('not valid json {{{');

      const result = await service.listRegistrations(opencodeProvider, {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('malformed JSON');
    });

    it('returns error when cwd is missing', async () => {
      const result = await service.listRegistrations(opencodeProvider);

      expect(result.success).toBe(false);
      expect(result.message).toContain('requires a project path');
    });
  });

  describe('config-file mode — registerProvider', () => {
    it('creates opencode.json if not exists', async () => {
      const enoent = new Error('ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      readFileMock.mockRejectedValue(enoent);

      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp', alias: 'devchain' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(true);
      expect(result.message).toContain('devchain');
      expect(writeFileMock).toHaveBeenCalledWith(
        '/projects/myapp/opencode.json.tmp',
        expect.stringContaining('"devchain"'),
        'utf-8',
      );
      expect(renameMock).toHaveBeenCalledWith(
        '/projects/myapp/opencode.json.tmp',
        '/projects/myapp/opencode.json',
      );
    });

    it('merges MCP entry preserving other config fields', async () => {
      const existingConfig = JSON.stringify({
        model: 'anthropic/claude-sonnet-4-5',
        mcp: {
          existing: { type: 'remote', url: 'http://other:8000/mcp' },
        },
        tools: { enabled: true },
      });
      readFileMock.mockResolvedValue(existingConfig);

      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp', alias: 'devchain' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(true);

      const writtenContent = writeFileMock.mock.calls[0][1] as string;
      const written = JSON.parse(writtenContent);
      expect(written.model).toBe('anthropic/claude-sonnet-4-5');
      expect(written.tools).toEqual({ enabled: true });
      expect(written.mcp.existing).toEqual({ type: 'remote', url: 'http://other:8000/mcp' });
      expect(written.mcp.devchain).toEqual({ type: 'remote', url: 'http://127.0.0.1:3000/mcp' });
    });

    it('returns error for malformed JSON (no destructive reset)', async () => {
      readFileMock.mockResolvedValue('broken json');

      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain('malformed JSON');
      expect(writeFileMock).not.toHaveBeenCalled();
      expect(renameMock).not.toHaveBeenCalled();
    });

    it('returns error when cwd is missing', async () => {
      const result = await service.registerProvider(opencodeProvider, {
        endpoint: 'http://127.0.0.1:3000/mcp',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('requires a project path');
    });
  });

  describe('config-file mode — removeRegistration', () => {
    it('removes alias and preserves other MCP entries', async () => {
      const existingConfig = JSON.stringify({
        model: 'google/gemini-2.5-pro',
        mcp: {
          devchain: { type: 'remote', url: 'http://127.0.0.1:3000/mcp' },
          other: { type: 'remote', url: 'http://other:8000/mcp' },
        },
      });
      readFileMock.mockResolvedValue(existingConfig);

      const result = await service.removeRegistration(opencodeProvider, 'devchain', {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('removed');

      const writtenContent = writeFileMock.mock.calls[0][1] as string;
      const written = JSON.parse(writtenContent);
      expect(written.model).toBe('google/gemini-2.5-pro');
      expect(written.mcp.devchain).toBeUndefined();
      expect(written.mcp.other).toEqual({ type: 'remote', url: 'http://other:8000/mcp' });
    });

    it('returns success when alias not found in config', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ mcp: {} }));

      const result = await service.removeRegistration(opencodeProvider, 'nonexistent', {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('not found');
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('returns success when file not found', async () => {
      const enoent = new Error('ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      readFileMock.mockRejectedValue(enoent);

      const result = await service.removeRegistration(opencodeProvider, 'devchain', {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('nothing to remove');
    });

    it.each([
      { name: 'returns error for malformed JSON', body: 'broken', message: 'malformed JSON' },
      {
        name: 'remove returns error when root is null',
        body: 'null',
        message: 'invalid root structure',
      },
      {
        name: 'remove returns error when root is a string',
        body: '"abc"',
        message: 'invalid root structure',
      },
      {
        name: 'remove returns error when root is an array',
        body: '[1, 2]',
        message: 'invalid root structure',
      },
    ])('$name', async ({ body, message }) => {
      readFileMock.mockResolvedValue(body);
      const result = await service.removeRegistration(opencodeProvider, 'devchain', {
        cwd: '/projects/myapp',
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain(message);
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('returns error when cwd is missing', async () => {
      const result = await service.removeRegistration(opencodeProvider, 'devchain');

      expect(result.success).toBe(false);
      expect(result.message).toContain('requires a project path');
    });
  });

  // ── Shape guard regression tests (isPlainRecord) ────────────────────

  describe('config-file mode — invalid mcp shape guards', () => {
    it('register returns error when mcp is a string', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ mcp: 'abc' }));

      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain('invalid "mcp" field');
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('register returns error when mcp is an array', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ mcp: [1, 2] }));

      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain('invalid "mcp" field');
    });

    it('remove returns error when mcp is a string', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ mcp: 'abc' }));

      const result = await service.removeRegistration(opencodeProvider, 'devchain', {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('invalid "mcp" field');
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('list returns empty entries when mcp is a string', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ mcp: 'abc' }));

      const result = await service.listRegistrations(opencodeProvider, {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.entries).toEqual([]);
    });
  });

  // ── Root JSON shape guard regression tests ──────────────────────────

  describe('config-file mode — invalid root JSON shape guards', () => {
    it.each([
      {
        name: 'register returns error when root is null',
        body: 'null',
        message: 'invalid root structure',
      },
      {
        name: 'register returns error when root is a string',
        body: '"abc"',
        message: 'invalid root structure',
      },
      {
        name: 'register returns error when root is an array',
        body: '[1, 2]',
        message: 'invalid root structure',
      },
    ])('$name', async ({ body, message }) => {
      readFileMock.mockResolvedValue(body);
      const result = await service.registerProvider(
        opencodeProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp' },
        { cwd: '/projects/myapp' },
      );
      expect(result.success).toBe(false);
      expect(result.message).toContain(message);
      expect(writeFileMock).not.toHaveBeenCalled();
    });
  });

  // ── Devin config-file mode (.devin/mcp_config.local.json, mcpServers root) ──
  // Devin uses config-file mode: `devin mcp remove` cannot touch foreign-config
  // entries, so CLI drift repair would abort a launch. These tests pin the
  // file-IO path.

  describe('devin config-file mode', () => {
    const devinConfigPath = path.join('/projects/myapp', '.devin', 'mcp_config.local.json');

    it('listRegistrations reads mcpServers and skips stdio entries (no CLI calls)', async () => {
      readFileMock.mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            devchain: { url: 'http://127.0.0.1:3000/mcp', transport: 'http' },
            teststdio: { command: 'echo', args: ['hello'], transport: 'stdio' },
          },
        }),
      );

      const result = await service.listRegistrations(devinProvider, {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      expect(result.entries).toEqual([
        { alias: 'devchain', endpoint: 'http://127.0.0.1:3000/mcp', transport: 'HTTP' },
      ]);
      expect(readFileMock).toHaveBeenCalledWith(devinConfigPath, 'utf-8');
      expect(fakeExecutor.calls).toHaveLength(0);
    });

    it('registerProvider writes the mcpServers entry and creates the .devin dir', async () => {
      const enoent = new Error('ENOENT') as NodeJS.ErrnoException;
      enoent.code = 'ENOENT';
      readFileMock.mockRejectedValue(enoent);

      const result = await service.registerProvider(
        devinProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp', alias: 'devchain' },
        { cwd: '/projects/myapp' },
      );

      expect(result.success).toBe(true);
      expect(fakeExecutor.calls).toHaveLength(0);
      // Fresh projects have no .devin/ dir — mkdir must run before the write.
      expect(mkdirMock).toHaveBeenCalledWith(path.dirname(devinConfigPath), {
        recursive: true,
      });
      expect(writeFileMock).toHaveBeenCalledWith(
        devinConfigPath + '.tmp',
        expect.any(String),
        'utf-8',
      );
      expect(renameMock).toHaveBeenCalledWith(devinConfigPath + '.tmp', devinConfigPath);

      const written = JSON.parse(writeFileMock.mock.calls[0][1] as string);
      expect(written.mcpServers.devchain).toEqual({
        url: 'http://127.0.0.1:3000/mcp',
        transport: 'http',
      });
      // The opencode-flat root key must NOT appear in a devin config.
      expect(written.mcp).toBeUndefined();
    });

    it('removeRegistration deletes the alias from mcpServers only', async () => {
      readFileMock.mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            devchain: { url: 'http://127.0.0.1:3000/mcp', transport: 'http' },
            other: { url: 'http://other:8000/mcp', transport: 'http' },
          },
        }),
      );

      const result = await service.removeRegistration(devinProvider, 'devchain', {
        cwd: '/projects/myapp',
      });

      expect(result.success).toBe(true);
      const written = JSON.parse(writeFileMock.mock.calls[0][1] as string);
      expect(written.mcpServers.devchain).toBeUndefined();
      expect(written.mcpServers.other).toEqual({
        url: 'http://other:8000/mcp',
        transport: 'http',
      });
    });

    it('ensureRegistration reports already_configured on endpoint match without CLI calls', async () => {
      readFileMock.mockResolvedValue(
        JSON.stringify({
          mcpServers: {
            devchain: { url: 'http://127.0.0.1:3000/mcp', transport: 'http' },
          },
        }),
      );

      const result = await service.ensureRegistration(
        devinProvider,
        { endpoint: 'http://127.0.0.1:3000/mcp', alias: 'devchain' },
        { cwd: '/projects/myapp' },
      );

      expect(result).toEqual({ success: true, action: 'already_configured' });
      expect(fakeExecutor.calls).toHaveLength(0);
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('returns error when cwd is missing (config-file providers require project path)', async () => {
      const result = await service.registerProvider(devinProvider, {
        endpoint: 'http://127.0.0.1:3000/mcp',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('requires a project path');
    });
  });
});
