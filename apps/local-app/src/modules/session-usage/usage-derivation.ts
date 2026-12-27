import {
  childPrefix,
  deriveChildren,
  type ChildCheckpoint,
  type CaptureExtract,
} from './native-child-checkpoint';
import {
  codexEndPosition,
  codexUsageAfter,
  type CodexPosition,
  type CodexUsage,
} from '../session-reader/parsers/codex-jsonl.parser';
import {
  reconcileIntervals,
  type CopilotUsage,
} from '../session-reader/parsers/copilot-jsonl.parser';
import type { DevinStepSignature } from '../session-reader/parsers/devin-atif.parser';
import type { ModelUsage, UsageExtract } from '../session-reader/usage/usage-extract.types';
import type { UsageRun } from '../storage/sessions/session-usage.store';
import { CHILD_READ_CODES, USAGE_LIMITATIONS as L } from './usage-limitations';
import { decreased, effectiveUsage, sumUsage, totalsDecreased } from './usage-totals';

interface DevinCheckpoint {
  index: number | null;
  signature: DevinStepSignature;
  previous: DevinStepSignature | null;
}

type CopilotIds = CopilotUsage['continuity'];
interface Prefix {
  baseline: ModelUsage[] | CopilotIds | CodexPosition;
  checkpoint: DevinCheckpoint | CopilotIds | ChildCheckpoint | null;
}

interface Derived extends Omit<Prefix, 'baseline'> {
  /** A NULL Codex baseline is position zero. */
  baseline: Prefix['baseline'] | null;
  ownModels?: ModelUsage[];
  models: ModelUsage[];
  carried: ModelUsage[];
  limitations: string[];
}

function checkpoint(steps: DevinStepSignature[]): DevinCheckpoint | null {
  const signature = steps.at(-1);
  return signature ? { index: steps.length - 1, signature, previous: steps.at(-2) ?? null } : null;
}

export function usagePrefix(provider: string, extract: CaptureExtract): Prefix {
  const prefix = ownPrefix(provider, extract);
  return extract.children ? { ...prefix, checkpoint: childPrefix(extract) } : prefix;
}

function ownPrefix(provider: string, extract: UsageExtract): Prefix {
  if (provider === 'copilot') {
    const ids = (extract as CopilotUsage).continuity;
    return { baseline: ids, checkpoint: ids };
  }
  if (provider === 'codex')
    return { baseline: codexEndPosition((extract as CodexUsage).continuity), checkpoint: null };
  return {
    baseline: extract.models,
    checkpoint:
      provider === 'devin' ? checkpoint(extract.continuity as DevinStepSignature[]) : null,
  };
}

