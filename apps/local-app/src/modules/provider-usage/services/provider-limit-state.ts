import { PROVIDER_USAGE_NEAR_LIMIT_PERCENT, type UsageWindow } from '@devchain/shared';
import { sha256Prefix } from './provider-usage-accounts';

/** A limited window keeps its warning down to this percent, so that 89-90-89 is one warning. */
const LIMIT_RELEASE_PERCENT = 85;
const FORGET_AFTER_MS = 24 * 60 * 60_000;

export type ProviderLimitLevel = 'near_limit' | 'exhausted';

/** What the last good check that contained the window reported. */
interface LimitReading {
  scope: 'account' | 'model';
  window: Readonly<UsageWindow>;
  observedAtMs: number;
  /** The latest check of the account was good and contained the window. */
  confirmed: boolean;
}

export type ProviderLimitWarning = LimitReading & { level: ProviderLimitLevel };

/** Proof that a good check ended a warning. Without it a missing warning is not a recovery. */
export type ProviderLimitRecovery = LimitReading & {
  level: null;
  recovery: 'window_reset' | 'usage_dropped';
};

export type ProviderLimitState = ProviderLimitWarning | ProviderLimitRecovery;

/** Keyed by window ID. */
export type ProviderLimitStates = ReadonlyMap<string, ProviderLimitState>;

export function limitLevel(
  usedPercent: number,
  previous: ProviderLimitLevel | null,
): ProviderLimitLevel | null {
  if (usedPercent >= 100) return 'exhausted';
  const threshold = previous === null ? PROVIDER_USAGE_NEAR_LIMIT_PERCENT : LIMIT_RELEASE_PERCENT;
  return Math.round(usedPercent) >= threshold ? 'near_limit' : null;
}

/**
 * The states of one account after a check; `usage` is null when the check gave no data.
 * Only a window that the check reported can change its level or end its warning.
 */
export function nextLimitStates(
  previous: ProviderLimitStates,
  usage: { windows: readonly UsageWindow[]; extras: readonly UsageWindow[] } | null,
  nowMs: number,
): ProviderLimitStates {
  const next = new Map<string, ProviderLimitState>();
  const reported = new Set<string>();
  const observe = (scope: ProviderLimitState['scope'], windows: readonly UsageWindow[]) => {
    for (const window of windows) {
      reported.add(window.id);
      const stored = previous.get(window.id);
      const known = stored && !isForgotten(stored, nowMs) ? stored : null;
      const level = limitLevel(window.usedPercent, known?.level ?? null);
      const reading = { scope, window, observedAtMs: nowMs, confirmed: true };
      if (level) next.set(window.id, { ...reading, level });
      else if (known)
        next.set(window.id, { ...reading, level, recovery: recoveryOf(known, nowMs) });
    }
  };
  observe('account', usage?.windows ?? []);
  observe('model', usage?.extras ?? []);
  for (const [id, state] of previous) {
    if (!reported.has(id) && !isForgotten(state, nowMs)) {
      next.set(id, { ...state, confirmed: false });
    }
  }
  return next;
}

function recoveryOf(known: ProviderLimitState, nowMs: number): ProviderLimitRecovery['recovery'] {
  if (known.level === null) return known.recovery;
  const { resetsAt } = known.window;
  return resetsAt !== null && resetsAt * 1000 <= nowMs ? 'window_reset' : 'usage_dropped';
}

/** The reset time has passed and no good check has seen the window since. */
export function isResetDue({ window, observedAtMs }: ProviderLimitState, nowMs: number): boolean {
  if (window.resetsAt === null) return false;
  const resetMs = window.resetsAt * 1000;
  return resetMs <= nowMs && observedAtMs < resetMs;
}

export function isForgotten({ window, observedAtMs }: ProviderLimitState, nowMs: number): boolean {
  const resetMs = window.resetsAt === null ? observedAtMs : window.resetsAt * 1000;
  return nowMs >= Math.max(observedAtMs, resetMs) + FORGET_AFTER_MS;
}

export function accountRef(accountKey: string): string {
  return sha256Prefix(accountKey);
}

/** The facts of a window that the project status and the change feed both state. */
export function describeWindow(accountKey: string, { window, scope }: ProviderLimitState) {
  return {
    windowRef: sha256Prefix(`${accountKey}\0${window.id}`),
    window: window.kind,
    scope,
    remainingPercent: Math.max(0, 100 - Math.round(window.usedPercent)),
    resetsAt: window.resetsAt === null ? null : new Date(window.resetsAt * 1000).toISOString(),
  };
}
