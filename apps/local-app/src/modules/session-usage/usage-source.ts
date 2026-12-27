export interface UsageSource {
  providerName: string;
  transcriptPath?: string | null;
  providerSessionId?: string | null;
}

export const NATIVE_CHILD_PROVIDERS: readonly string[] = ['claude', 'codex', 'opencode'];
