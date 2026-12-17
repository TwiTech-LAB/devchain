import { claudeTrackMcp } from './track-mcp';
import { forkDestination } from './fork-destination';
import { getProviderCliNoUpdateOptions } from './provider-cli-policy';
import { Injectable } from '@nestjs/common';
import { CLAUDE_TRAITS } from './claude.traits';
import { randomUUID } from 'crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { encodeClaudeProjectPath } from '../../../common/claude-project-path';
import { dirname, join } from 'path';
import { IOError } from '../../../common/errors/error-types';
import type {
  ProviderAdapter,
  AddMcpServerOptions,
  McpServerEntry,
  LaunchInitialPromptBehavior,
  RuntimePromptBehavior,
  TerminalOutputBehavior,
  BuildLaunchArgsInput,
} from './provider-adapter.interface';
import type {
  McpCliCapability,
  AutoCompactCapability,
  AutoCompactProviderState,
  EffortCapability,
  HookCapability,
  HookEnvContext,
  TranscriptDiscoveryCapability,
  ProjectMcpSettingsCapability,
  ProjectProvisioningCapability,
  ProvisioningResult,
  ProviderPluginCapability,
  ProviderPluginCatalogSource,
  SessionCommandCapability,
} from './capabilities';
import type {
  CreateSessionSavePointInput,
  ForkResumeInput,
  PrepareSessionForkLaunchInput,
  ProviderSessionTranscript,
  SessionSavePointCopy,
  SessionForkCapability,
  SessionForkLaunchResult,
} from './capabilities/session-fork.capability';
import { SESSION_START_SOURCE_ENV } from './capabilities/hook.capability';
import type { ProviderPluginCatalogEntry } from '../dtos/provider-plugin.dto';
import {
  isRecord,
  optionalBoolean,
  optionalNumber,
  optionalString,
  parseProviderPluginCatalogPayload,
  parseQualifiedPluginId,
  requireString,
} from './plugin-catalog.utils';

import { stripFlag } from '../utils/profile-options';
import { stripPositionalPrompt } from './fork-profile-options';

interface ClaudeSettingsLocal {
  permissions?: {
    allow?: string[];
    deny?: string[];
    ask?: string[];
  };
  [key: string]: unknown;
}

function trustProvisioningFailure(message: string): ProvisioningResult {
  return {
    success: false,
    warnings: [
      {
        source: 'claude_project_trust',
        level: 'warn',
        message,
        code: 'CLAUDE_TRUST_PROVISION_FAILED',
      },
    ],
  };
}

function rewriteTranscriptSessionId(line: string, sessionId: string, destination?: string): string {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    throw new IOError('Invalid JSON record in Claude transcript');
  }
  if (!isRecord(record)) {
    throw new IOError('Invalid JSON record in Claude transcript');
  }
  if (destination && typeof record.cwd === 'string') record.cwd = destination;
  return JSON.stringify({ ...record, sessionId });
}

