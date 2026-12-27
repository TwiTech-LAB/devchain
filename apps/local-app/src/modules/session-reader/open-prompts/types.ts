import type { DevinHooks, LogPrompt, LogPromptEnd } from '../../hooks/services/log-prompt';

export interface PromptSource {
  path: string;
  providerSessionId: string;
  devinHooks?: () => DevinHooks | undefined;
}

/** The provider ID identifies the call. The request ID identifies this opening in DevChain. */
export type KnownPrompt = Pick<LogPrompt, 'kind' | 'id' | 'createdAt' | 'subagent'> & {
  requestId: string;
};

export interface PromptSnapshot {
  open: LogPrompt[];
  /** Request IDs of known calls whose end the reader verified. */
  ended: ReadonlyMap<string, LogPromptEnd>;
  /** Latest result time by raw call ID for Devin questions and calls named by hooks. */
  devinResults?: ReadonlyMap<string, number>;
}

/** One instance per source. Null means the snapshot is incomplete. */
export type OpenPromptReader = (known: readonly KnownPrompt[]) => Promise<PromptSnapshot | null>;
