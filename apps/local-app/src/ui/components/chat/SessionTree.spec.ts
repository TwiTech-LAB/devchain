import type { SavePointAvailability } from '@/ui/lib/sessions';
import { savePointsUnavailableReason } from './SessionTree';

type Reason = Extract<SavePointAvailability, { available: false }>['reason'];

describe('savePointsUnavailableReason', () => {
  it.each<[Reason, string]>([
    ['PROVIDER_UNSUPPORTED', 'Save points are not available for this provider yet.'],
    ['TEAM_MEMBER', 'Save points are not available for team members.'],
    ['TRACK_CHECKOUT_MISSING', 'The track checkout is missing.'],
    ['TRACK_NOT_ACTIVE', 'The track is not active.'],
  ])('names the cause of %s', (reason, text) => {
    expect(savePointsUnavailableReason(reason)).toBe(text);
  });

  it.each(['A_NEWER_REASON', 'toString'])('names no cause for the unknown reason %s', (reason) => {
    expect(savePointsUnavailableReason(reason as Reason)).toBe('Save points are not available.');
  });
});
