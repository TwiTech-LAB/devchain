export interface NativeQuestion {
  text?: string;
  parts: {
    text: string;
    header?: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
}

/** Only an opaque call ID and the public prompt cross the reader boundary. */
export type LogPrompt = {
  id: string;
  createdAt: number;
  subagent: { id: string; type: string } | null;
} & ({ kind: 'question'; question: NativeQuestion } | { kind: 'permission'; tool: string });

/** Ordered answers, explicit rejection, or a verified end without readable answers. */
export type LogPromptEnd = string[][] | 'error' | null;

/** Devin can timestamp a result up to one second before the relay timestamps its hook. */
export const DEVIN_CLOCK_SKEW_MS = 1000;

export type DevinCall = { readonly firedAtMs: number } & (
  | { readonly kind: 'question'; readonly id: string }
  | { readonly kind: 'permission'; readonly id: string | null }
);

export interface DevinHooks {
  readonly calls: readonly DevinCall[];
  readonly posts: readonly { readonly id: string; readonly firedAtMs: number }[];
}
