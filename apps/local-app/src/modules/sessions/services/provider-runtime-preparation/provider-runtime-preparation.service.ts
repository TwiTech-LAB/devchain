import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { HostResolver } from '@devchain/shared';
import { getEnvConfig } from '../../../../common/config/env.config';
import {
  DEVCHAIN_CLI_PATH,
  devchainCliBin,
  writeDevchainCliLauncher,
} from '../../../../common/devchain-cli-launcher';
import { GIT_SHIM_BIN, GIT_SHIM_ON_VM } from '../../../../common/git-shim-paths';
import { ValidationError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { PROVIDER_CLI_INSTALL_ROOT } from '../../../providers/services/provider-cli-install-state.service';
import { questionPluginPath, writeQuestionPlugin } from './opencode-question-plugin';
import { beforePrompt } from '../../../providers/adapters/fork-destination';
import {
  assertTrackMcpVersion,
  requireTrackLaunch,
  trackMcpUnavailable,
} from '../../../providers/adapters/track-mcp';
import { McpRegistrationPort } from '../../../providers/services/mcp-registration/mcp-registration.port';
import { isHookCapable } from '../../../providers/adapters/capabilities';
import type {
  ProviderSessionTranscript,
  SessionForkLaunchResult,
} from '../../../providers/adapters/capabilities/session-fork.capability';
import { ProviderPluginPolicyService } from '../../../providers/services/provider-plugin-policy.service';
import { ProviderCliVersionProbe } from '../../../providers/services/provider-cli-version-probe.service';
import { ClaudeLaunchSettingsMaterializerService } from '../../../runtime-context-capture/claude-launch-settings-materializer.service';
import { CodexPluginProfileMaterializerService } from '../../../runtime-context-capture/codex-plugin-profile-materializer.service';
import type {
  PreparedArtifacts,
  ProviderLaunchArtifacts,
  ProviderPluginPolicyEntry,
} from '../../../runtime-context-capture/provider-artifacts.types';
import { RuntimeContextCaptureService } from '../../../runtime-context-capture/runtime-context-capture.service';
import type { RuntimeContextCaptureSnapshot } from '../../../runtime-context-capture/runtime-context-capture.types';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../../storage/interfaces/storage.interface';
import {
  extractModelFromArgs,
  parseProfileOptions,
} from '../../../providers/utils/profile-options';
import {
  resolve as resolveLaunchConfig,
  type LaunchConfig,
  type LaunchConfigInput,
} from '../provider-launch-config';
import {
  finalizeLaunchConfig,
  resolveLaunchOptions,
} from '../provider-launch-config/provider-launch-config.service';
import { RuntimeDirectoryService } from '../../../runtime-directory/runtime-directory.service';
import { LAUNCH_SCRIPT_SHELL, launchScriptPath, writeLaunchScript } from './launch-script';
import type {
  PreparedProviderRuntime,
  ProviderLaunchPaths,
  ProviderRuntimePlanInput,
  VerifiedSessionCliVersion,
} from './provider-runtime-preparation.types';
import { ProviderRuntimePlan } from './provider-runtime-preparation.types';
import { buildEffectiveEnv } from '../../../provider-usage/services/provider-usage-accounts';
import { LaunchedProviderCliStore } from '../../../runtime-context-capture/launched-provider-cli.store';
import { sessionLaunchEnv } from '../../../providers/utils/launch-env-rules';

const logger = createLogger('ProviderRuntimePreparation');

type SessionVersionInput = Pick<
  ProviderRuntimePlanInput,
  'adapter' | 'provider' | 'providerBinPath' | 'projectId' | 'projectRootPath' | 'panePath'
> & { env: Readonly<Record<string, string>> };

type SessionVersionContext = Pick<
  SessionVersionInput,
  'providerBinPath' | 'projectId' | 'projectRootPath' | 'env' | 'panePath'
> & { providerId: string; providerName: string; entry: string };

function versionContextKey(context: SessionVersionContext): string {
  const { providerId, providerName, providerBinPath, entry, projectId, projectRootPath, env } =
    context;
  const envEntries = Object.keys(env)
    .sort()
    .map((key) => [key, env[key]]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        providerId,
        providerName,
        providerBinPath,
        entry,
        projectId,
        projectRootPath,
        envEntries,
      ]),
    )
    .digest('hex');
}

