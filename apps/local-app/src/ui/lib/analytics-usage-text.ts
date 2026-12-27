/** Fixed text of the Analytics usage views. Keep every user-facing usage label here. */

export const EVIDENCE_LABELS: Record<string, string> = {
  request: 'reported per request',
  turn_context: 'selected for the turn',
  run_summary: 'reported at shutdown',
  none: 'model not reported',
};

export const NOT_REPORTED = 'not reported';

export const CAPTURE_STATE_LABELS: Record<string, string> = {
  complete: 'Complete',
  partial: 'Partial',
  unavailable: 'Unavailable',
  open: 'In progress',
  final_pending: 'In progress',
};

/** One sentence per limitation code of the session usage capture. */
export const LIMITATION_SENTENCES: Record<string, string> = {
  baseline_unknown:
    'The state before the run could not be read, so usage before the first good read is not counted.',
  prefix_not_captured:
    'An adopted run of a forked session: the copied history is not counted twice.',
  adopted_running:
    "An adopted run: the parent's whole source was counted at the first capture. Sub-agent usage present at that capture counts as earlier work.",
  source_rewritten:
    'The source got smaller without proof of continuity; the last good totals were kept.',
  source_gone_at_cleanup:
    'The source was gone before the final capture; the last good totals stay.',
  final_read_failed: 'The final read failed three times; the last good totals stay.',
  rebind_overlap_unverified: 'After a rebind, the two sources may overlap.',
  owner_lost: 'A forced disconnect left the run unfinished on its VM.',
  handoff_budget_exceeded: 'The run was sealed when its connect or disconnect time ran out.',
  subagents_not_included: 'Sub-agent usage is not included.',
  children_baseline_unknown:
    "Sub-agent usage before a sub-agent's first successful read could not be separated from earlier work.",
  child_unreadable:
    'A sub-agent transcript could not be read. Only previously captured usage is included for that sub-agent.',
  child_unlocated:
    'A sub-agent transcript was not found, or more than one matched. Only previously captured usage is included for that sub-agent.',
  children_partial:
    'Some sub-agent usage is incomplete: a sub-agent has missing usage records, or nesting is too deep.',
  codex_total_mismatch: 'A Codex total differs from the sum of its parts.',
  codex_interval_unallocated: 'Part of the Codex usage could not be assigned to a model.',
  cache_not_reported: 'The provider reports no cache counts.',
  agy_row_undecodable: 'Some usage rows could not be decoded.',
  copilot_no_shutdown:
    'Copilot usage after the last shutdown has no shutdown total yet. Calls without a usage record count output only.',
  copilot_summary_empty:
    'A Copilot shutdown did not report all usage of this run. Its other calls count from their usage records, or output only. Parts that cannot be split are left out.',
  own_usage_pending:
    'The session made calls with no reported usage. Its sub-agent usage is included; its own usage counts when the provider reports it.',
  devin_export_reduced: 'A Devin export lost its last counted step; the count was rebased.',
  devin_continuity_lost: 'The last counted Devin step was not found; counting restarted.',
};

export function limitationSentence(code: string): string {
  return LIMITATION_SENTENCES[code] ?? `Recorded limitation: ${code}.`;
}

/** Native provider units. They are not money and never get a currency sign. */
export const NATIVE_UNIT_LABELS: Record<string, string> = {
  copilot_requests_cost: 'Copilot request units',
};

export function nativeUnitLabel(unit: string): string {
  return NATIVE_UNIT_LABELS[unit] ?? unit;
}

/** Why an estimate can differ from the price of the requests. */
export const ESTIMATE_NOTE_SENTENCES: Record<string, string> = {
  cache_not_split: 'Cached input is not reported separately, so the estimate is probably too high.',
  base_rate:
    'Priced at the base rate. A higher rate can apply to requests above 200k input tokens.',
};

const sessions = (count: number) => `${count} ${count === 1 ? 'session' : 'sessions'}`;

export const USAGE_TEXT = {
  drawerTitle: 'Sessions and coverage',
  drawerDescription:
    'Recorded sessions, their usage and limits, and agent time for the selected track and period.',
  loadFailed: 'Failed to load usage.',
  sessionBasis: 'Sessions started in this period.',
  phaseTimeBasis: 'Phases created in this period.',
  notPriced: 'not priced',
  incompleteEstimate: 'incomplete',
  incompleteAmount: 'Incomplete: a part of the usage has no price or an incomplete one.',
  underAmount: (amount: string) => `under ${amount}`,
  priceBasis: (date: string | null) =>
    `Estimated at list prices${date ? ` of ${date}` : ''}. Not a bill.`,
  estimatedCost: 'Estimated cost (USD)',
  agentTime: 'Agent time',

  fullyPriced: (priced: number, used: number) =>
    used
      ? `Fully priced: ${priced} of ${sessions(used)} with usage.`
      : 'No session has recorded usage.',
  unpricedModels: (models: { model: string | null; runCount: number }[]) =>
    `Not priced: ${models
      .map(({ model, runCount }) => `${model ?? EVIDENCE_LABELS.none} (${sessions(runCount)})`)
      .join(', ')}.`,

  withoutRecordedCost: (count: number) => `incomplete: ${sessions(count)} without a recorded cost`,

  agentTimeHeading: 'Agent time on corrections',
  agentTimeNote: 'Agent time is an estimate. It is not elapsed time.',
  originalTime: 'Original work',
  correctionTime: 'Corrections',
  noTime: 'no time recorded',
  underMinute: 'under 1m',
  unknownEpics: (count: number) => `unknown for ${count} deleted ${count === 1 ? 'epic' : 'epics'}`,
  timeCoverage: (withTime: number, phases: number) =>
    `Phases with recorded time: ${withTime} of ${phases}.`,
  noPhases: 'No phase was created in this period.',
  thisPhase: 'This phase and its remediations.',

  placedHeading: 'Usage of this epic',
  placedTotal: 'Whole epic',
  placedExact: 'Exact part',
  placedEstimated: 'Estimated part',
  placedCorrections: 'Corrections',
  placedNote:
    'The exact part is from sessions that worked only on this epic. The rest is an estimate: a share of sessions that also worked elsewhere, split by agent time.',
  placedNone: 'No usage is recorded for this epic.',
  phaseSessions: 'Sessions linked only to this phase',
  acceptance: {
    approved: 'Latest code review decision: approved.',
    not_approved: 'Latest code review decision: not approved.',
    not_recorded: 'Code review decision: not recorded.',
  } as Record<string, string>,
  sharedHeading: 'Shared sessions',
  sharedNote:
    'Also worked on other phases. This epic gets a share by agent time; the amounts below are for the whole session.',
  sharedEstimate: 'Whole session, estimated cost:',
  phaseEmpty:
    'No recorded session is linked to this phase. Sessions with no phase link are under Sessions and coverage.',

  recordedCost: 'Recorded cost (USD, recorded by the provider)',
  configured: (model: string | null) => `Configured: ${model ?? 'not set'}`,
  incomplete: (rows: number) =>
    `incomplete: ${rows} ${rows === 1 ? 'row has' : 'rows have'} no value`,
  notLinked: 'Not linked to work',
  limitsHeading: 'Limits in this period',
};
