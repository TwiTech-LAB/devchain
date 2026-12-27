import type { ProviderTraits } from '../provider-traits.types';

export const COPILOT_TRAITS: ProviderTraits = Object.freeze({
  activity: 'stop-hook',
  transcriptTurns: false,
  promptSource: 'session-log',
  draftClearKeys: Object.freeze([]),
  imagePasteChip: Object.freeze({ prompt: '❯', prefixes: Object.freeze(['[image: ', '[📷 ']) }),
});