interface ProviderRuntimePlanState {
  readonly mode: ProviderRuntimePlanInput['mode'];
  readonly provider: ProviderRuntimePlanInput['provider'];
  readonly providerName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectRootPath: string;
  readonly sessionId: string;
  readonly providerSessionId: string | null;
  readonly profileOptionArgs: readonly string[];
  readonly pluginPolicy: ReadonlyArray<ProviderPluginPolicyEntry>;
  readonly baseInput: Readonly<LaunchConfigInput>;
  readonly baseConfig: LaunchConfig;
  readonly fork: Readonly<ProviderSessionTranscript> | null;
  readonly forkLaunchEnv?: Readonly<Record<string, string>>;
  readonly discardUnboundTranscript?: () => Promise<void>;
  readonly commitBoundTranscript?: () => Promise<void>;
  readonly panePath?: string;
  /** Resolved once per launch, so the CLI launcher and the launch script share one root. */
  readonly runtimeRoot: string;
  readonly questionPluginDir?: string;
}

class ProviderRuntimePlanValue extends ProviderRuntimePlan {
  constructor(readonly state: ProviderRuntimePlanState) {
    super();
    Object.freeze(this);
  }

  get configuredModel(): string | null {
    return this.state.baseInput.modelOverride ?? null;
  }
  get configuredEffort(): string | null {
    return this.state.baseInput.effortOverride ?? null;
  }

  get fork(): Readonly<ProviderSessionTranscript> | null {
    return this.state.fork;
  }

  get discardUnboundTranscript(): (() => Promise<void>) | undefined {
    return this.state.discardUnboundTranscript;
  }

  get commitBoundTranscript(): (() => Promise<void>) | undefined {
    return this.state.commitBoundTranscript;
  }
}

interface RollbackState {
  readonly mode: ProviderRuntimePlanInput['mode'];
  readonly sessionId: string;
  readonly priorCapture: RuntimeContextCaptureSnapshot | null;
  readonly captureStarted: boolean;
  readonly preparedArtifacts: readonly PreparedOwner[];
  readonly launchScript: string | null;
}

interface PreparedOwner {
  readonly owner: ProviderLaunchArtifacts;
  readonly handle: PreparedArtifacts;
}

