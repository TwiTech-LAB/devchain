import type { ProviderTraits } from '../provider-traits.types';

export const ANTIGRAVITY_TRAITS: ProviderTraits = Object.freeze({
  activity: 'output',
  promptSource: 'session-log',
  transcriptTurns: false,
  draftClearKeys: Object.freeze([]),
  fileUrlForEscapedImagePath: true,
});
