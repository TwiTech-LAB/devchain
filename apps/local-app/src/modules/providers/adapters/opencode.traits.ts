import type { ProviderTraits } from '../provider-traits.types';

export const OPENCODE_TRAITS: ProviderTraits = Object.freeze({
  activity: 'output',
  promptSource: 'session-log',
  transcriptTurns: false,
  draftClearKeys: Object.freeze([]),
});