@Injectable()
export class ProviderRuntimePreparationService {
  private readonly artifactOwners: readonly ProviderLaunchArtifacts[];

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<StorageService, 'getRemoteProjectBinding'>,
    private readonly providerPluginPolicy: ProviderPluginPolicyService,
    private readonly runtimeContextCapture: RuntimeContextCaptureService,
    claudeLaunchSettings: ClaudeLaunchSettingsMaterializerService,
    codexPluginProfiles: CodexPluginProfileMaterializerService,
    private readonly runtimeDirectory: RuntimeDirectoryService,
    @Optional() @Inject(GIT_SHIM_BIN) private readonly gitShimBin: string | null = null,
    @Optional() @Inject(GIT_SHIM_ON_VM) private readonly onVm: (() => boolean) | null = null,
    @Optional()
    @Inject(ProviderCliVersionProbe)
    private readonly cliVersionProbe: ProviderCliVersionProbe | null = null,
    @Optional() @Inject(DEVCHAIN_CLI_PATH) private readonly cliPath: string | null = null,
    @Optional() private readonly registration?: McpRegistrationPort,
    @Optional() private readonly launchedCli?: LaunchedProviderCliStore,
    @Optional() @Inject(PROVIDER_CLI_INSTALL_ROOT) private readonly cliRoot?: string,
  ) {
    this.artifactOwners = [claudeLaunchSettings, codexPluginProfiles];
  }

  async resolveLaunchPaths(projectId: string): Promise<ProviderLaunchPaths> {
    const gitShimBin = await this.connectedShimBin(projectId);
    const runtimeRoot = (await this.runtimeDirectory.resolve()).path;
    return {
      runtimeRoot,
      ...(this.cliRoot && { questionPluginDir: questionPluginPath(dirname(this.cliRoot)) }),
      ...(gitShimBin && { gitShimBin }),
      ...(this.cliPath && { cliBin: devchainCliBin(runtimeRoot) }),
    };
  }

  async verifyCliVersion(input: SessionVersionInput): Promise<VerifiedSessionCliVersion> {
    const context = this.sessionVersionContext(input);
    if (!context) {
      throw new ValidationError(
        'A resolved provider binary is required for the restart version check.',
      );
    }
    const version = await this.probeSessionVersion(context, true);
    input.adapter.assertSupportedCliVersion?.(version, input.providerBinPath);
    return { version, contextKey: versionContextKey(context) };
  }

  async createPlan(input: ProviderRuntimePlanInput): Promise<ProviderRuntimePlan> {
    const profileOptionArgs = Object.freeze(parseProfileOptions(input.profileOptions));
    if (input.mode === 'fork' && input.sourceProjectPath !== undefined && !input.forkTrackId) {
      throw trackMcpUnavailable('A cross-worktree fork requires a bound destination track.');
    }
    const trackMcp = input.forkTrackId
      ? requireTrackLaunch(input.adapter, profileOptionArgs)
      : undefined;
    const effectiveModel =
      input.agentModelOverride ??
      input.configModel ??
      extractModelFromArgs(
        input.forkTrackId ? beforePrompt([...profileOptionArgs]) : [...profileOptionArgs],
      );
    const effectiveEffort = input.agentEffortOverride ?? input.configEffort ?? null;
    const pluginPolicy = await this.providerPluginPolicy.resolveAll(
      input.projectId,
      input.provider.id,
    );
    const providerName = input.provider.name.toLowerCase();
    const frozenProvider = Object.freeze({
      ...input.provider,
      env: input.provider.env ? Object.freeze({ ...input.provider.env }) : null,
    });

    for (const owner of this.ownersFor(providerName)) {
      owner.assertNoPolicyConflict(profileOptionArgs, pluginPolicy.length > 0);
    }
    const cliVersion = await this.resolveCliVersion(input, providerName);
    assertTrackMcpVersion(trackMcp, cliVersion);

    const environment = getEnvConfig();
    const { runtimeRoot, gitShimBin, cliBin, questionPluginDir } =
      input.launchPaths ?? (await this.resolveLaunchPaths(input.projectId));
    const sessionIdentity = Object.freeze({
      apiUrl: HostResolver.buildInternalBaseUrl({ host: environment.HOST, port: environment.PORT }),
      projectId: input.projectId,
      agentId: input.agentId,
      sessionId: input.sessionId,
    });
    const baseInput: Readonly<LaunchConfigInput> = Object.freeze({
      mode: input.mode,
      sessionId: input.sessionId,
      projectId: input.projectId,
      initialPrompt: input.initialPrompt,
      providerSessionId: input.providerSessionId,
      adapter: input.adapter,
      profileOptions: profileOptionArgs,
      modelOverride: effectiveModel,
      effortOverride: effectiveEffort,
      providerBinPath: input.providerBinPath,
      ...(cliVersion !== undefined && { cliVersion }),
      providerEnv: input.providerEnv ? Object.freeze({ ...input.providerEnv }) : null,
      configEnv: input.configEnv ? Object.freeze({ ...input.configEnv }) : null,
      provider: frozenProvider,
      gitShimBin,
      cliBin,
      sessionIdentity,
      forkTrackId: input.forkTrackId,
      projectRootPath: input.projectRootPath,
      hookContext: isHookCapable(input.adapter)
        ? Object.freeze({
            ...sessionIdentity,
            tmuxSessionName: input.tmuxSessionName,
            ...((input.mode === 'fork' || (input.mode === 'restore' && input.forkTrackId)) && {
              sessionStartSource: 'fork' as const,
            }),
          })
        : undefined,
    });
    let fork: ProviderSessionTranscript | null = null;
    let forkLaunchEnv: Readonly<Record<string, string>> | undefined;
    let discardUnboundTranscript: (() => Promise<void>) | undefined;
    let commitBoundTranscript: (() => Promise<void>) | undefined;
    let config: LaunchConfig;
    if (input.mode === 'fork') {
      const { sessionId, sourceProjectPath } = input;
      const options = resolveLaunchOptions(baseInput);
      if (input.admitCopy) await input.admitCopy();
      const launch = {
        ...input.savePoint,
        projectId: input.projectId,
        projectPath: sourceProjectPath ?? input.projectRootPath,
        trackCheckoutPath: input.forkTrackId ? input.projectRootPath : undefined,
        ...(sourceProjectPath !== undefined && { destinationPath: input.projectRootPath }),
        providerBinPath: input.providerBinPath,
        sessionId,
        cliVersion,
        profileOptionArgs: options.profileOptionArgs,
        env: options.env,
        helperEnv: input.helperEnv,
      };
      let result: SessionForkLaunchResult;
      if (input.resumeBoundFork) {
        const { adapter } = input;
        if (!input.forkTrackId || !adapter.buildForkResumeArgs) {
          throw new ValidationError('This provider cannot resume a bound track fork.');
        }
        result = {
          ...input.savePoint,
          ...adapter.buildForkResumeArgs(launch, launch.providerSessionId, input.projectRootPath),
        };
      } else {
        result = await input.adapter.prepareForkLaunch(launch);
      }
      fork = Object.freeze({
        providerSessionId: result.providerSessionId,
        transcriptPath: result.transcriptPath,
      });
      // A retry can still need the copy after launch fails. Only the first bind decision owns cleanup.
      let settled = false;
      const onBindingDecision = (action: (() => Promise<void>) | undefined, message: string) => {
        if (!action && sourceProjectPath === undefined) return undefined;
        return async () => {
          if (settled) return;
          settled = true;
          try {
            await action?.();
          } catch (error: unknown) {
            logger.warn({ sessionId, error }, message);
          }
        };
      };
      discardUnboundTranscript = onBindingDecision(
        result.discardUnboundTranscript,
        'Failed to discard unbound fork transcript',
      );
      commitBoundTranscript = onBindingDecision(
        result.commitBoundTranscript,
        'Failed to commit bound fork transcript',
      );
      try {
        forkLaunchEnv = result.env && Object.freeze({ ...result.env });
        config = finalizeLaunchConfig(baseInput, options, result);
      } catch (error) {
        await discardUnboundTranscript?.();
        throw error;
      }
    } else {
      config = resolveLaunchConfig(baseInput);
    }
    const baseConfig = this.freezeConfig(config);

    if (input.mode === 'restore') {
      this.assertRestoreIdentity(baseConfig, input.provider.name, input.providerSessionId);
    }

    return new ProviderRuntimePlanValue(
      Object.freeze({
        mode: input.mode,
        provider: frozenProvider,
        providerName,
        projectId: input.projectId,
        projectName: input.projectName,
        projectRootPath: input.projectRootPath,
        sessionId: input.sessionId,
        providerSessionId: input.mode === 'restore' ? input.providerSessionId : null,
        profileOptionArgs,
        pluginPolicy: Object.freeze(
          pluginPolicy.map(({ pluginId, enabled }) => Object.freeze({ pluginId, enabled })),
        ),
        baseInput,
        baseConfig,
        fork,
        forkLaunchEnv,
        discardUnboundTranscript,
        commitBoundTranscript,
        panePath: input.panePath,
        runtimeRoot,
        questionPluginDir,
      } satisfies ProviderRuntimePlanState),
    );
  }

  async materialize(plan: ProviderRuntimePlan): Promise<PreparedProviderRuntime> {
    if (!(plan instanceof ProviderRuntimePlanValue)) {
      throw new ValidationError('Provider runtime plan was not created by this service.');
    }
    const state = plan.state;
    const priorCapture =
      state.mode === 'restore' ? this.runtimeContextCapture.snapshot(state.sessionId) : null;
    let captureStarted = false;
    const preparedArtifacts: PreparedOwner[] = [];
    let launchScript: string | null = null;
    const rollbackState = (): RollbackState => ({
      mode: state.mode,
      sessionId: state.sessionId,
      priorCapture,
      captureStarted,
      preparedArtifacts,
      launchScript,
    });

    try {
      const epoch = this.runtimeContextCapture.rotateEpoch(
        state.sessionId,
        state.baseConfig.contextWindowOverride ?? null,
      );
      captureStarted = true;
      this.recordLaunchedCli(state);

      for (const owner of this.ownersFor(state.providerName)) {
        const handle = await owner.prepare({
          provider: state.provider,
          providerBinPath: state.baseInput.providerBinPath,
          profileOptionArgs: state.profileOptionArgs,
          providerEnv: state.baseInput.providerEnv,
          configEnv: state.baseInput.configEnv,
          sessionId: state.sessionId,
          epoch,
          projectId: state.projectId,
          projectName: state.projectName,
          projectRootPath: state.projectRootPath,
          pluginPolicy: state.pluginPolicy,
          launchUnsetEnv: state.baseInput.adapter.launchUnsetEnv ?? [],
        });
        preparedArtifacts.push({ owner, handle });
      }

      let config = this.applyManagedOverlay(state, preparedArtifacts);
      if (
        state.questionPluginDir &&
        state.baseInput.adapter.supportsQuestionPlugin?.(state.baseInput.cliVersion ?? '')
      ) {
        try {
          const withPlugin = this.applyManagedOverlay(
            state,
            preparedArtifacts,
            state.questionPluginDir,
          );
          await writeQuestionPlugin(state.questionPluginDir);
          config = withPlugin;
        } catch {
          logger.warn(
            { sessionId: state.sessionId },
            'Starting provider without the question plugin: cannot merge configuration or publish plugin',
          );
        }
      }
      if (
        state.mode === 'restore' &&
        preparedArtifacts.some(({ handle }) => handle.optionArgs.length > 0)
      ) {
        this.assertRestoreIdentity(
          config,
          state.providerName,
          this.restoreProviderSessionId(state),
        );
      }

      for (const { handle } of preparedArtifacts) {
        if (handle.wrapCommand) {
          config = { ...config, commandArgs: handle.wrapCommand(config) };
        }
      }
      if (
        state.baseInput.forkTrackId &&
        state.baseInput.adapter.trackMcp?.registration === 'relay'
      ) {
        const listed = await this.registration?.list(state.provider, {
          cwd: state.projectRootPath,
          env: { ...state.baseInput.providerEnv, ...state.baseInput.configEnv },
          requireSessionRelay: true,
        });
        if (
          !listed?.success ||
          !listed.entries.some(
            (entry) =>
              entry.alias === 'devchain' &&
              entry.transport === 'stdio' &&
              entry.endpoint === state.baseInput.sessionIdentity?.apiUrl + '/mcp',
          )
        ) {
          throw trackMcpUnavailable('The session MCP relay is missing or changed after preflight.');
        }
      }
      const finalConfig = this.freezeConfig(config);
      if (state.baseInput.cliBin && this.cliPath) {
        await writeDevchainCliLauncher(state.baseInput.cliBin, this.cliPath);
      }
      launchScript = launchScriptPath(state.runtimeRoot);
      await writeLaunchScript(
        launchScript,
        finalConfig.commandArgs,
        finalConfig.pathPrependDirs,
        state.baseInput.forkTrackId ? state.projectRootPath : undefined,
        finalConfig.defaultOpencodeConfig,
      );

      return Object.freeze({
        config: finalConfig,
        typedArgs: Object.freeze([LAUNCH_SCRIPT_SHELL, launchScript]),
        afterCommand: async () => {
          for (const { handle } of preparedArtifacts) {
            await handle.afterCommand?.();
          }
        },
        rollback: async () => this.rollbackPrepared(rollbackState(), false),
      });
    } catch (error) {
      await this.rollbackPrepared(rollbackState(), true);
      throw error;
    }
  }

  /**
   * The shim directory when the shim exists and the project is connected: any project on a
   * claimed VM, or a project with a VM binding on the PC. Keep in step with the shim registry
   * in `git-shim-registry.service.ts` (`projects`).
   */
  private async connectedShimBin(projectId: string): Promise<string | null> {
    if (!this.gitShimBin || !existsSync(join(this.gitShimBin, 'git'))) return null;
    if (this.onVm?.()) return this.gitShimBin;
    return (await this.storage.getRemoteProjectBinding(projectId)) ? this.gitShimBin : null;
  }

  private async resolveCliVersion(
    input: ProviderRuntimePlanInput,
    providerName: string,
  ): Promise<string | undefined> {
    if (input.mode === 'fork' && input.cliVersion !== undefined) return input.cliVersion;
    if (input.mode !== 'fork' && input.adapter.requiresCliVersion) {
      return this.probeCliVersion(providerName, input);
    }
    if (!input.adapter.optionalCliVersion) return undefined;
    try {
      return await this.probeCliVersion(providerName, input);
    } catch (error: unknown) {
      logger.warn(
        { providerName, providerBinPath: input.providerBinPath, mode: input.mode, error },
        'CLI version probe failed; launching without a CLI version',
      );
      return undefined;
    }
  }

  private requireCliVersionProbe(providerName: string): ProviderCliVersionProbe {
    if (!this.cliVersionProbe) {
      throw new ValidationError(
        `Cannot launch ${providerName}: the CLI version probe is unavailable.`,
      );
    }
    return this.cliVersionProbe;
  }

  private probeCliVersion(providerName: string, input: ProviderRuntimePlanInput): Promise<string> {
    // A copy probes the entry that its helper runs, in the project, as the fork support check
    // does (`probeForFork`).
    if (input.mode === 'fork') {
      return this.requireCliVersionProbe(providerName).probeInContext(
        providerName,
        input.providerBinPath,
        input.helperEnv,
        input.projectRootPath,
      );
    }
    const context = this.sessionVersionContext({
      ...input,
      env: { ...input.providerEnv, ...input.configEnv },
    });
    if (!context) {
      return this.requireCliVersionProbe(providerName).probe(providerName, input.providerBinPath);
    }
    const restartVersion =
      input.mode === 'new' && input.adapter.requiresCliVersion ? input.restartVersion : undefined;
    if (restartVersion && restartVersion.contextKey === versionContextKey(context)) {
      return Promise.resolve(restartVersion.version);
    }
    return this.probeSessionVersion(context);
  }

  private sessionVersionContext(input: SessionVersionInput): SessionVersionContext | undefined {
    const { provider, providerBinPath, adapter, projectId, projectRootPath, env, panePath } = input;
    const provenEntry = provider.binPath;
    const paneEntry =
      !providerBinPath.includes(sep) && provenEntry && isAbsolute(provenEntry)
        ? provenEntry
        : undefined;
    // A proven entry (readiness resolved it, or it was configured absolute) is probed as the
    // session runs it: its invocation name, in the project, with the session environment. A
    // version manager can select the version by the project directory or the entry's name.
    const entry = isAbsolute(providerBinPath) ? providerBinPath : paneEntry;
    if (!entry) return undefined;
    const sessionEnv = panePath === undefined ? env : { ...env, PATH: panePath };
    return {
      providerId: provider.id,
      providerName: provider.name.toLowerCase(),
      providerBinPath,
      entry,
      projectId,
      projectRootPath,
      env: sessionLaunchEnv(adapter, sessionEnv),
      panePath,
    };
  }

  private async probeSessionVersion(
    context: SessionVersionContext,
    fresh = false,
  ): Promise<string> {
    const { providerName, entry, env, projectRootPath, panePath, providerBinPath } = context;
    const probe = this.requireCliVersionProbe(providerName);
    const version = await probe.probeInContext(providerName, entry, env, projectRootPath, {
      fresh,
      ...(panePath !== undefined && { displayPath: providerBinPath }),
    });
    // A version wrapper can echo its environment in otherwise successful stdout.
    return panePath === undefined ? version : version.replaceAll(panePath, '[redacted]');
  }

  private ownersFor(providerName: string): ProviderLaunchArtifacts[] {
    return this.artifactOwners.filter((owner) => owner.providerName === providerName);
  }

  private assertRestoreIdentity(
    config: LaunchConfig,
    providerName: string,
    providerSessionId: string,
  ): void {
    if (
      !config.argv.includes(providerSessionId) &&
      !config.argv.includes(`--resume=${providerSessionId}`)
    ) {
      throw new ValidationError(
        'Restore argv does not include provider session ID — adapter contract violation',
        { providerName, providerSessionId },
      );
    }
  }

  private applyManagedOverlay(
    state: ProviderRuntimePlanState,
    preparedArtifacts: readonly PreparedOwner[],
    questionPluginDir?: string,
  ): LaunchConfig {
    const providerOptionArgs = preparedArtifacts.flatMap(({ handle }) => handle.optionArgs);
    const runtimeEnv: Record<string, string> = {};
    for (const { handle } of preparedArtifacts) Object.assign(runtimeEnv, handle.runtimeEnv);
    if (
      !questionPluginDir &&
      providerOptionArgs.length === 0 &&
      Object.keys(runtimeEnv).length === 0
    ) {
      return state.baseConfig;
    }

    return this.freezeConfig(
      resolveLaunchConfig(
        {
          ...state.baseInput,
          providerOptionArgs,
          runtimeEnv,
          questionPluginDir,
          ...(state.fork &&
            (state.baseInput.forkTrackId || questionPluginDir) && {
              providerSessionId: state.fork.providerSessionId,
            }),
        },
        state.fork ? { argv: state.baseConfig.argv, env: state.forkLaunchEnv } : undefined,
      ),
    );
  }

  private async rollbackPrepared(state: RollbackState, suppressError: boolean): Promise<void> {
    let firstError: unknown;
    const attempt = async (action: () => void | Promise<void>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        firstError ??= error;
      }
    };

    const { launchScript } = state;
    // The script normally deletes itself when the pane shell runs it.
    if (launchScript) await attempt(() => rm(launchScript, { force: true }));
    for (const { owner, handle } of [...state.preparedArtifacts].reverse()) {
      await attempt(() => owner.cleanupPrepared(handle, state.sessionId));
    }
    if (state.captureStarted) {
      this.launchedCli?.delete(state.sessionId);
      await attempt(() => {
        if (state.mode === 'restore') {
          this.runtimeContextCapture.restoreSnapshot(state.sessionId, state.priorCapture);
        } else {
          this.runtimeContextCapture.clear(state.sessionId);
        }
      });
    }

    if (!suppressError && firstError !== undefined) throw firstError;
  }

  /** Keeps what a later command needs to see this session: its binary, environment and account. */
  private recordLaunchedCli({
    sessionId,
    provider,
    panePath,
    baseInput,
  }: ProviderRuntimePlanState) {
    const { providerBinPath, providerEnv, configEnv } = baseInput;
    this.launchedCli?.set(sessionId, {
      // A bare name was looked up in the pane; `provider.binPath` is then the entry found there.
      binPath: isAbsolute(providerBinPath)
        ? providerBinPath
        : (provider.binPath ?? providerBinPath),
      env: buildEffectiveEnv(
        process.env,
        providerEnv,
        panePath === undefined ? configEnv : { ...configEnv, PATH: panePath },
      ),
    });
  }

  private restoreProviderSessionId(state: ProviderRuntimePlanState): string {
    if (state.providerSessionId === null) {
      throw new ValidationError('Restore provider session ID is missing from the runtime plan.');
    }
    return state.providerSessionId;
  }

  private freezeConfig(config: LaunchConfig): LaunchConfig {
    const frozenConfig: LaunchConfig = {
      ...config,
      argv: [...config.argv],
      commandArgs: [...config.commandArgs],
      pathPrependDirs: [...config.pathPrependDirs],
      env: config.env ? { ...config.env } : null,
      promptHandshake: config.promptHandshake
        ? {
            ...config.promptHandshake,
            preKeys: config.promptHandshake.preKeys
              ? [...config.promptHandshake.preKeys]
              : undefined,
          }
        : undefined,
    };
    Object.freeze(frozenConfig.argv);
    Object.freeze(frozenConfig.commandArgs);
    Object.freeze(frozenConfig.pathPrependDirs);
    if (frozenConfig.env) Object.freeze(frozenConfig.env);
    if (frozenConfig.promptHandshake?.preKeys) Object.freeze(frozenConfig.promptHandshake.preKeys);
    if (frozenConfig.promptHandshake) Object.freeze(frozenConfig.promptHandshake);
    return Object.freeze(frozenConfig);
  }
}
