import { isAlwaysEnabledSkillSource } from '../../../common/constants/built-in-skill-sources';
import { createLogger } from '../../../common/logging/logger';
import {
  DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS,
  DEFAULT_EPIC_ASSIGNED_TEMPLATE,
  DEFAULT_MESSAGING_FOLLOW_NOTE,
  DEFAULT_MESSAGE_POOL_DELAY_MS,
  DEFAULT_MESSAGE_POOL_ENABLED,
  DEFAULT_MESSAGE_POOL_MAX_MESSAGES,
  DEFAULT_MESSAGE_POOL_MAX_WAIT_MS,
  DEFAULT_MESSAGE_POOL_SEPARATOR,
  DEFAULT_SKILLS_SYNC_ON_STARTUP,
  DEFAULT_TERMINAL_INPUT_MODE,
  DEFAULT_TERMINAL_SCROLLBACK,
  DEFAULT_TERMINAL_SEED_MAX_BYTES,
  DEFAULT_TERMINAL_SUPPRESS_CTRL_C_WITH_SELECTION,
  MAX_ACTIVITY_IDLE_TIMEOUT_MS,
  MAX_MESSAGE_POOL_DELAY_MS,
  MAX_MESSAGE_POOL_MAX_MESSAGES,
  MAX_MESSAGE_POOL_MAX_WAIT_MS,
  MAX_TERMINAL_SCROLLBACK,
  MAX_TERMINAL_SEED_MAX_BYTES,
  MIN_ACTIVITY_IDLE_TIMEOUT_MS,
  MIN_MESSAGE_POOL_DELAY_MS,
  MIN_MESSAGE_POOL_MAX_MESSAGES,
  MIN_MESSAGE_POOL_MAX_WAIT_MS,
  MIN_TERMINAL_SCROLLBACK,
  MIN_TERMINAL_SEED_MAX_BYTES,
  TERMINAL_INPUT_MODES,
  type TerminalInputMode,
} from '../services/settings.constants';

const logger = createLogger('SettingsCodecs');

/** Text writers may store raw text or one JSON-quoted string. */
export function decodeStoredString(value: string | undefined, trimRaw = true): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return trimRaw ? trimmed : value;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // Legacy rows can store raw text.
  }
  return trimRaw ? trimmed : value;
}

function integerCodec(fallback: number, min: number, max: number, positiveOnly: boolean) {
  const normalize = (value: number) =>
    Number.isFinite(value) ? Math.max(min, Math.min(Math.trunc(value), max)) : fallback;
  return {
    decode(raw: string | undefined): number {
      const text = decodeStoredString(raw)?.trim();
      if (!text) return fallback;
      const value = Number(text);
      if (!Number.isFinite(value) || (positiveOnly && value <= 0)) return fallback;
      return normalize(value);
    },
    encode: (value: number): string => String(normalize(value)),
    normalize,
  };
}

function booleanCodec(fallback: boolean) {
  return {
    decode(raw: string | undefined): boolean {
      const decoded = decodeStoredString(raw);
      return decoded === undefined ? fallback : decoded === 'true';
    },
    encode: (value: boolean): string => String(value),
  };
}

function normalizeSkillSources(
  raw: Record<string, unknown>,
  keepAlwaysEnabled: boolean,
): Record<string, boolean> {
  const entries = Object.entries(raw).flatMap(([name, value]): [string, boolean][] => {
    const key = name.trim().toLowerCase();
    if (!key || typeof value !== 'boolean') return [];
    return keepAlwaysEnabled || !isAlwaysEnabledSkillSource(key) ? [[key, value]] : [];
  });
  return Object.fromEntries(entries);
}

function resolveInputMode(value: string | undefined): TerminalInputMode {
  return TERMINAL_INPUT_MODES.find((mode) => mode === value) ?? DEFAULT_TERMINAL_INPUT_MODE;
}

