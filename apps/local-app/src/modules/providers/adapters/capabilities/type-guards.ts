import type {
  ProviderAdapter,
  McpServerEntry,
  AddMcpServerOptions,
} from '../provider-adapter.interface';
import type { AutoCompactCapability } from './auto-compact.capability';
import type { EffortCapability } from './effort.capability';
import type { HookCapability } from './hook.capability';
import type { ProjectProvisioningCapability } from './project-provisioning.capability';
import type { ProjectMcpSettingsCapability } from './project-mcp-settings.capability';
import type { ProviderPluginCapability } from './provider-plugin.capability';
import type { TranscriptDiscoveryCapability } from './transcript-discovery.capability';
import type { SessionCommandCapability } from './session-command.capability';
import type { SessionForkCapability } from './session-fork.capability';
export type { AutoCompactCapability, AutoCompactProviderState } from './auto-compact.capability';
export type { EffortCapability } from './effort.capability';
export type { HookCapability, HookEnvContext } from './hook.capability';
export type {
  ProjectProvisioningCapability,
  ProjectProvisioningContext,
  ProvisioningResult,
  ProvisioningWarningItem,
} from './project-provisioning.capability';
export type { ProjectMcpSettingsCapability } from './project-mcp-settings.capability';
export type {
  ProviderPluginCapability,
  ProviderPluginCatalogResult,
  ProviderPluginCatalogSource,
} from './provider-plugin.capability';
export type { TranscriptDiscoveryCapability } from './transcript-discovery.capability';
export type { SessionCommandCapability } from './session-command.capability';
export type {
  CreateSessionSavePointInput,
  ForkResumeInput,
  PrepareSessionForkLaunchInput,
  ProviderSessionTranscript,
  SessionForkCapability,
  SessionForkLaunchResult,
  SessionSavePointCopy,
} from './session-fork.capability';

/**
 * Result of a best-effort, non-blocking authentication probe. `authenticated`
 * is a HINT (false-negatives possible when a provider authenticates via an OS
 * keyring devchain can't cheaply inspect), so consumers surface a WARNING — they
 * never hard-block launch on it. `remediation` is the actionable fix to show.
 */
export interface AuthProbeResult {
  authenticated: boolean;
  remediation: string;
}

/**
 * A provider that exposes a cheap, best-effort auth-state probe for preflight.
 * Adopter: Copilot (S1 — no `login --status` command; probes env tokens +
 * `~/.copilot/config.json` `loggedInUsers[]`).
 */
export interface AuthProbeCapability {
  probeAuth(): Promise<AuthProbeResult>;
}

export function isAuthProbeCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & AuthProbeCapability {
  return 'probeAuth' in adapter;
}

export interface ConfigFileMcpCapability {
  readonly configFileName: string;
  /**
   * Root key of the MCP server map inside the config file. Defaults to `'mcp'`
   * (opencode-flat `{ "mcp": { … } }`); providers whose config nests servers
   * under a different key declare it here — devin uses `'mcpServers'`
   * (`{ "mcpServers": { "<name>": { "url": …, "transport": "http" } } }`).
   */
  readonly mcpConfigRootKey?: string;
  /**
   * The config file is JSON with comments. Writes then edit only the DevChain
   * entry in place, so user comments and formatting survive; without this flag
   * the file is strict JSON and is re-serialized whole.
   */
  readonly configFileAllowsComments?: boolean;
  /**
   * The config file is machine-local (it holds DevChain's loopback MCP URL).
   * After each DevChain write, `configFileName` goes into the repository's git
   * exclude file, so `git add -A` never commits it. Unset keeps the file
   * visible to git (opencode.json).
   */
  readonly excludeConfigFileFromGit?: boolean;
  parseProjectConfig(content: string): McpServerEntry[];
  buildMcpConfigEntry(options: AddMcpServerOptions): {
    key: string;
    value: Record<string, unknown>;
  };
}

