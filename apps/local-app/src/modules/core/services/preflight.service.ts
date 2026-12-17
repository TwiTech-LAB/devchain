import { Injectable, Inject } from '@nestjs/common';
import { access, constants, lstat, mkdir, stat } from 'fs/promises';
import { createLogger } from '../../../common/logging/logger';
import { ValidationError } from '../../../common/errors/error-types';
import * as path from 'path';
import {
  STORAGE_SERVICE,
  type StorageService,
  type AgentStorage,
  type ProfileProviderConfigStorage,
  type ProjectStorage,
} from '../../storage/interfaces/storage.interface';
import type {
  AgentProfile,
  Provider,
  ProfileProviderConfig,
} from '../../storage/models/domain.models';
import {
  resolveAgentWorkingFolder,
  type WorkingFolderStorage,
} from '../../storage/models/agent-working-folder';
import { trackScopeFor } from '../../storage/models/track-scope';
import {
  validateEnvKey,
  validateEnvValue,
  EnvBuilderError,
} from '../../providers/utils/env-builder';
import { McpProviderRegistrationService } from '../../providers/services/mcp-provider-registration.service';
import { parseProfileOptions, ProfileOptionsError } from '../../providers/utils/profile-options';
import { ProviderAdapterFactory, isMcpCli, isAuthProbeCapable } from '../../providers/adapters';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import {
  CONTEXT_WINDOW_ENV_KEY,
  parseContextWindowEnv,
} from '../../runtime-context-capture/context-window-policy';
import { MAX_RUNTIME_CONTEXT_WINDOW_TOKENS } from '../../runtime-context-capture/runtime-context-capture.types';

const logger = createLogger('PreflightService');

type PreflightConfig = Pick<ProfileProviderConfig, 'id' | 'env' | 'options'>;

interface SessionPreflight {
  forkTrackId?: string;
  providerOverride: Provider;
  config: PreflightConfig;
  env: Readonly<Record<string, string>>;
  /** Repeat only the provider checks after an MCP repair. */
  recheck?: boolean;
  /** Check directory access without creating the preflight directory. */
  readOnlyWorkspace?: boolean;
}

/** A provider to check, with the profiles, configs and agents of the project that use it. */
interface ProviderInfo {
  provider: Provider;
  profiles: AgentProfile[];
  configs: PreflightConfig[];
  agentNames: string[];
}

export interface PreflightCheck {
  name: string;
  status: 'pass' | 'fail' | 'warn';
  message: string;
  details?: string;
}

export interface ProviderCheck {
  id: string;
  name: string;
  status: 'pass' | 'fail' | 'warn';
  message: string;
  details?: string;
  binPath: string | null;
  binaryStatus: 'pass' | 'fail' | 'warn';
  binaryMessage: string;
  binaryDetails?: string;
  mcpStatus?: 'pass' | 'fail' | 'warn';
  mcpMessage?: string;
  mcpDetails?: string;
  mcpEndpoint?: string | null;
  /** Config details when validated via agent's providerConfigId */
  configId?: string;
  configEnvStatus?: 'pass' | 'fail' | 'warn';
  configEnvMessage?: string;
  configOptionsStatus?: 'fail';
  providerEnvStatus?: 'pass' | 'fail' | 'warn';
  providerEnvMessage?: string;
  /** Agent names using this provider */
  usedByAgents?: string[];
  /** True when MCP verification requires a project to be selected (e.g. project_config mode) */
  requiresProjectContext?: boolean;
}

export interface PreflightResult {
  overall: 'pass' | 'fail' | 'warn';
  checks: PreflightCheck[];
  providers: ProviderCheck[];
  supportedMcpProviders: string[];
  timestamp: string;
}

/** The explicit test-mode bypass: preflight then passes without checking anything. */
export function isPreflightSkipped(): boolean {
  return process.env.SKIP_PREFLIGHT === '1';
}

/**
 * PreflightService
 * Performs system checks before allowing session start
 */
