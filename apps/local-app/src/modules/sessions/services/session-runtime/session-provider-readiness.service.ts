import { Inject, Injectable } from '@nestjs/common';
import { requireTrackLaunch, trackMcpUnavailable } from '../../../providers/adapters/track-mcp';
import { parseProfileOptions } from '../../../providers/utils/profile-options';
import { delimiter, resolve, sep } from 'node:path';
import { getEnvConfig } from '../../../../common/config/env.config';
import { getRuntimeInternalBaseUrl } from '../../../../common/config/host-helpers';
import { DEVCHAIN_CLI_LAUNCHER_NAME } from '../../../../common/devchain-cli-launcher';
import { ValidationError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import {
  isPreflightSkipped,
  PreflightService,
  type ProviderCheck,
} from '../../../core/services/preflight.service';
import { isProjectProvisioningCapable } from '../../../providers/adapters/capabilities';
import { ProviderAdapterFactory } from '../../../providers/adapters/provider-adapter.factory';
import { resolveExecutableEntry } from '../../../providers/services/provider-cli-version-probe.service';
import { ProviderMcpEnsureService } from '../../../providers/services/provider-mcp-ensure.service';
import { assertLaunchEnvAccepted } from '../../../providers/utils/launch-env-rules';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../../storage/interfaces/storage.interface';
import type { Provider } from '../../../storage/models/domain.models';
import { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { launchPathPrependDirs } from '../provider-launch-config/provider-launch-config.service';
import { ProviderRuntimePreparationService } from '../provider-runtime-preparation/provider-runtime-preparation.service';
import type {
  ProviderLaunchPaths,
  VerifiedSessionCliVersion,
} from '../provider-runtime-preparation/provider-runtime-preparation.types';
import {
  binaryNotFound,
  getLaunchAgentInProject,
  resolveSessionLaunchTarget,
  type LaunchTargetStorage,
  type SessionLaunchTarget,
} from './launch-target';
import { probePaneBinary } from './session-binary-probe';

const logger = createLogger('SessionProviderReadiness');

interface SessionPaneProof {
  readonly entry: string;
  readonly path?: string;
  readonly launchPaths: ProviderLaunchPaths;
}

export interface SessionRestartProof {
  readonly providerId: string;
  readonly providerName: string;
  readonly configuredBinPath: Provider['binPath'];
  readonly projectId: string;
  readonly projectRootPath: string;
  readonly paneProof?: SessionPaneProof;
  readonly version?: VerifiedSessionCliVersion;
}

type ReadinessMode =
  | { mode: 'launch'; restartProof?: SessionRestartProof }
  | { mode: 'restart' }
  | { mode: 'restore'; switching: boolean }
  | { mode: 'copy'; providerBinPath: string };

type ReadinessTarget = Pick<
  SessionLaunchTarget,
  'provider' | 'configId' | 'configEnv' | 'options' | 'providerEnv' | 'forkTrackId'
> & { project: Pick<SessionLaunchTarget['project'], 'id' | 'rootPath'> };

@Injectable()
export class SessionProviderReadinessService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: LaunchTargetStorage & Pick<StorageService, 'getAgent'>,
    private readonly preflight: PreflightService,
    private readonly mcpEnsure: ProviderMcpEnsureService,
    private readonly adapters: ProviderAdapterFactory,
    private readonly terminalIO: TerminalIOService,
    @Inject(ProviderRuntimePreparationService)
    private readonly runtimePreparation: Pick<
      ProviderRuntimePreparationService,
      'resolveLaunchPaths' | 'verifyCliVersion'
    >,
  ) {}

  async verifyAgentProvider(
    agentId: string,
    projectId: string,
  ): Promise<SessionRestartProof | undefined> {
    const agent = await getLaunchAgentInProject(this.storage, agentId, projectId);
    const target = await resolveSessionLaunchTarget(this.storage, agent);
    const { paneProof, restartVersion } = await this.check(target, { mode: 'restart' });
    if (!paneProof && !restartVersion) return undefined;
    return {
      providerId: target.provider.id,
      providerName: target.provider.name,
      configuredBinPath: target.provider.binPath,
      projectId: target.project.id,
      projectRootPath: target.project.rootPath,
      paneProof,
      version: restartVersion,
    };
  }

  async verifyCopyProvider({
    target,
    fork,
  }: {
    target: ReadinessTarget;
    fork: { providerBinPath: string };
  }): Promise<void> {
    await this.check(target, { mode: 'copy', providerBinPath: fork.providerBinPath });
  }

  async check(target: ReadinessTarget, request: ReadinessMode) {
    const { project, configId, configEnv, options, providerEnv } = target;
    const { rootPath } = project;
    const adapter = this.adapters.getAdapter(target.provider.name);
    const trackMcp = target.forkTrackId
      ? requireTrackLaunch(adapter, parseProfileOptions(options))
      : undefined;
    const configuredEnv = { ...providerEnv, ...configEnv };
    assertLaunchEnvAccepted(adapter, configuredEnv);
    const previous = request.mode === 'launch' ? request.restartProof : undefined;
    const restartProof =
      previous?.providerId === target.provider.id &&
      previous.providerName === target.provider.name &&
      previous.configuredBinPath === target.provider.binPath &&
      previous.projectId === project.id &&
      previous.projectRootPath === rootPath
        ? previous
        : undefined;
    const entry = await this.resolveEntryProvider(
      target.provider,
      request,
      configuredEnv.PATH,
      project,
      restartProof?.paneProof,
    );
    const { provider, providerBinPath, paneProof } = entry;
    const panePath = paneProof?.path;
    const env = panePath === undefined ? configuredEnv : { ...configuredEnv, PATH: panePath };
    const requireVersionBeforeRepair =
      (request.mode === 'restart' && adapter.requiresCliVersion) || !!trackMcp?.supportsVersion;
    const runChecks = (recheck = false) =>
      this.preflight.runChecks(rootPath, {
        session: {
          // The provider env keys that this project gets, not every key of the provider.
          providerOverride: { ...provider, env: providerEnv },
          config: { id: configId, env: configEnv, options },
          ...(target.forkTrackId && { forkTrackId: target.forkTrackId }),
          env,
          recheck,
          ...(requireVersionBeforeRepair && { readOnlyWorkspace: true }),
        },
      });
    const provision = request.mode === 'launch' || request.mode === 'copy';
    const requireCheck =
      request.mode === 'copy' || (request.mode === 'restore' && request.switching);
    const result = await runChecks();
    const check = result.providers.find(({ id }) => id === provider.id);
    const failed = result.checks.filter(({ status }) => status === 'fail').map(describeCheck);
    if (check && failedOutsideMcp(check)) failed.push(describeCheck(check));
    if (failed.length > 0) throw preflightFailure(failed);

    const restartVersion = requireVersionBeforeRepair
      ? await this.runtimePreparation.verifyCliVersion({
          adapter,
          provider,
          providerBinPath,
          projectId: project.id,
          projectRootPath: rootPath,
          env: configuredEnv,
          panePath,
        })
      : restartProof?.version;
    if (
      trackMcp?.supportsVersion &&
      (!restartVersion || !trackMcp.supportsVersion(restartVersion.version))
    ) {
      throw trackMcpUnavailable('This CLI version cannot bind MCP calls to a track session.');
    }
    const readiness = { ...entry, adapter, restartVersion };

    // The full MCP repair can also write project settings and trust. A provider must pass
    // the read-only checks before it can run, and only a passing recheck permits startup.
    if (check && check.mcpStatus !== 'pass') {
      if (trackMcp?.registration === 'launch') {
        throw trackMcpUnavailable('The session-specific MCP configuration failed preflight.');
      }
      await this.mcpEnsure.ensureMcp(provider, rootPath, {
        env,
        ...(trackMcp && { requireSessionRelay: true }),
      });
      const recheck = await runChecks(true);
      const repaired = recheck.providers.find(({ id }) => id === provider.id);
      if (!repaired) throw preflightFailure([missingProviderCheck(provider)]);
      if (failedOutsideMcp(repaired)) throw preflightFailure([describeCheck(repaired)]);
      if (repaired.mcpStatus !== 'pass') {
        throw new ValidationError('Preflight checks failed', {
          code: 'MCP_NOT_CONFIGURED',
          providerId: provider.id,
          providerName: provider.name,
          mcpEndpoint: `${getRuntimeInternalBaseUrl(getEnvConfig())}/mcp`,
          failedChecks: describeCheck({
            name: provider.name,
            message: repaired.mcpMessage ?? 'MCP did not pass after repair',
            details: repaired.mcpDetails,
          }),
        });
      }
    } else if (!check && !isPreflightSkipped()) {
      if (requireCheck || trackMcp) throw preflightFailure([missingProviderCheck(provider)]);
      logger.warn(
        { providerId: provider.id, providerName: provider.name },
        missingProviderCheck(provider),
      );
      return readiness;
    }

    if (provision && rootPath && isProjectProvisioningCapable(adapter)) {
      await this.provisionTrust(provider, rootPath, env);
    }
    return readiness;
  }

  private async resolveEntryProvider(
    provider: Provider,
    request: ReadinessMode,
    explicitPath: string | undefined,
    project: ReadinessTarget['project'],
    previous?: SessionPaneProof,
  ): Promise<{
    provider: Provider & { binPath: string };
    providerBinPath: string;
    paneProof?: SessionPaneProof;
  }> {
    const { rootPath } = project;
    const binPath = request.mode === 'copy' ? request.providerBinPath : provider.binPath;
    if (!binPath) throw preflightFailure([`${provider.name}: missing a binary path`]);
    if (request.mode === 'copy')
      return { provider: { ...provider, binPath }, providerBinPath: binPath };

    if (binPath.includes(sep) || explicitPath !== undefined) {
      const entry = await resolveExecutableEntry(binPath, explicitPath, rootPath);
      if (!entry) throw binaryNotFound(provider, binPath);
      return { provider: { ...provider, binPath: entry }, providerBinPath: entry };
    }

    if (previous) {
      return {
        provider: { ...provider, binPath: previous.entry },
        providerBinPath: binPath,
        paneProof: previous,
      };
    }

    const proof = await probePaneBinary(this.terminalIO, binPath, rootPath);
    if (proof.status === 'available') {
      const launchPaths = await this.runtimePreparation.resolveLaunchPaths(project.id);
      const prependedEntry = await findPrependedEntry(binPath, launchPaths, rootPath);
      if (prependedEntry && prependedEntry !== proof.entry) {
        throw binaryNotFound(
          provider,
          binPath,
          `Provider binary ${binPath} is shadowed on the session PATH. Configure its executable path.`,
        );
      }
      // MCP commands run on the server. The launch still looks up the bare name inside the pane.
      return {
        provider: { ...provider, binPath: proof.entry },
        providerBinPath: binPath,
        paneProof: {
          entry: proof.entry,
          path: proof.path,
          launchPaths,
        },
      };
    }
    if (proof.status === 'timedOut' && request.mode === 'launch') {
      logger.warn(
        { providerId: provider.id },
        'Provider binary probe timed out; continuing launch',
      );
      return { provider: { ...provider, binPath }, providerBinPath: binPath };
    }
    throw binaryNotFound(provider, binPath);
  }

  private async provisionTrust(
    provider: Provider,
    rootPath: string,
    env: Readonly<Record<string, string>>,
  ): Promise<void> {
    try {
      const provisioning = await this.mcpEnsure.ensureProjectProvisioning(provider, rootPath, {
        env,
      });
      for (const warning of provisioning.warnings) {
        logger.warn(
          {
            providerId: provider.id,
            providerName: provider.name,
            projectRootPath: rootPath,
            code: warning.code,
            source: warning.source,
          },
          'Project provisioning warning (non-fatal)',
        );
      }
    } catch {
      logger.warn({ providerName: provider.name }, 'Project provisioning failed (non-fatal)');
    }
  }
}