export const settingsCodecs = {
  'messaging.followNote': {
    decode(raw: string | undefined): boolean {
      const value = decodeStoredString(raw);
      return value === undefined ? DEFAULT_MESSAGING_FOLLOW_NOTE : value !== 'false';
    },
    encode: (value: boolean): string => String(value),
  },
  'skills.syncOnStartup': {
    decode(raw: string | undefined): boolean {
      const value = decodeStoredString(raw);
      return value?.trim() ? value === 'true' : DEFAULT_SKILLS_SYNC_ON_STARTUP;
    },
    encode: (value: boolean): string => String(value),
  },
  'activity.idleTimeoutMs': integerCodec(
    DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS,
    MIN_ACTIVITY_IDLE_TIMEOUT_MS,
    MAX_ACTIVITY_IDLE_TIMEOUT_MS,
    true,
  ),
  'terminal.scrollback.lines': integerCodec(
    DEFAULT_TERMINAL_SCROLLBACK,
    MIN_TERMINAL_SCROLLBACK,
    MAX_TERMINAL_SCROLLBACK,
    false,
  ),
  'terminal.seeding.maxBytes': integerCodec(
    DEFAULT_TERMINAL_SEED_MAX_BYTES,
    MIN_TERMINAL_SEED_MAX_BYTES,
    MAX_TERMINAL_SEED_MAX_BYTES,
    false,
  ),
  'terminal.inputMode': {
    decode: (raw: string | undefined): TerminalInputMode =>
      resolveInputMode(decodeStoredString(raw)),
    encode: resolveInputMode,
  },
  'terminal.suppressCtrlCWithSelection': booleanCodec(
    DEFAULT_TERMINAL_SUPPRESS_CTRL_C_WITH_SELECTION,
  ),
  'messagePool.enabled': booleanCodec(DEFAULT_MESSAGE_POOL_ENABLED),
  'messagePool.delayMs': integerCodec(
    DEFAULT_MESSAGE_POOL_DELAY_MS,
    MIN_MESSAGE_POOL_DELAY_MS,
    MAX_MESSAGE_POOL_DELAY_MS,
    true,
  ),
  'messagePool.maxWaitMs': integerCodec(
    DEFAULT_MESSAGE_POOL_MAX_WAIT_MS,
    MIN_MESSAGE_POOL_MAX_WAIT_MS,
    MAX_MESSAGE_POOL_MAX_WAIT_MS,
    true,
  ),
  'messagePool.maxMessages': integerCodec(
    DEFAULT_MESSAGE_POOL_MAX_MESSAGES,
    MIN_MESSAGE_POOL_MAX_MESSAGES,
    MAX_MESSAGE_POOL_MAX_MESSAGES,
    true,
  ),
  'messagePool.separator': {
    decode: (raw: string | undefined): string =>
      decodeStoredString(raw) ?? DEFAULT_MESSAGE_POOL_SEPARATOR,
    encode: (value: string): string => JSON.stringify(value),
  },
  'events.epicAssigned.template': {
    decode: (raw: string | undefined): string | undefined => decodeStoredString(raw, false),
    effective: (raw: string | undefined): string =>
      decodeStoredString(raw, false)?.trim() || DEFAULT_EPIC_ASSIGNED_TEMPLATE,
    encode: (value: string | null): string => JSON.stringify(value ?? ''),
  },
  'skills.sources': {
    decode(
      raw: string | undefined,
      keepAlwaysEnabled = false,
    ): Record<string, boolean> | undefined {
      const text = raw?.trim();
      if (!text) return undefined;
      try {
        let parsed: unknown = JSON.parse(text);
        // A legacy row stores the object text as a JSON string.
        if (typeof parsed === 'string') {
          if (!parsed.trim()) return undefined;
          parsed = JSON.parse(parsed);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
        return normalizeSkillSources(parsed as Record<string, unknown>, keepAlwaysEnabled);
      } catch (error) {
        logger.warn({ error }, 'Failed to parse skills.sources');
        return undefined;
      }
    },
    encode(value: Record<string, boolean>, keepAlwaysEnabled = false): string {
      return JSON.stringify(normalizeSkillSources(value, keepAlwaysEnabled));
    },
  },
};