@Injectable()
export class ClaudeAdapter
  implements
    ProviderAdapter,
    McpCliCapability,
    AutoCompactCapability,
    EffortCapability,
    HookCapability,
    TranscriptDiscoveryCapability,
    ProjectMcpSettingsCapability,
    ProjectProvisioningCapability,
    ProviderPluginCapability,
    SessionCommandCapability,
    SessionForkCapability
{
  readonly providerName = 'claude';
  readonly trackMcp = claudeTrackMcp;
  readonly traits = CLAUDE_TRAITS;
  readonly sessionCommands = { compact: '/compact' } as const;
  // DevChain runs Claude as a line-streaming provider (alt-screen stripped, LF
  // normalized), so every launch forces the classic renderer. Claude checks this
  // env before the `tui` setting, CLAUDE_CODE_NO_FLICKER=1, and its fresh-install
  // and server-flag fullscreen defaults. It also covers launches that get no
  // DevChain `--settings` file (e.g. configs with ANTHROPIC_BASE_URL).
  readonly launchEnv = {
    ...getProviderCliNoUpdateOptions(this.providerName).env,
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
  };

  // Effort (`--effort <value>`): Claude's CLI accepts these and falls back
  // gracefully on unsupported values, so `max` is still seeded even though it is
  // model/CLI-dependent. Static seed/endpoint metadata — not derived at launch.
  readonly defaultEffortValues = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

  readonly launchInitialPromptBehavior: LaunchInitialPromptBehavior = {
    preKeys: ['Enter'],
    preDelayMs: 2000,
  };

  // Claude Code gives a collapsed paste to the model as untrusted `<pasted_content>`,
  // so DevChain pastes need the typed follow note to count as the user's message.
  readonly runtimePromptBehavior: RuntimePromptBehavior = {
    followNote: true,
    inputPromptMarker: '❯',
  };

  // Claude's fullscreen renderer previously needed raw LF handling while
  // CLAUDE_CODE_NO_FLICKER was forced. With that env removed, normalize LF like
  // other providers so xterm receives CRLF replay semantics consistently.
  readonly terminalOutputBehavior: TerminalOutputBehavior = { rawLineEndings: false };

  // Claude's fullscreen renderer takes a degraded code path when it detects $TMUX
  // (cell-diff updates without ESC[K cleanup, leaving stale cells that drift into
  // scrollback). Unsetting both vars forces the full non-multiplexer renderer.
  readonly launchUnsetEnv = ['TMUX', 'TMUX_PANE'] as const;

  readonly transcriptDiscoveryStrategy = 'first' as const;
  readonly transcriptContentSearchMaxBytes = 16_384;

  readonly hooksEnabled = true as const;
  readonly hooksProvideTranscriptPath = true;
  readonly managedHookEnvKeys = [SESSION_START_SOURCE_ENV] as const;
  readonly forkReadsSavePointTranscript = true;

  providerPluginCatalog(): ProviderPluginCatalogSource {
    return {
      transport: 'cli',
      args: ['plugin', 'list', '--available', '--json'],
      parse: (stdout) => ({ entries: this.parseProviderPluginCatalog(stdout), warnings: [] }),
    };
  }

  installProviderPlugin(pluginId: string): string[] {
    return ['plugin', 'install', pluginId, '--scope', 'user'];
  }

  parseProviderPluginCatalog(stdout: string): ProviderPluginCatalogEntry[] {
    const payload = parseProviderPluginCatalogPayload(stdout, this.providerName);
    const entries = new Map<string, ProviderPluginCatalogEntry>();

    for (const available of payload.available) {
      const pluginId = requireString(available, 'pluginId', 'Claude available plugin');
      entries.set(pluginId, {
        pluginId,
        name: requireString(available, 'name', `Claude plugin ${pluginId}`),
        description: optionalString(available, 'description'),
        marketplaceName: optionalString(available, 'marketplaceName'),
        version: optionalString(available, 'version'),
        installed: false,
        available: true,
        providerEnabled: false,
        installationScopes: [],
        installCount: optionalNumber(available, 'installCount'),
        installPolicy: null,
        authPolicy: null,
      });
    }

    for (const installed of payload.installed) {
      const pluginId = requireString(installed, 'id', 'Claude installed plugin');
      const existing = entries.get(pluginId);
      const identity = parseQualifiedPluginId(pluginId);
      const scope = optionalString(installed, 'scope');
      const installationScopes = existing ? [...existing.installationScopes] : [];
      if (scope && !installationScopes.includes(scope)) {
        installationScopes.push(scope);
      }

      entries.set(pluginId, {
        pluginId,
        name: existing?.name ?? identity.name,
        description: existing?.description ?? null,
        marketplaceName: existing?.marketplaceName ?? identity.marketplaceName,
        version: optionalString(installed, 'version') ?? existing?.version ?? null,
        installed: true,
        available: existing?.available ?? false,
        providerEnabled:
          (existing?.providerEnabled ?? false) || optionalBoolean(installed, 'enabled'),
        installationScopes,
        installCount: existing?.installCount ?? null,
        installPolicy: null,
        authPolicy: null,
      });
    }

    return [...entries.values()];
  }

  buildHookEnv(context: HookEnvContext): Record<string, string> {
    return {
      DEVCHAIN_API_URL: context.apiUrl,
      DEVCHAIN_PROJECT_ID: context.projectId,
      DEVCHAIN_AGENT_ID: context.agentId,
      DEVCHAIN_SESSION_ID: context.sessionId,
      DEVCHAIN_TMUX_SESSION_NAME: context.tmuxSessionName,
      ...(context.sessionStartSource && {
        [SESSION_START_SOURCE_ENV]: context.sessionStartSource,
      }),
    };
  }

  applyAutoCompactConfig(
    args: string[],
    env: Record<string, string>,
    provider: AutoCompactProviderState,
  ): { argv: string[]; env: Record<string, string> } {
    const resultEnv = { ...env };

    if (
      resultEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === undefined &&
      provider.autoCompactThreshold != null
    ) {
      resultEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(provider.autoCompactThreshold);
    }

    return { argv: [...args], env: resultEnv };
  }

  applyEffort(
    args: string[],
    env: Record<string, string>,
    effortValue: string,
  ): { argv: string[]; env: Record<string, string> } {
    // Strip any raw `--effort` (both `--effort v` and `--effort=v` forms) so the
    // structured value can't be contradicted, then inject the native flag. Env is
    // untouched (Claude's effort is an argv flag, not an env overlay).
    const stripped = stripFlag(args, '--effort');
    return { argv: ['--effort', effortValue, ...stripped], env };
  }

  async evaluateAutoCompactConfig(): Promise<{ enabled: boolean; reason?: string }> {
    const { checkAutoCompactConfig } = await import('../utils/claude-config');
    const { autoCompactEnabled, configState } = await checkAutoCompactConfig();
    if (configState === 'malformed') {
      return { enabled: true };
    }
    return {
      enabled: autoCompactEnabled,
      reason: autoCompactEnabled ? undefined : 'auto_compact_disabled',
    };
  }

  async ensureProjectSettings(projectPath: string): Promise<void> {
    const settingsDir = join(projectPath, '.claude');
    const settingsPath = join(settingsDir, 'settings.local.json');
    const permission = 'mcp__devchain';

    await mkdir(settingsDir, { recursive: true });

    let content = '';
    try {
      content = await readFile(settingsPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    // A file that cannot be merged without losing user content stays untouched; the caller
    // reports the error as a non-fatal warning.
    let settings: ClaudeSettingsLocal = {};
    if (content.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error(`${settingsPath} is not valid JSON; left unchanged`);
      }
      if (!isRecord(parsed)) {
        throw new Error(`${settingsPath} root is not an object; left unchanged`);
      }
      settings = parsed as ClaudeSettingsLocal;
    }

    if (settings.permissions === undefined) {
      settings.permissions = { allow: [], deny: [], ask: [] };
    }
    if (!isRecord(settings.permissions)) {
      throw new Error(`${settingsPath} "permissions" is not an object; left unchanged`);
    }
    if (settings.permissions.allow === undefined) {
      settings.permissions.allow = [];
    }
    if (!Array.isArray(settings.permissions.allow)) {
      throw new Error(`${settingsPath} "permissions.allow" is not a list; left unchanged`);
    }

    if (!settings.permissions.allow.includes(permission)) {
      settings.permissions.allow.push(permission);
      await writeFile(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
    }
  }

  /**
   * ProjectProvisioningCapability — record workspace trust in ~/.claude.json so
   * Claude skips its trust dialog. Trust-only by design: no MCP discovery,
   * registration, or `.claude/settings.local.json` writes happen here. Never
   * throws: a trust failure is surfaced as a fixed-code provisioning warning
   * and Claude's own trust dialog remains the fallback. Workspace trust is
   * separate from launch permission flags; the CLI needs it before the first prompt.
   */
  async provisionProjectPath(projectPath: string): Promise<ProvisioningResult> {
    try {
      const { ensureClaudeProjectTrusted } = await import('../utils/claude-config');
      const result = await ensureClaudeProjectTrusted(projectPath);
      if (result.success) {
        return { success: true, warnings: [] };
      }
      const message =
        result.errorType === 'invalid_config'
          ? 'Invalid Claude config: malformed or unsupported structure'
          : (result.error ?? 'Claude project trust provisioning failed');
      return trustProvisioningFailure(message);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return trustProvisioningFailure(message);
    }
  }

  addMcpServer(options: AddMcpServerOptions): string[] {
    const alias = options.alias ?? this.providerName;
    const args = ['mcp', 'add', '--transport', 'http', alias, options.endpoint];
    if (options.extraArgs?.length) {
      args.push(...options.extraArgs);
    }
    return args;
  }

  listMcpServers(): string[] {
    return ['mcp', 'list'];
  }

  removeMcpServer(alias: string): string[] {
    return ['mcp', 'remove', alias];
  }

  buildLaunchArgs({ mode, providerSessionId, profileOptionArgs }: BuildLaunchArgsInput): {
    argv: string[];
  } {
    if (mode === 'restore') {
      return { argv: ['--resume', providerSessionId!, ...profileOptionArgs] };
    }
    return { argv: [...profileOptionArgs] };
  }

  async createSavePoint({
    transcriptPath,
  }: CreateSessionSavePointInput): Promise<SessionSavePointCopy> {
    const copy = await this.copyTranscript(transcriptPath, randomUUID());
    return { ...copy, discardUnboundTranscript: () => rm(copy.transcriptPath, { force: true }) };
  }

  private async copyTranscript(
    transcriptPath: string,
    providerSessionId: string,
    destination?: string,
  ): Promise<ProviderSessionTranscript> {
    const source = await readFile(transcriptPath, 'utf8');
    const lastNewline = source.lastIndexOf('\n');
    const lines = source
      .slice(0, Math.max(0, lastNewline))
      .split('\n')
      .filter((line) => line.trim());
    if (lines.length === 0) {
      throw new IOError('Claude transcript has no complete records to save');
    }

    const projectDir = destination
      ? join(dirname(dirname(transcriptPath)), encodeClaudeProjectPath(destination))
      : dirname(transcriptPath);
    if (destination) await mkdir(projectDir, { recursive: true, mode: 0o700 });
    const savedPath = join(projectDir, `${providerSessionId}.jsonl`);
    const tempPath = `${savedPath}.${randomUUID()}.tmp`;
    const content = lines
      .map((line) => rewriteTranscriptSessionId(line, providerSessionId, destination))
      .join('\n');

    try {
      await writeFile(tempPath, `${content}\n`, { mode: 0o600, flag: 'wx' });
      await rename(tempPath, savedPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { providerSessionId, transcriptPath: savedPath };
  }

  readonly trackForkConflicts =
    /^(?:-w|-r|--(?:worktree|resume|session-id|fork-session|continue|cloud|teleport|from-pr)(?:=|$)|-c$)/;

  buildForkResumeArgs(input: ForkResumeInput, providerSessionId: string) {
    return this.buildLaunchArgs({
      mode: 'restore',
      providerSessionId,
      profileOptionArgs: stripPositionalPrompt(input.profileOptionArgs, {
        valueFlags: [
          '--agent',
          '--agents',
          '--append-system-prompt',
          '--append-system-prompt-file',
          '--autocompact',
          '--debug-file',
          '--effort',
          '--environment',
          '--fallback-model',
          '--input-format',
          '--json-schema',
          '--max-budget-usd',
          '--model',
          '-n',
          '--name',
          '--output-format',
          '--permission-mode',
          '--permission-prompts',
          '--plugin-dir',
          '--plugin-url',
          '--remote-control-session-name-prefix',
          '--session-id',
          '--setting-sources',
          '--settings',
          '--system-prompt',
          '--system-prompt-file',
          '--system-prompt-snapshot',
        ],
        optionalValueFlags: [
          '--cloud',
          '-d',
          '--debug',
          '--from-pr',
          '--prompt-suggestions',
          '--remote-control',
          '-r',
          '--resume',
          '--teleport',
          '-w',
          '--worktree',
        ],
        variadicPromptFlags: ['--file', '-p', '--print'],
        variadicFlags: [
          '--add-dir',
          '--allowedTools',
          '--allowed-tools',
          '--betas',
          '--disallowedTools',
          '--disallowed-tools',
          '--mcp-config',
          '--tools',
        ],
      }),
    });
  }

  async prepareForkLaunch(input: PrepareSessionForkLaunchInput): Promise<SessionForkLaunchResult> {
    const { transcriptPath } = input;
    const destination = await forkDestination(input, this.trackForkConflicts);
    const copyId = randomUUID();
    const { argv } = this.buildForkResumeArgs(input, copyId);
    const child = await this.copyTranscript(transcriptPath, copyId, destination);
    return {
      argv,
      ...child,
      discardUnboundTranscript: () => rm(child.transcriptPath, { force: true }),
    };
  }

  parseListOutput(stdout: string, _stderr?: string): McpServerEntry[] {
    // Claude CLI output format:
    // Checking MCP server health...
    //
    // devchain: http://127.0.0.1:3000/mcp (HTTP) - ✓ Connected
    // claude: ws://127.0.0.1:4000 (HTTP) - ✗ Failed to connect
    const entries: McpServerEntry[] = [];
    const lines = stdout.split('\n').filter((line) => line.trim().length > 0);

    for (const line of lines) {
      // Skip header lines (e.g., "Checking MCP server health...")
      if (line.toLowerCase().startsWith('checking')) {
        continue;
      }

      // Parse format: "alias: endpoint (transport) - status"
      const match = line.match(/^(\S+):\s+(\S+)\s+\(([^)]+)\)/);
      if (match) {
        const [, alias, endpoint, transport] = match;
        entries.push({
          alias,
          endpoint,
          transport: transport.toUpperCase(),
        });
      }
    }

    return entries;
  }
}
