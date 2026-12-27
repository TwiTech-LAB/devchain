import { limitLevel, type ProviderLimitLevel } from './provider-limit-state';

// Layer: pure unit. The boundary values of the rule need no checker and no clock.
describe('limitLevel', () => {
  it.each<[number, ProviderLimitLevel | null, ProviderLimitLevel | null]>([
    [89.4, null, null],
    [89.5, null, 'near_limit'],
    [99.9, null, 'near_limit'],
    [100, null, 'exhausted'],
    [130, 'near_limit', 'exhausted'],
    [84.5, 'near_limit', 'near_limit'],
    [84.5, 'exhausted', 'near_limit'],
    [84.4, 'near_limit', null],
    [84.4, 'exhausted', null],
  ])('%s%% after %s is %s', (percent, previous, expected) => {
    expect(limitLevel(percent, previous)).toBe(expected);
  });
});
