import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import type {
  ProviderSessionTranscript,
  SessionForkCapability,
} from '../../../providers/adapters/capabilities/session-fork.capability';
import type { Provider } from '../../../storage/models/domain.models';
import type { LaunchConfig } from '../provider-launch-config';

export interface ProviderLaunchPaths {
  readonly runtimeRoot: string;
  readonly gitShimBin?: string;
  readonly cliBin?: string;
  readonly questionPluginDir?: string;
}

export interface VerifiedSessionCliVersion {
  readonly version: string;
  readonly contextKey: string;
}

interface SharedProviderRuntimePlanInput {
  readonly adapter: ProviderAdapter;
  readonly provider: Provider;
  readonly providerBinPath: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectRootPath: string;
  readonly forkTrackId?: string;
  readonly agentId: string;
  readonly agentModelOverride: string | null | undefined;
  readonly agentEffortOverride: string | null | undefined;
  readonly configModel: string | null | undefined;
  readonly configEffort: string | null | undefined;
  readonly profileOptions: string | null | undefined;
  readonly configEnv: Record<string, string> | null;
  readonly providerEnv: Readonly<Record<string, string>> | null;
  /** Inherited by server-side version checks for an entry found in the pane. */
  readonly panePath?: string;
  readonly launchPaths?: ProviderLaunchPaths;
  readonly sessionId: string;
  readonly tmuxSessionName: string;
}

export interface NewProviderRuntimePlanInput extends SharedProviderRuntimePlanInput {
  readonly mode: 'new';
  readonly restartVersion?: VerifiedSessionCliVersion;
  readonly initialPrompt?: string;
  readonly providerSessionId?: never;
}

export interface RestoreProviderRuntimePlanInput extends SharedProviderRuntimePlanInput {
  readonly mode: 'restore';
  readonly providerSessionId: string;
  readonly initialPrompt?: never;
}

export interface ForkProviderRuntimePlanInput extends SharedProviderRuntimePlanInput {
  readonly mode: 'fork';
  readonly adapter: ProviderAdapter & SessionForkCapability;
  readonly savePoint: ProviderSessionTranscript;
  /** Set only for a cross-worktree copy. projectRootPath remains the launch directory. */
  readonly sourceProjectPath?: string;
  /** The stored child binding is already owned by this row. Only rebuild its launch arguments. */
  readonly resumeBoundFork?: boolean;
  readonly cliVersion?: string;
  readonly helperEnv: Readonly<Record<string, string>>;
  /** Rechecks copy admission after planning's asynchronous reads. */
  readonly admitCopy?: () => Promise<void>;
  readonly providerSessionId?: never;
  readonly initialPrompt?: never;
}

export type ProviderRuntimePlanInput =
  | NewProviderRuntimePlanInput
  | RestoreProviderRuntimePlanInput
  | ForkProviderRuntimePlanInput;

export abstract class ProviderRuntimePlan {
  declare private readonly providerRuntimePlanBrand: void;
  abstract readonly configuredModel: string | null;
  abstract readonly configuredEffort: string | null;
  abstract readonly fork: Readonly<ProviderSessionTranscript> | null;
  /** Removes a fork copy that no session row owns yet. Logs a failure and never rejects. */
  abstract readonly discardUnboundTranscript?: () => Promise<void>;
  /** Finishes a fork copy after a session row owns it. Logs a failure and never rejects. */
  abstract readonly commitBoundTranscript?: () => Promise<void>;

  protected constructor() {}
}

export interface PreparedProviderRuntime {
  readonly config: LaunchConfig;
  /** The line to type into the pane: `/bin/sh <launch script>`. The script runs `config.commandArgs`. */
  readonly typedArgs: readonly string[];
  readonly afterCommand: () => Promise<void>;
  readonly rollback: () => Promise<void>;
}
