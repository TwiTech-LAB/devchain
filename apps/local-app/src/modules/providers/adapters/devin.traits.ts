import type { ProviderTraits } from '../provider-traits.types';

export const DEVIN_TRAITS: ProviderTraits = Object.freeze({
  promptSource: 'devin',
  activity: 'stop-hook',
  transcriptTurns: false,
  draftClearKeys: Object.freeze(['C-c']),
});