async function findPrependedEntry(
  binPath: string,
  launchPaths: ProviderLaunchPaths,
  rootPath: string,
): Promise<string | null> {
  const directories = launchPathPrependDirs(launchPaths).flatMap((dir) => dir.split(delimiter));
  for (const directory of directories) {
    // Materialization can create the launcher after the readiness check.
    if (directory === launchPaths.cliBin && binPath === DEVCHAIN_CLI_LAUNCHER_NAME) {
      return resolve(rootPath, directory, binPath);
    }
    const entry = await resolveExecutableEntry(binPath, directory, rootPath);
    if (entry) return entry;
  }
  return null;
}

function failedOutsideMcp(check: ProviderCheck): boolean {
  return (
    check.binaryStatus === 'fail' ||
    check.providerEnvStatus === 'fail' ||
    check.configEnvStatus === 'fail' ||
    check.configOptionsStatus === 'fail' ||
    (check.status === 'fail' && check.mcpStatus !== 'fail')
  );
}

function describeCheck({
  name,
  message,
  details,
}: {
  name: string;
  message: string;
  details?: string;
}): string {
  return `${name}: ${message}${details ? ` (${details})` : ''}`;
}

function missingProviderCheck(provider: Provider): string {
  return `${provider.name}: Preflight returned no check for the provider`;
}

function preflightFailure(failed: string[]): ValidationError {
  return new ValidationError('Preflight checks failed', { failedChecks: failed.join('; ') });
}
