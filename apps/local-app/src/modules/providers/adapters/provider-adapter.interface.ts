import type { ProviderTraits } from '../provider-traits.types';

export interface McpServerEntry {
  alias: string;
  endpoint: string;
  transport?: string;
}

export interface LaunchInitialPromptBehavior {
  preKeys?: string[];
  preDelayMs?: number;
}

export interface RuntimePromptBehavior {
  postPasteDelayMs?: number;
  /**
   * Type the follow note after a DevChain paste (`delivery.ts` `FOLLOW_NOTE`). Only for a
   * provider that hands a collapsed paste to the model as untrusted content: the note is
   * typed as keys, and an open dialog in any other provider could read them as shortcuts.
   */
  followNote?: boolean;
  /** Line prefix of the input box; enables the after-submit check in `delivery.ts`. Never `>`. */
  inputPromptMarker?: string;
}

export interface TerminalOutputBehavior {
  /**
   * When true, the adapter emits raw VT-style output: bare LF means
   * cursor-down-only, cursor positioning is done explicitly via CSI sequences,
   * and the terminal pipeline must NOT add CR before LF. When undefined or
   * false, the pipeline normalizes bare LFs to CRLF on the server side
   * (required because xterm.js runs with convertEol:false for Claude's sake).
   */
  rawLineEndings?: boolean;
  /**
   * When true, the provider runs as a full-screen TUI that legitimately uses the
   * terminal alternate screen. The terminal pipeline then KEEPS alt-screen on
   * (tmux `alternate-screen on`) and does NOT strip the `?1049/?1047/?47` DECSET
   * toggles from the PTY stream — critical because TUIs emit a combined
   * `ESC[?1049;1000h` (alt-screen + mouse-tracking) and stripping the whole DECSET
   * would drop mouse-tracking as collateral, breaking wheel passthrough. When
   * undefined or false, alt-screen is suppressed (tmux `alternate-screen off` and
   * the strip stays active) so line-streaming CLIs accumulate scrollback — the
   * broader, safer default.
   */
  usesAlternateScreen?: boolean;
}

export interface AddMcpServerOptions {
  endpoint: string;
  alias?: string;
  extraArgs?: string[];
}

export interface BuildLaunchArgsInput {
  /** A fork launch comes from `SessionForkCapability.prepareForkLaunch`, never from here. */
  mode: 'new' | 'restore';
  /** The existing provider session ID for a restore. */
  providerSessionId?: string;
  /**
   * The devchain `sessions.id` of this launch, so a
   * deterministic-binding adapter can anchor its transcript to it: Copilot
   * passes it as the provider session UUID on `mode:'new'` (`--session-id
   * <sessions.id>`) and ignores it on restore; Devin derives its DevChain-owned
   * `--export` path from it on new AND restore (a resume re-writes the full
   * conversation to the fresh path).
   */
  sessionId?: string;
  /** The project this launch runs in. */
  projectId?: string;
  /** Set on every managed launch in a fork-created track, independently of copying. */
  trackCheckoutPath?: string;
  profileOptionArgs: string[];
  /**
   * Pre-rendered initial prompt, supplied ONLY for adapters that declare an
   * `initialPromptSeedMode` (opt-in launch-time seeding). `argv`-mode adapters
   * emit it as an argv value here; `stdin`-mode adapters ignore it (the launch
   * pipeline pipes it to the process after start). Undefined for every provider
   * that uses the default post-launch paste path, and whenever no initial prompt
   * is configured for the project.
   */
  initialPrompt?: string;
  /**
   * Raw `<bin> --version` output of the binary this launch runs. Always supplied for an
   * adapter that sets `requiresCliVersion`; for one that sets `optionalCliVersion`, only
   * when the probe succeeded.
   */
  cliVersion?: string;
  /** The binary this launch runs; lets an adapter name it in version errors. */
  providerBinPath?: string;
  /** The launch env resolved so far. An adapter that returns `env` builds on this one. */
  env?: Readonly<Record<string, string>> | null;
}

export interface BuildLaunchArgsResult {
  argv: string[];
  /** When set, replaces the launch env. Leave undefined to keep the input env. */
  env?: Record<string, string>;
}

export interface TrackMcpPolicy {
  readonly registration: 'launch' | 'relay';
  readonly conflicts: (args: string[]) => boolean;
  readonly supportsVersion?: (version: string) => boolean;
  readonly apply: (url: string, args: BuildLaunchArgsResult) => BuildLaunchArgsResult;
}

export interface ProviderAdapter {
  readonly trackMcp?: TrackMcpPolicy;
  readonly providerName: string;
  readonly traits?: ProviderTraits;
  readonly launchInitialPromptBehavior?: LaunchInitialPromptBehavior;
  readonly runtimePromptBehavior?: RuntimePromptBehavior;
  readonly terminalOutputBehavior?: TerminalOutputBehavior;
  /**
   * Opt-in initial-prompt seeding at launch time, instead of the default
   * post-launch out-of-band paste. Set this for TUIs where a post-launch paste
   * is fragile (e.g. agy's bubbletea UI). When set, the
   * launch pipeline renders the initial prompt BEFORE `resolveLaunchConfig()`,
   * threads it into `buildLaunchArgs` as `initialPrompt`, and SKIPS the
   * post-launch paste.
   *
   * - `'argv'`: the adapter emits the prompt as an argv value from
   *   `buildLaunchArgs` (note: argv is visible in `ps`/`/proc`).
   * - `'stdin'`: the pipeline pipes the prompt to the process after start
   *   (no paste); the adapter's `buildLaunchArgs` ignores `initialPrompt`.
   *
   * Leave undefined to keep the existing post-launch paste path unchanged.
   */
  readonly initialPromptSeedMode?: 'argv' | 'stdin';
  /**
   * Environment variables the provider needs cleared from its launch
   * environment (passed to `env -u <KEY>`). Lets a provider opt out of
   * inherited vars without callers hardcoding provider-specific behavior.
   */
  readonly launchUnsetEnv?: readonly string[];
  /** DevChain-owned environment overrides applied after provider and profile configuration. */
  readonly launchEnv?: Readonly<Record<string, string>>;
  /**
   * Environment variable keys that MUST NOT be set in a provider's configured
   * environment (provider or config env). When any is set, `resolveLaunchConfig`
   * throws BEFORE the process starts. Used for vars that would let launch succeed
   * but break read-time invariants — e.g. Copilot rejects `COPILOT_HOME` and `HOME`
   * (R4) because a relocated store passes launch then fails transcript-path validation
   * (`PROVIDER_ROOTS` is `os.homedir()`-relative). Only configured keys are refused:
   * an inherited key stays unless `launchUnsetEnv` strips it (this process's own
   * `HOME` stays). Provider-agnostic mechanism.
   */
  readonly launchRejectEnv?: readonly string[];
  /**
   * When true, the launch pipeline probes `<bin> --version` before every launch and
   * restore and passes the output to `buildLaunchArgs` as `cliVersion`. A failed probe stops
   * the launch.
   */
  readonly requiresCliVersion?: true;
  /** Rejects an unsupported version without building launch arguments or writing settings. */
  assertSupportedCliVersion?(cliVersion: string, binPath: string): void;
  /**
   * When true, the launch pipeline probes `<bin> --version` before every launch, restore and
   * fork that has no version yet. A failed probe logs a warning and the launch continues
   * without `cliVersion`. Unlike `requiresCliVersion`, save points do not probe.
   */
  readonly optionalCliVersion?: true;
  buildLaunchArgs(input: BuildLaunchArgsInput): BuildLaunchArgsResult;
}