function copilot(run: UsageRun, extract: CopilotUsage, limitations: Set<string>): Derived | null {
  const baseline = (run.baseline as CopilotIds | null) ?? {
    shutdownIds: [],
    tailMessageIds: [],
    openEventIds: [],
  };
  const previous = (run.checkpoint as CopilotIds | null) ?? baseline;
  const current = extract.continuity;
  const knownStops = new Set(baseline.shutdownIds);
  const knownMessages = new Set(baseline.tailMessageIds);
  const knownCalls = new Set(baseline.tailApiCallIds ?? []);
  const own = (t: CopilotUsage['tail'][number]) =>
    !(t.messageId && knownMessages.has(t.messageId)) &&
    !(t.apiCallId && knownCalls.has(t.apiCallId));
  const stops = extract.intervals.filter((i) => !knownStops.has(i.shutdownId));
  const tail = extract.tail.filter(own);
  // Opening events copied with the prefix belong to the source's run, not to this one.
  const knownOpen = new Set(baseline.openEventIds);
  const opened = current.openEventIds.some((id) => !knownOpen.has(id));
  // A shutdown also counts work copied with the prefix; the run takes only its own share.
  const { rows, sealed, inseparable } = reconcileIntervals(extract.intervals, {
    shutdownIds: knownStops,
    call: (t) => !own(t),
  });
  const models = sumUsage([...rows, ...sealed.map((t) => t.usage), ...tail.map((t) => t.usage)]);
  // Only an additional shutdown may retire tail evidence. A shortened file
  // alone cannot justify discarding previously captured usage.
  const seen = new Set(current.shutdownIds);
  if (previous.shutdownIds.some((id) => !seen.has(id))) return null;
  const last = (run.lastGood as ModelUsage[] | null) ?? [];
  const replaced = current.shutdownIds.length > previous.shutdownIds.length;
  if (decreased(models, replaced ? last.filter((row) => row.evidence === 'run_summary') : last))
    return null;
  if (tail.length || opened) limitations.add(L.copilotNoShutdown);
  else limitations.delete(L.copilotNoShutdown);
  // An interval that started after the baseline and closed without metrics is uncovered work,
  // whether or not it wrote a reply.
  const uncovered = stops.some(
    (i) => i.unreported?.length || i.opening?.some((id) => !knownOpen.has(id)),
  );
  if (sealed.length || uncovered || inseparable) limitations.add(L.copilotSummaryEmpty);
  else limitations.delete(L.copilotSummaryEmpty);
  return { models, baseline, carried: [], checkpoint: current, limitations: [...limitations] };
}

function sameStep(a: DevinStepSignature, b: DevinStepSignature): boolean {
  return (
    a.timestamp === b.timestamp &&
    a.model === b.model &&
    a.prompt === b.prompt &&
    a.completion === b.completion &&
    a.cached === b.cached &&
    a.cacheCreation === b.cacheCreation
  );
}

function stepTotals(steps: DevinStepSignature[]): ModelUsage[] {
  return sumUsage(
    steps.map((step) => ({
      model: step.model,
      evidence: step.model ? 'request' : 'none',
      input: step.prompt === null ? null : Math.max(0, step.prompt - (step.cached ?? 0)),
      output: step.completion,
      cacheRead: step.cached,
      cacheWrite: step.cacheCreation,
      requestCount: 1,
      firstSeenAt: step.timestamp,
      lastSeenAt: step.timestamp,
      recordedCostUsd: null,
      nativeAmount: null,
      nativeUnit: null,
    })),
  );
}

// A reduced export can retain the preceding step while the latest step's
// counters are still growing. Its revised totals replace the earlier values.
function growingTail(old: DevinCheckpoint, steps: DevinStepSignature[]): boolean {
  if (old.index === null) return false;
  const step = steps[old.index];
  const before = old.signature;
  return (
    !!step &&
    !!old.previous &&
    sameStep(old.previous, steps[old.index - 1]) &&
    step.model === before.model &&
    step.timestamp === before.timestamp &&
    (step.prompt ?? 0) >= (before.prompt ?? 0) &&
    (step.completion ?? 0) >= (before.completion ?? 0)
  );
}

function devinPrefix(
  old: DevinCheckpoint,
  steps: DevinStepSignature[],
  limitations: Set<string>,
): { baseline: ModelUsage[]; retainedBoundary?: DevinCheckpoint } | undefined {
  const matches = steps.flatMap((step, i) => (sameStep(step, old.signature) ? [i] : []));
  if (matches.length === 1) {
    if (matches[0] === old.index) return undefined;
    return { baseline: stepTotals(steps.slice(0, matches[0] + 1)) };
  }
  if (!matches.length) {
    if (growingTail(old, steps)) return undefined;
    const time = old.signature.timestamp;
    if (time && steps.every((step) => step.timestamp)) {
      limitations.add(L.devinExportReduced);
      const prior = steps.filter((step) => Date.parse(step.timestamp!) <= Date.parse(time));
      // A backward export cannot move the counted boundary. Forget its index so
      // even a return at the original position rebases through the restored step.
      return {
        baseline: stepTotals(prior),
        retainedBoundary: prior.length === steps.length ? { ...old, index: null } : undefined,
      };
    }
  }
  limitations.add(L.devinContinuityLost);
  return { baseline: stepTotals(steps) };
}