export function isConfigFileMcpCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & ConfigFileMcpCapability {
  return (
    'configFileName' in adapter &&
    'parseProjectConfig' in adapter &&
    'buildMcpConfigEntry' in adapter
  );
}

export interface McpCliCapability {
  readonly mcpProjectRegistrationStrategy?: 'list_then_add' | 'upsert';
  addMcpServer(options: AddMcpServerOptions): string[];
  listMcpServers(): string[];
  removeMcpServer(alias: string): string[];
  parseListOutput(stdout: string, stderr?: string): McpServerEntry[];
}

export function isMcpCli(adapter: ProviderAdapter): adapter is ProviderAdapter & McpCliCapability {
  return (adapter as unknown as Record<string, unknown>).mcpMode !== 'project_config';
}

/**
 * Marks a provider whose MCP servers live in a single HOME-global JSON config
 * file (not a project-local file, and not a CLI `mcp add` subcommand). Today's
 * adopter is Antigravity (`agy`), which reads `~/.gemini/config/mcp_config.json`
 * with a windsurf-style `{ "mcpServers": { "<name>": { "serverUrl": … } } }`
 * shape — distinct from the opencode-flat `{ "mcp": { "<alias>": … } }` project
 * config (different root key, `serverUrl` transport field, and a home-global
 * location). `McpRegistrationPort` routes these adapters to the dedicated
 * `AntigravityMcpRegistrationAdapter` (the file IO + `mcpServers` merge), which
 * delegates the schema specifics back to these two methods.
 *
 * Two-adapter rule: this is a real port adapter (a third `McpRegistrationAdapter`
 * alongside CLI + ConfigFile), not a speculative capability.
 */
export interface GlobalMcpConfigCapability {
  /** Parse the global MCP config file content into discovered server entries. */
  parseGlobalMcpConfig(content: string): McpServerEntry[];
  /** Build the per-server entry to write under the config's `mcpServers` map. */
  buildGlobalMcpServerEntry(options: AddMcpServerOptions): {
    key: string;
    value: Record<string, unknown>;
  };
}

export function isGlobalMcpConfigCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & GlobalMcpConfigCapability {
  return 'parseGlobalMcpConfig' in adapter && 'buildGlobalMcpServerEntry' in adapter;
}

export function isAutoCompactCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & AutoCompactCapability {
  return 'applyAutoCompactConfig' in adapter;
}

export function isEffortCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & EffortCapability {
  return 'applyEffort' in adapter;
}

export function isHookCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & HookCapability {
  return 'hooksEnabled' in adapter;
}

export function isProjectProvisioningCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & ProjectProvisioningCapability {
  return 'provisionProjectPath' in adapter;
}

export function isTranscriptDiscoveryCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & TranscriptDiscoveryCapability {
  return 'transcriptDiscoveryStrategy' in adapter;
}

/** The provider writes its transcript only after a turn ends (for example Devin). */
export function transcriptAppearsAfterTurn(adapter: ProviderAdapter | undefined): boolean {
  return (
    adapter !== undefined &&
    isTranscriptDiscoveryCapable(adapter) &&
    adapter.transcriptAppearsAfterTurn === true
  );
}

export function isSessionCommandCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & SessionCommandCapability {
  return 'sessionCommands' in adapter;
}

export function isSessionForkCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & SessionForkCapability {
  return (
    'createSavePoint' in adapter &&
    typeof adapter.createSavePoint === 'function' &&
    'prepareForkLaunch' in adapter &&
    typeof adapter.prepareForkLaunch === 'function'
  );
}

export function isProviderPluginCapable(
  adapter: ProviderAdapter,
): adapter is ProviderAdapter & ProviderPluginCapability {
  return 'providerPluginCatalog' in adapter && 'installProviderPlugin' in adapter;
}

export function isProjectMcpSettingsCapable(
  adapter: unknown,
): adapter is ProjectMcpSettingsCapability {
  return typeof (adapter as Record<string, unknown>).ensureProjectSettings === 'function';
}
