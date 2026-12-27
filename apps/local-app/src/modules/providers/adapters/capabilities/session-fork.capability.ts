import type { BuildLaunchArgsInput, BuildLaunchArgsResult } from '../provider-adapter.interface';

export interface ProviderSessionTranscript {
  providerSessionId: string;
  transcriptPath: string;
}

export interface CreateSessionSavePointInput extends ProviderSessionTranscript {
  projectId: string;
  projectPath: string;
  /**
   * The DevChain session ID of the target row. For `prepareForkLaunch` that row can exist already
   * and own provider files, so a copy must not overwrite or reuse anything named after this ID.
   */
  sessionId: string;
  providerBinPath: string;
  cliVersion?: string;
  /** The input environment for the launch, with hook variables during fork preparation. */
  env: Readonly<Record<string, string>> | null;
  /** The complete child environment for helper processes, without session or hook variables. */
  helperEnv: Readonly<Record<string, string>>;
}

export interface PrepareSessionForkLaunchInput extends CreateSessionSavePointInput {
  /** For a cross-worktree fork, projectPath is the source and destinationPath is the launch root. */
  destinationPath?: string;
  /** Also set for a local fork or rollback that stays in this checkout. */
  trackCheckoutPath?: string;
  profileOptionArgs: string[];
}

/** A save point copy. DevChain discards a copy that it fails to store, where the provider can. */
export interface SessionSavePointCopy extends ProviderSessionTranscript {
  /** Discards the copy if DevChain fails to bind it to a session row. */
  discardUnboundTranscript?: () => Promise<void>;
}

export interface SessionForkLaunchResult extends SessionSavePointCopy, BuildLaunchArgsResult {
  /** DevChain calls it after it binds the prepared transcript to the session row. */
  commitBoundTranscript?: () => Promise<void>;
}

// Resuming a bound conversation needs neither a source transcript nor a copy helper.
export type ForkResumeInput = Pick<
  BuildLaunchArgsInput,
  | 'profileOptionArgs'
  | 'sessionId'
  | 'projectId'
  | 'providerBinPath'
  | 'cliVersion'
  | 'env'
  | 'trackCheckoutPath'
  | 'questionPluginDir'
>;

export interface SessionForkCapability {
  readonly trackForkConflicts?: RegExp;
  /** Providers accepting positional directories must distinguish them from flag values. */
  readonly trackPathOptions?: {
    afterSeparator: 'directory' | 'prompt';
    valueFlags: string[];
    optionalValueFlags?: string[];
  };
  /** Rebuild a prompt-free launch for an already bound copy, without copying again. */
  buildForkResumeArgs?(
    input: ForkResumeInput,
    providerSessionId: string,
    destination?: string,
  ): BuildLaunchArgsResult;
  /**
   * True when `prepareForkLaunch` reads the save point's stored transcript path. DevChain then
   * validates that path under the provider roots first. An ID-based fork leaves it unset.
   */
  readonly forkReadsSavePointTranscript?: boolean;
  /** If present, DevChain probes the CLI version before it allows save or fork. */
  supportsForkForVersion?(cliVersion: string): boolean;
  createSavePoint(input: CreateSessionSavePointInput): Promise<SessionSavePointCopy>;
  prepareForkLaunch(input: PrepareSessionForkLaunchInput): Promise<SessionForkLaunchResult>;
}