// The baseline of a Codex run is a position in the cumulative counter, so no table of one
// evidence basis is ever subtracted from a table of another. See provider-standards.md.
function codex(run: UsageRun, extract: CodexUsage, limitations: Set<string>): Derived {
  const last = (run.lastGood as ModelUsage[] | null) ?? [];
  const carried = (run.carried as ModelUsage[] | null) ?? [];
  const position = run.baseline as CodexPosition | null;
  const suffix = codexUsageAfter(extract.continuity, position);
  const models = suffix ? sumUsage([...carried, ...suffix.models]) : last;
  if (!suffix || totalsDecreased(models, last)) {
    limitations.add(L.sourceRewritten);
    return {
      models: last,
      baseline: codexEndPosition(extract.continuity),
      carried: last,
      checkpoint: null,
      limitations: [...limitations],
    };
  }
  if (suffix.unallocated) limitations.add(L.codexIntervalUnallocated);
  return { models, baseline: position, carried, checkpoint: null, limitations: [...limitations] };
}

export function deriveUsage(
  run: UsageRun,
  provider: string,
  extract: CaptureExtract,
): Derived | null {
  const limitations = new Set(run.limitations);
  if (extract.children) for (const code of CHILD_READ_CODES) limitations.delete(code);
  // Each read reports the parent's unmeasured own usage again.
  limitations.delete(L.ownUsagePending);
  for (const code of extract.limitations) limitations.add(code);
  const own = deriveOwn(run, provider, extract, limitations);
  if (!own || !extract.children) return own;
  const checkpoint = deriveChildren(run, extract, limitations);
  const children = Object.values(checkpoint.children).flatMap((part) => part.lastGood);
  return {
    ...own,
    ownModels: own.models,
    models: sumUsage([...own.models, ...children]),
    checkpoint,
    limitations: [...limitations],
  };
}

function deriveOwn(
  run: UsageRun,
  provider: string,
  extract: UsageExtract,
  limitations: Set<string>,
): Derived | null {
  // The whole-file code would describe the copied prefix; the suffix sets it below.
  if (provider === 'codex') limitations.delete(L.codexIntervalUnallocated);
  const prefix = ownPrefix(provider, extract);
  const last = (run.lastGood as ModelUsage[] | null) ?? [];
  if (
    run.baseline === null &&
    (limitations.has(L.baselineUnknown) || limitations.has(L.prefixNotCaptured))
  ) {
    return { ...prefix, models: last, carried: last, limitations: [...limitations] };
  }
  if (provider === 'copilot') return copilot(run, extract as CopilotUsage, limitations);
  if (provider === 'codex') return codex(run, extract as CodexUsage, limitations);

  let baseline = (run.baseline as ModelUsage[] | null) ?? [];
  let carried = (run.carried as ModelUsage[] | null) ?? [];
  if (provider === 'devin' && run.checkpoint) {
    const reduced = devinPrefix(
      run.checkpoint as DevinCheckpoint,
      extract.continuity as DevinStepSignature[],
      limitations,
    );
    if (reduced) {
      baseline = reduced.baseline;
      if (reduced.retainedBoundary) prefix.checkpoint = reduced.retainedBoundary;
      carried = last;
    }
  }
  let models = effectiveUsage(extract.models, baseline, carried);
  if (decreased(extract.models, baseline) || decreased(models, last)) {
    limitations.add(provider === 'devin' ? L.devinContinuityLost : L.sourceRewritten);
    baseline = extract.models;
    carried = last;
    models = last;
  }
  return {
    models,
    baseline,
    carried,
    checkpoint: prefix.checkpoint,
    limitations: [...limitations],
  };
}