@Injectable()
export class PreflightService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentStorage &
      ProfileProviderConfigStorage &
      ProjectStorage &
      WorkingFolderStorage &
      Pick<StorageService, 'listProviders' | 'listProvidersByIds' | 'isForkTrack'>,
    private readonly mcpRegistration: McpProviderRegistrationService,
    private readonly adapterFactory: ProviderAdapterFactory,
    private readonly executor: ProcessExecutor,
  ) {}

  /**
   * Collect provider info from project's agents.
   * Returns a map of providerId → { provider, profiles, configs, agentNames }
   *
   * Uses batch loading to avoid N+1 query patterns:
   * - Batch-loads all provider configs by IDs
   * - Batch-loads all providers by IDs
   */
  private async collectProviderInfoFromAgents(
    projectId: string | null | undefined,
    trackId?: string,
  ): Promise<Map<string, ProviderInfo>> {
    const providerMap = new Map<string, ProviderInfo>();

    // If no projectId, fall back to validating all providers
    // Note: Profile-provider relationship now determined via profile_provider_configs
    if (!projectId) {
      const providersResult = await this.storage.listProviders();
      const allConfigs = await this.storage.listAllProfileProviderConfigs();
      for (const provider of providersResult.items) {
        // Get profiles that have configs for this provider
        const providerConfigs = allConfigs.filter((c) => c.providerId === provider.id);
        providerMap.set(provider.id, {
          provider,
          profiles: [], // Profiles no longer directly linked to providers
          configs: providerConfigs,
          agentNames: [],
        });
      }
      return providerMap;
    }

    // Get agents for the project
    const agentsResult = await this.storage.listAgents(projectId, trackScopeFor(trackId));
    const agents = agentsResult.items;

    // Collect distinct config IDs from agents
    const configIds = [
      ...new Set(agents.filter((a) => a.providerConfigId).map((a) => a.providerConfigId)),
    ];

    if (configIds.length === 0) {
      // No agents with configs
      return providerMap;
    }

    // Batch-load all configs in a single query
    const configs = await this.storage.listProfileProviderConfigsByIds(configIds);
    const configMap = new Map(configs.map((c) => [c.id, c]));

    // Collect distinct provider IDs from configs
    const providerIds = [...new Set(configs.map((c) => c.providerId))];

    // Batch-load all providers in a single query
    const providers = await this.storage.listProvidersByIds(providerIds);
    const providerLookup = new Map(providers.map((p) => [p.id, p]));

    // Build the result map using in-memory lookups
    for (const agent of agents) {
      if (!agent.providerConfigId) {
        logger.warn({ agentId: agent.id }, 'Agent has no providerConfigId');
        continue;
      }

      const config = configMap.get(agent.providerConfigId);
      if (!config) {
        logger.warn({ agentId: agent.id, configId: agent.providerConfigId }, 'Config not found');
        continue;
      }

      const providerId = config.providerId;
      const provider = providerLookup.get(providerId);
      if (!provider) {
        logger.warn({ agentId: agent.id, providerId }, 'Provider not found');
        continue;
      }

      // Add to map
      if (!providerMap.has(providerId)) {
        providerMap.set(providerId, {
          provider,
          profiles: [],
          configs: [],
          agentNames: [],
        });
      }

      const info = providerMap.get(providerId)!;
      info.agentNames.push(agent.name);

      // Add config to the list if not already present
      if (!info.configs.some((c) => c.id === config.id)) {
        info.configs.push(config);
      }
    }

    return providerMap;
  }

  /**
   * Collect all registered providers for a project, regardless of agent usage.
   * Returns a map of providerId → { provider, profiles, configs, agentNames }
   *
   * Used by the includeAllProviders path so the Providers page sees every
   * registered provider without cross-project config leakage from
   * listAllProfileProviderConfigs().
   */
  private async collectAllProvidersForProject(
    projectId?: string | null,
    trackId?: string,
  ): Promise<Map<string, ProviderInfo>> {
    const providerMap = new Map<string, ProviderInfo>();

    const providersResult = await this.storage.listProviders();

    if (!projectId) {
      for (const provider of providersResult.items) {
        providerMap.set(provider.id, { provider, profiles: [], configs: [], agentNames: [] });
      }
      return providerMap;
    }

    // Seed every provider with empty lists; agent-used ones get populated below
    for (const provider of providersResult.items) {
      providerMap.set(provider.id, { provider, profiles: [], configs: [], agentNames: [] });
    }

    const agentsResult = await this.storage.listAgents(projectId, trackScopeFor(trackId));
    const agents = agentsResult.items;

    const configIds = [
      ...new Set(agents.filter((a) => a.providerConfigId).map((a) => a.providerConfigId)),
    ];

    if (configIds.length === 0) {
      return providerMap;
    }

    const configs = await this.storage.listProfileProviderConfigsByIds(configIds);
    const configMap = new Map(configs.map((c) => [c.id, c]));

    for (const agent of agents) {
      if (!agent.providerConfigId) continue;
      const config = configMap.get(agent.providerConfigId);
      if (!config) continue;
      const info = providerMap.get(config.providerId);
      if (!info) continue;
      info.agentNames.push(agent.name);
      if (!info.configs.some((c) => c.id === config.id)) {
        info.configs.push(config);
      }
    }

    return providerMap;
  }

  /** With a session, check only its own provider and config in the session environment. */
  async runChecks(
    projectPath?: string,
    opts?: {
      includeAllProviders?: boolean;
      session?: SessionPreflight;
      projectId?: string;
      trackId?: string;
    },
  ): Promise<PreflightResult> {
    const trackId = opts?.trackId;
    if (trackId && !opts?.projectId) {
      throw new ValidationError('Track preflight requires projectId.');
    }
    if (trackId && projectPath !== undefined) {
      throw new ValidationError('Use projectId and trackId for track preflight.');
    }
    // Legacy callers can send projectId as routing metadata alongside projectPath.
    let scopedProjectId = projectPath === undefined ? opts?.projectId : undefined;
    if (scopedProjectId) {
      const project = await this.storage.getProject(scopedProjectId);
      projectPath = await resolveAgentWorkingFolder(this.storage, project, trackId);
    }

    if (isPreflightSkipped()) {
      return {
        overall: 'pass',
        checks: [
          {
            name: 'preflight',
            status: 'pass',
            message: 'Preflight checks skipped (test mode)',
          },
        ],
        providers: [],
        supportedMcpProviders: this.adapterFactory.getSupportedProviders(),
        timestamp: new Date().toISOString(),
      };
    }

    logger.info({ projectPath }, 'Running preflight checks');

    const checks: PreflightCheck[] = [];
    const providerChecks: ProviderCheck[] = [];

    const session = opts?.session;
    const forkTrackId =
      session?.forkTrackId ??
      (trackId && (await this.storage.isForkTrack(trackId)) ? trackId : undefined);
    const includeAllProviders = !session && opts?.includeAllProviders === true;
    const checkSystem = !includeAllProviders && !session?.recheck;

    // Check tmux (skipped when includeAllProviders — not needed for Providers page)
    if (checkSystem) {
      checks.push(await this.checkTmux());
    }

    if (!session && projectPath && scopedProjectId === undefined) {
      try {
        const project = await this.storage.findProjectByPath(projectPath);
        scopedProjectId = project?.id;
        logger.debug(
          { projectPath, projectId: scopedProjectId },
          'Resolved project for preflight profile scoping',
        );
      } catch (e) {
        logger.warn({ projectPath }, 'Failed to resolve project by path for preflight');
      }
    }

    // Collect provider info — all providers (includeAllProviders) or agent-scoped (default)
    try {
      const providerInfos = session
        ? [
            {
              provider: session.providerOverride,
              profiles: [],
              configs: [session.config],
              agentNames: [],
            },
          ]
        : [
            ...(includeAllProviders
              ? await this.collectAllProvidersForProject(scopedProjectId, trackId)
              : await this.collectProviderInfoFromAgents(scopedProjectId, trackId)
            ).values(),
          ];
      const enabledProviders = this.getEnabledProvidersFilter();
      logger.debug(
        { providerCount: providerInfos.length, enabledProviders: enabledProviders ?? 'all' },
        'Collected providers from agent configs for preflight',
      );

      if (includeAllProviders) {
        const filteredInfos = providerInfos.filter(
          (info) =>
            !enabledProviders ||
            enabledProviders.has((info.provider.name ?? '').trim().toLowerCase()),
        );
        const settled = await Promise.allSettled(
          filteredInfos.map((info) =>
            this.checkProviderWithConfig(
              info.provider,
              info.profiles,
              info.configs,
              info.agentNames,
              projectPath,
              undefined,
              forkTrackId,
            ),
          ),
        );
        for (let i = 0; i < settled.length; i++) {
          const result = settled[i];
          if (result.status === 'fulfilled') {
            providerChecks.push(result.value);
          } else {
            const info = filteredInfos[i];
            const err = result.reason;
            const errMsg = err instanceof Error ? err.message : String(err);
            const errStack = err instanceof Error ? err.stack : undefined;
            let requiresProjectContext: boolean | undefined;
            try {
              requiresProjectContext =
                this.isMcpSupported(info.provider.name) &&
                !isMcpCli(this.adapterFactory.getAdapter(info.provider.name))
                  ? true
                  : undefined;
            } catch {
              // adapter lookup failed; leave requiresProjectContext undefined
            }
            providerChecks.push({
              id: info.provider.id,
              name: info.provider.name,
              status: 'fail',
              message: errMsg,
              binPath: info.provider.binPath ?? null,
              binaryStatus: 'warn',
              binaryMessage: `Could not verify ${info.provider.name} binary — provider check threw during evaluation`,
              mcpStatus: 'fail',
              mcpMessage: errMsg,
              mcpDetails: errStack ?? 'Provider check threw during all-settled evaluation',
              requiresProjectContext,
            });
          }
        }
      } else {
        for (const info of providerInfos) {
          if (
            enabledProviders &&
            !enabledProviders.has((info.provider.name ?? '').trim().toLowerCase())
          ) {
            logger.debug(
              { provider: info.provider.name },
              'Skipping provider check because it is not in ENABLED_PROVIDERS',
            );
            continue;
          }
          // One provider's failure must not drop the checks of the providers after it. The failed
          // provider gets no check, as when the whole collection fails.
          try {
            providerChecks.push(
              await this.checkProviderWithConfig(
                info.provider,
                info.profiles,
                info.configs,
                info.agentNames,
                projectPath,
                session?.env,
                forkTrackId,
              ),
            );
          } catch (error) {
            logger.error(
              { error, providerId: info.provider.id },
              'Provider check failed during preflight',
            );
            checks.push({
              name: 'providers',
              status: 'warn',
              message: `Failed to check provider ${info.provider.name}`,
              details: error instanceof Error ? error.message : 'Unknown error',
            });
          }
        }
      }
    } catch (error) {
      logger.error({ error }, 'Failed to collect provider info for preflight checks');
      checks.push({
        name: 'providers',
        status: 'warn',
        message: 'Failed to fetch provider configuration',
        details: error instanceof Error ? error.message : 'Unknown error',
      });
    }

    // Check project .devchain/ write access (skipped in includeAllProviders mode)
    if (checkSystem && projectPath) {
      checks.push(await this.checkDevchainAccess(projectPath, session?.readOnlyWorkspace));
    }

    // Determine overall status (including provider checks)
    const hasFail =
      checks.some((c) => c.status === 'fail') || providerChecks.some((p) => p.status === 'fail');
    const hasWarn =
      checks.some((c) => c.status === 'warn') || providerChecks.some((p) => p.status === 'warn');
    const overall = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';

    const result: PreflightResult = {
      overall,
      checks,
      providers: providerChecks,
      supportedMcpProviders: this.adapterFactory.getSupportedProviders(),
      timestamp: new Date().toISOString(),
    };

    logger.info(
      { overall, checkCount: checks.length, providerCount: providerChecks.length },
      'Preflight checks completed',
    );
    return result;
  }

  private getEnabledProvidersFilter(): Set<string> | null {
    const raw = process.env.ENABLED_PROVIDERS;
    if (raw === undefined) {
      return null;
    }

    const values = raw
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    return new Set(values);
  }

  private async evaluateMcpStatus(
    provider: Provider,
    projectPath?: string,
    mcpEnv?: Readonly<Record<string, string>>,
    forkTrackId?: string,
  ): Promise<{
    mcpStatus: 'pass' | 'fail' | 'warn';
    mcpMessage?: string;
    mcpDetails?: string;
  }> {
    if (!this.isMcpSupported(provider.name)) {
      return {
        mcpStatus: 'pass',
        mcpMessage: 'MCP not required for this provider.',
      };
    }

    // Config-file providers require project context to verify MCP status
    const adapter = this.adapterFactory.getAdapter(provider.name);
    if (forkTrackId && adapter.trackMcp?.registration === 'launch') {
      return { mcpStatus: 'pass', mcpMessage: 'DevChain MCP is supplied by the track launch.' };
    }
    if (!isMcpCli(adapter) && !projectPath) {
      return {
        mcpStatus: 'warn',
        mcpMessage: `${provider.name} MCP requires project context — select a project to verify.`,
      };
    }

    // Compute expected endpoint using runtime config
    const { getEnvConfig } = await import('../../../common/config/env.config');
    const { HostResolver } = await import('@devchain/shared');
    const env = getEnvConfig();
    const expectedEndpoint = `${HostResolver.buildInternalBaseUrl({ host: env.HOST, port: env.PORT })}/mcp`;
    const expectedAlias = 'devchain';

    const listResult = await this.mcpRegistration.listRegistrations(provider, {
      cwd: projectPath,
      env: mcpEnv,
      ...(forkTrackId && { requireSessionRelay: true }),
    });
    if (!listResult.success) {
      return {
        mcpStatus: 'fail',
        mcpMessage: listResult.message,
        mcpDetails: undefined,
      };
    }

    // Find devchain alias entry
    const devchainEntry = listResult.entries.find((entry) => entry.alias === expectedAlias);

    if (!devchainEntry) {
      return {
        mcpStatus: 'warn',
        mcpMessage: `MCP alias '${expectedAlias}' not found.`,
        mcpDetails: `Run Configure MCP or use ensure endpoint to add: ${expectedEndpoint}`,
      };
    }

    // Verify endpoint matches exactly
    if (devchainEntry.endpoint !== expectedEndpoint) {
      return {
        mcpStatus: 'warn',
        mcpMessage: `MCP endpoint mismatch for alias '${expectedAlias}'.`,
        // A registration read in a session environment can carry that environment's values.
        mcpDetails:
          mcpEnv === undefined
            ? `Expected: ${expectedEndpoint}, Found: ${devchainEntry.endpoint}. Run Configure MCP or use ensure endpoint to fix.`
            : `Expected: ${expectedEndpoint}. Run Configure MCP or use ensure endpoint to fix.`,
      };
    }

    return {
      mcpStatus: 'pass',
      mcpMessage: `MCP registered correctly (${expectedAlias} → ${expectedEndpoint}).`,
    };
  }

  private isMcpSupported(name: string): boolean {
    return this.adapterFactory.isSupported(name);
  }

  /**
   * Best-effort, NON-BLOCKING provider auth probe. Only providers that declare
   * `AuthProbeCapability` (Copilot) are probed; everything else returns 'pass'.
   * A logged-out hint maps to 'warn' with an actionable remediation — never a
   * 'fail' (the probe has false-negatives; the keyring is authoritative). A probe
   * exception is swallowed (treated as 'pass') so it can never block a launch.
   */
  private async evaluateAuthStatus(provider: Provider): Promise<{
    authStatus: 'pass' | 'fail' | 'warn';
    authMessage?: string;
    authDetails?: string;
  }> {
    let adapter;
    try {
      adapter = this.adapterFactory.getAdapter(provider.name);
    } catch {
      return { authStatus: 'pass' };
    }
    if (!isAuthProbeCapable(adapter)) {
      return { authStatus: 'pass' };
    }
    try {
      const { authenticated, remediation } = await adapter.probeAuth();
      if (authenticated) {
        return { authStatus: 'pass' };
      }
      return {
        authStatus: 'warn',
        authMessage: `${provider.name} may not be authenticated`,
        authDetails: remediation,
      };
    } catch (error) {
      logger.debug({ error, provider: provider.name }, 'Auth probe failed (non-blocking)');
      return { authStatus: 'pass' };
    }
  }

  /**
   * Check tmux availability and version
   */
  private async checkTmux(): Promise<PreflightCheck> {
    try {
      const result = await this.executor.run({ argv: ['tmux', '-V'], mode: 'pipe' });
      if (!result.success) {
        return {
          name: 'tmux',
          status: 'fail',
          message: 'tmux not found',
          details:
            'Install tmux: apt-get install tmux (Debian/Ubuntu) or brew install tmux (macOS)',
        };
      }
      const version = result.stdout.trim();

      // Parse version number with improved handling for non-semver formats
      // Handles: "tmux 3.2", "tmux 3.2a", "tmux next-3.3", "tmux 3.4-rc"
      const versionMatch = version.match(/tmux\s+(?:next-)?(\d+)\.?(\d+)?/);
      if (!versionMatch) {
        // If we can't parse version, still allow but warn
        return {
          name: 'tmux',
          status: 'warn',
          message: 'tmux found but version could not be parsed',
          details: `Output: "${version}". This may still work if tmux is properly installed.`,
        };
      }

      const major = parseInt(versionMatch[1], 10);
      const minor = versionMatch[2] ? parseInt(versionMatch[2], 10) : 0;
      const versionNum = major + minor / 10;

      if (versionNum < 2.6) {
        return {
          name: 'tmux',
          status: 'warn',
          message: `tmux ${version} found (recommend 2.6+)`,
          details: 'Older versions may have compatibility issues with session management',
        };
      }

      return {
        name: 'tmux',
        status: 'pass',
        message: `tmux ${version} found`,
      };
    } catch (error) {
      return {
        name: 'tmux',
        status: 'fail',
        message: 'tmux not found',
        details: 'Install tmux: apt-get install tmux (Debian/Ubuntu) or brew install tmux (macOS)',
      };
    }
  }

  /**
   * Check if a provider binary exists and is executable
   */
  private async checkProvider(
    provider: Provider,
    profiles: AgentProfile[],
    projectPath?: string,
    env?: Readonly<Record<string, string>>,
    invalidSessionConfig = false,
    forkTrackId?: string,
  ): Promise<ProviderCheck> {
    let binaryStatus: 'pass' | 'fail' | 'warn' = 'warn';
    let binaryMessage = `${provider.name} binary not configured`;
    let binaryDetails: string | undefined;
    let resolvedBinPath: string | null = provider.binPath ?? null;

    try {
      if (provider.binPath && path.isAbsolute(provider.binPath)) {
        await access(provider.binPath, constants.X_OK);
        binaryStatus = 'pass';
        binaryMessage = `${provider.name} binary found at ${provider.binPath}`;
      } else {
        const resolution = await this.mcpRegistration.resolveBinary(provider);
        if (resolution.success && resolution.binaryPath) {
          binaryStatus = 'pass';
          resolvedBinPath = resolution.binaryPath;
          binaryMessage = `${provider.name} binary available at ${resolution.binaryPath}`;
          binaryDetails = resolution.source === 'which' ? 'Discovered via PATH lookup.' : undefined;
        } else {
          binaryStatus = 'warn';
          binaryDetails =
            resolution.message ??
            'Set a binary path or ensure the binary is on PATH via Providers settings.';
        }
      }
    } catch (error) {
      binaryStatus = 'fail';
      binaryMessage = `${provider.name} binary not accessible`;
      binaryDetails =
        error instanceof Error
          ? error.message
          : 'Binary is either missing or not executable. Check file permissions.';
    }

    // Options validation moved to checkProviderWithConfig (uses config.options, not profile.options)

    const { mcpStatus, mcpMessage, mcpDetails } = invalidSessionConfig
      ? {}
      : await this.evaluateMcpStatus(provider, projectPath, env, forkTrackId);

    // Best-effort, NON-BLOCKING auth probe (S1): a logged-out hint becomes a
    // 'warn' (never 'fail') — the keyring is authoritative and the real error
    // surfaces at launch. Only providers declaring AuthProbeCapability run this.
    const { authStatus, authMessage, authDetails } = await this.evaluateAuthStatus(provider);

    const statusCollection = [binaryStatus, mcpStatus, authStatus];
    const overallStatus = statusCollection.includes('fail')
      ? 'fail'
      : statusCollection.includes('warn')
        ? 'warn'
        : 'pass';

    const summaryMessage =
      binaryStatus === overallStatus
        ? binaryMessage
        : overallStatus === authStatus && authMessage
          ? authMessage
          : (mcpMessage ?? binaryMessage);

    const combinedDetails =
      [binaryDetails, mcpDetails, authDetails].filter(Boolean).join(' | ') || undefined;

    const requiresProjectContext =
      this.isMcpSupported(provider.name) && !isMcpCli(this.adapterFactory.getAdapter(provider.name))
        ? true
        : undefined;

    return {
      id: provider.id,
      name: provider.name,
      binPath: resolvedBinPath,
      status: overallStatus,
      message: summaryMessage,
      details: combinedDetails,
      binaryStatus,
      binaryMessage,
      binaryDetails,
      mcpStatus,
      mcpMessage,
      mcpDetails,
      mcpEndpoint: provider.mcpEndpoint,
      requiresProjectContext,
    };
  }

  /**
   * Check provider with config details (env validation)
   */
  private async checkProviderWithConfig(
    provider: Provider,
    profiles: AgentProfile[],
    configs: PreflightConfig[],
    agentNames: string[],
    projectPath?: string,
    env?: Readonly<Record<string, string>>,
    forkTrackId?: string,
  ): Promise<ProviderCheck> {
    // Validate provider-level env vars
    let providerEnvStatus: 'pass' | 'fail' | 'warn' = 'pass';
    let providerEnvMessage: string | undefined;
    const providerEnvErrors: string[] = [];
    const providerEnvWarnings: string[] = [];

    if (provider.env) {
      for (const [key, value] of Object.entries(provider.env)) {
        try {
          validateEnvKey(key);
          validateEnvValue(key, value);
        } catch (error) {
          providerEnvStatus = 'fail';
          if (error instanceof EnvBuilderError) {
            providerEnvErrors.push(`Provider "${provider.name}": ${error.message}`);
          } else {
            providerEnvErrors.push(`Provider "${provider.name}": invalid env var "${key}"`);
          }
        }
        if (key === CONTEXT_WINDOW_ENV_KEY) {
          providerEnvWarnings.push(
            `${CONTEXT_WINDOW_ENV_KEY} is only read from provider configuration env and will be ignored here.`,
          );
        }
      }
    }

    if (providerEnvErrors.length > 0 || providerEnvWarnings.length > 0) {
      providerEnvStatus = providerEnvErrors.length > 0 ? 'fail' : 'warn';
      providerEnvMessage = [
        providerEnvErrors.length > 0
          ? `Invalid provider env vars: ${providerEnvErrors.join(' | ')}`
          : undefined,
        providerEnvWarnings.join(' | ') || undefined,
      ]
        .filter(Boolean)
        .join(' | ');
    }

    // Validate configs' env vars
    let configEnvStatus: 'pass' | 'fail' | 'warn' = 'pass';
    let configEnvMessage: string | undefined;
    const envErrors: string[] = [];
    const envWarnings: string[] = [];

    for (const config of configs) {
      if (!config.env) {
        continue;
      }

      for (const [key, value] of Object.entries(config.env)) {
        try {
          validateEnvKey(key);
          validateEnvValue(key, value);
        } catch (error) {
          configEnvStatus = 'fail';
          if (error instanceof EnvBuilderError) {
            envErrors.push(`Config ${config.id.slice(0, 8)}: ${error.message}`);
          } else {
            envErrors.push(`Config ${config.id.slice(0, 8)}: invalid env var`);
          }
        }
        if (key === CONTEXT_WINDOW_ENV_KEY && parseContextWindowEnv(value).kind === 'invalid') {
          envWarnings.push(
            `Config ${config.id.slice(0, 8)}: ${CONTEXT_WINDOW_ENV_KEY} must be a positive integer no greater than ${MAX_RUNTIME_CONTEXT_WINDOW_TOKENS}; it will be ignored at launch.`,
          );
        }
      }
    }

    if (envErrors.length > 0 || envWarnings.length > 0) {
      configEnvStatus = envErrors.length > 0 ? 'fail' : 'warn';
      configEnvMessage = [
        envErrors.length > 0 ? `Invalid env vars: ${envErrors.join(' | ')}` : undefined,
        envWarnings.join(' | ') || undefined,
      ]
        .filter(Boolean)
        .join(' | ');
    }

    // Validate config options
    const configOptionErrors: string[] = [];
    for (const config of configs) {
      if (!config.options) {
        continue;
      }

      try {
        parseProfileOptions(config.options);
      } catch (error) {
        if (error instanceof ProfileOptionsError) {
          configOptionErrors.push(`Config ${config.id.slice(0, 8)}: ${error.message}`);
        } else {
          configOptionErrors.push(`Config ${config.id.slice(0, 8)}: invalid options`);
        }
      }
    }

    const optionsFailed = configOptionErrors.length > 0;
    // A malformed session environment can prevent the CLI from spawning. Keep the
    // configuration failure visible so it cannot be treated as a missing provider check.
    const invalidSessionConfig =
      env !== undefined &&
      (providerEnvStatus === 'fail' || configEnvStatus === 'fail' || optionsFailed);
    const baseCheck = await this.checkProvider(
      provider,
      profiles,
      projectPath,
      env,
      invalidSessionConfig,
      forkTrackId,
    );

    // Combine status
    const statusCollection: Array<'pass' | 'fail' | 'warn'> = [
      baseCheck.status,
      providerEnvStatus,
      configEnvStatus,
      optionsFailed ? 'fail' : 'pass',
    ];
    const overallStatus = statusCollection.includes('fail')
      ? 'fail'
      : statusCollection.includes('warn')
        ? 'warn'
        : 'pass';

    // Build combined details
    const allDetails = [
      baseCheck.details,
      providerEnvMessage,
      configEnvMessage,
      optionsFailed ? `Config options: ${configOptionErrors.join(' | ')}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ');

    return {
      ...baseCheck,
      status: overallStatus,
      details: allDetails || undefined,
      providerEnvStatus,
      providerEnvMessage,
      configEnvStatus,
      configEnvMessage,
      ...(env !== undefined && optionsFailed && { configOptionsStatus: 'fail' as const }),
      usedByAgents: agentNames.length > 0 ? agentNames : undefined,
    };
  }

  /**
   * Check write access to project .devchain/ directory
   */
  private async checkDevchainAccess(
    projectPath: string,
    readOnly = false,
  ): Promise<PreflightCheck> {
    const devchainPath = path.join(projectPath, '.devchain');
    try {
      if (readOnly) {
        const directory = await this.workspaceAccessDirectory(projectPath, devchainPath);
        if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory.');
        await access(directory, constants.W_OK | constants.X_OK);
      } else {
        await mkdir(devchainPath, { recursive: true });
        await access(devchainPath, constants.W_OK | constants.X_OK);
      }
      return {
        name: '.devchain access',
        status: 'pass',
        message: `Write access to ${devchainPath} verified`,
      };
    } catch (error) {
      return {
        name: '.devchain access',
        status: 'fail',
        message: `Cannot create/write to ${devchainPath}`,
        details: `Error: ${error instanceof Error ? error.message : 'Unknown error'}. Check directory permissions.`,
      };
    }
  }

  private async workspaceAccessDirectory(projectPath: string, devchainPath: string) {
    try {
      await lstat(devchainPath);
      return devchainPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return projectPath;
    }
  }

  /**
   * Get single check by name
   */
  async getCheck(checkName: string, projectPath?: string): Promise<PreflightCheck> {
    const result = await this.runChecks(projectPath);
    const check = result.checks.find((c) => c.name === checkName);
    if (!check) {
      throw new Error(`Check not found: ${checkName}`);
    }
    return check;
  }
}
