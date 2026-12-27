import { plural } from './analytics';

/** Fixed text of the Analytics review views. Keep every user-facing review label here. */

export const NOT_RECORDED = 'Not recorded';

export const REVIEW_STATE_LABELS = {
  open: 'Open',
  decided: 'Decided',
  superseded: 'Superseded',
  undelivered: 'Undelivered',
  delivery_not_confirmed: 'Delivery not confirmed',
} as const;

export const DELIVERY_LABELS = {
  open: 'Delivered',
  undelivered: 'Undelivered',
  delivery_not_confirmed: 'Delivery not confirmed',
} as const;

export const RECIPIENT_STATE_LABELS = {
  delivered: 'delivered',
  failed: 'failed',
  not_confirmed: 'not confirmed',
} as const;

export const DECISION_LABELS = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
} as const;

export const CORRECTION_PATHS = ['epic', 'direct', 'pending'] as const;
export const CORRECTION_PATH_LABELS: Record<(typeof CORRECTION_PATHS)[number], string> = {
  epic: 'Remediation epic',
  direct: 'Direct fix',
  pending: 'Next review pending',
};

export const REVIEW_ROWS = {
  requests: 'Requests',
  undelivered: 'Undelivered',
  deliveryNotConfirmed: 'Delivery not confirmed',
  decisions: 'Decisions',
  firstPass: 'First-pass approvals',
  reReviews: 'Re-reviews',
  open: 'Open',
  corrections: 'Changes requested',
  approvedAfterReturn: 'Approved after a return',
} as const;

export const FINDING_TIERS = ['critical', 'defect'] as const;
export const FINDING_TIER_LABELS: Record<(typeof FINDING_TIERS)[number], string> = {
  critical: 'Critical',
  defect: 'Defect',
};

export const FINDING_STATE_LABELS = { open: 'Open', fixed: 'Fixed' } as const;

export const FINDING_ROWS = {
  recorded: 'Findings recorded',
  fixed: FINDING_STATE_LABELS.fixed,
  open: FINDING_STATE_LABELS.open,
  notFixed: 'Not fixed at a re-review',
  coverage: 'Changes requested with findings',
} as const;

export const REVIEW_TEXT = {
  heading: 'Reviews',
  drawerDescription: 'Recorded code reviews and correction rounds.',
  loading: 'Loading reviews',
  failed: 'Failed to load reviews.',
  finalHeading: 'Final review',
  correctionsHeading: 'Correction rounds',
  findingsHeading: 'Findings',
  findings: (count: number) => `Findings (${count})`,
  findingsNotRecorded: `Findings: ${NOT_RECORDED}`,
  ofRound: (number: number) => ` of round ${number}`,
  listedIn: (rounds: number) => `Listed in ${plural(rounds, 'round', 'rounds')}`,
  basis: (since: string) =>
    `Requests sent in this period. First-pass uses the date of the first decision. Recorded since ${since}; earlier reviews are not recorded.`,
  emptyTitle: 'No reviews recorded yet',
  emptyDescription: 'Reviews appear here when an agent asks for a code review.',
  emptyPeriodTitle: 'No reviews in this period',
  emptyPeriodDescription: 'No review was requested in this track between these dates.',
  stale: 'Reviews were not refreshed.',
  rounds: (count: number) => plural(count, 'round', 'rounds'),
  openPhase: (name: string) => `Open phase ${name}`,
  firstApproved: 'approved at first review',
  firstReturned: 'returned at first review',
  approvalNotRecorded: 'approval not recorded',
  requested: 'Requested',
  superseded: 'Superseded',
  supersededDetail: 'A newer delivered request covers this phase',
  unknownAgent: 'unknown agent',
  by: (name: string | null | undefined): string => `By ${name ?? REVIEW_TEXT.unknownAgent}`,
  to: (names: readonly string[]) => `To ${names.join(', ')}`,
  noRecipient: 'No agent recipient',
  round: (number: number) => `Round ${number}`,
  correctedBy: (path: (typeof CORRECTION_PATHS)[number]) =>
    `Correction: ${CORRECTION_PATH_LABELS[path].toLowerCase()}`,
  returnToApproval: (elapsed: string) => `${elapsed} from first return to approval`,
};

/** The line under the measures. A missing count is never a zero. */
export function reviewsSummary(
  decisions: number | null,
  approved: number | null,
  phases: number | null,
): string {
  if (decisions === null && phases === null) return NOT_RECORDED;
  const missing = NOT_RECORDED.toLowerCase();
  const recorded =
    decisions === null
      ? `decisions ${missing}`
      : `${plural(decisions, 'decision', 'decisions')} recorded`;
  const firstPass =
    approved === null || phases === null
      ? missing
      : `${approved} of ${plural(phases, 'phase', 'phases')}`;
  return `${recorded} · first-pass ${firstPass}`;
}
