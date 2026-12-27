export interface ProviderTraits {
  /**
   * Which evidence drives busy and idle:
   * - `hook-and-transcript`: `UserPromptSubmit` / `Stop` hooks and transcript turn evidence.
   *   Output never starts busy once any evidence arrived.
   * - `transcript`: transcript turn evidence (open / complete), plus output.
   * - `stop-hook`: output, and the `Stop` hook ends the turn.
   * - `output`: output only; idle is inferred from silence.
   */
  readonly activity: 'hook-and-transcript' | 'transcript' | 'stop-hook' | 'output';
  readonly transcriptTurns: boolean;
  readonly draftClearKeys: readonly string[];
  /** Providers that merge adjacent pastes need their current editor to render a filename chip first. */
  readonly imagePasteChip?: { readonly prompt: string; readonly prefixes: readonly string[] };
  readonly fileUrlForEscapedImagePath?: boolean;
  /**
   * What tells whether a session waits for a person. Absent: nothing.
   * - `claude-agents`: Claude Code itself.
   * - `codex`: the terminal screen and the bound rollout together.
   * - `devin`: menus on the terminal and permission hooks.
   * - `session-log`: open calls in the provider's transcript.
   */
  readonly promptSource?: 'claude-agents' | 'codex' | 'devin' | 'session-log';
}
