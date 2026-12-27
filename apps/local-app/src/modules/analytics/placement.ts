import type { RunLink, RunTime } from '../storage/sessions/session-usage.store';
import { isFullyPriced, observedModel, type PricedModel } from './usage-summary';

export interface Amount {
  /** Null when nothing in the amount has a price. */
  usd: number | null;
  tokens: number;
  /** True when a part of the usage has no price or an incomplete one. */
  incomplete: boolean;
}
export interface PlacementRun {
  runId: string;
  startedAt: string;
  models: readonly PricedModel[];
}
/** The usage of one model row of a run on one phase and UTC day. */
export interface PlacedUsage<R> extends Amount {
  run: R;
  /** Null: not tied to a phase. */
  phaseId: string | null;
  day: string;
  /** Null when the provider named no model. */
  model: string | null;
  correction: boolean;
  /** True when the links and the settled time of the run name this phase and nothing else. */
  exact: boolean;
}
type Part = Pick<PlacedUsage<unknown>, 'phaseId' | 'day' | 'correction' | 'exact'> & { ms: number };

function runParts(
  { startedAt }: PlacementRun,
  link: RunLink | undefined,
  times: readonly RunTime[],
): Part[] {
  const linked = link?.phaseIds ?? [];
  if (!times.length) {
    const phaseId = linked.length === 1 ? linked[0] : null;
    return [
      {
        phaseId,
        day: startedAt.slice(0, 10),
        correction: phaseId !== null && link!.correctionPhaseIds.includes(phaseId),
        exact: phaseId !== null,
        ms: 1,
      },
    ];
  }
  const named = new Set([...linked, ...times.map((time) => time.phaseId)]);
  return times.map(({ phaseId, day, correction, ms }) => ({
    phaseId,
    day,
    correction: phaseId !== null && correction,
    exact: phaseId !== null && named.size === 1,
    ms,
  }));
}

const tokensOf = ({ input, output, cacheRead, cacheWrite }: PricedModel) =>
  (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);

/**
 * Places the usage of each run on phases and days. The parts of a run always add up to the run, so
 * pass every run of the project, and apply a period, a track or a filter only to the result.
 * The rules are in docs/project-analytics.md, "Spend".
 */
export function placeUsage<R extends PlacementRun>(
  runs: readonly R[],
  links: readonly RunLink[],
  times: readonly RunTime[],
): PlacedUsage<R>[] {
  const linkOf = new Map(links.map((link) => [link.runId, link]));
  const timesOf = new Map<string, RunTime[]>();
  for (const time of times) {
    const found = timesOf.get(time.runId);
    if (found) found.push(time);
    else timesOf.set(time.runId, [time]);
  }
  return runs.flatMap((run) => {
    const parts = runParts(run, linkOf.get(run.runId), timesOf.get(run.runId) ?? []);
    const totalMs = parts.reduce((total, part) => total + part.ms, 0);
    return run.models.flatMap((row) => {
      const tokens = tokensOf(row);
      const { usd } = row.estimate;
      let elapsed = 0;
      let placed = 0;
      return parts.map(({ ms, ...part }) => {
        elapsed += ms;
        // Rounding the running total keeps whole tokens that add up to the tokens of the row.
        const reached = Math.round(tokens * (elapsed / totalMs));
        const share = reached - placed;
        placed = reached;
        return {
          ...part,
          run,
          model: observedModel(row),
          usd: usd === null ? null : usd * (ms / totalMs),
          tokens: share,
          incomplete: !isFullyPriced(row),
        };
      });
    });
  });
}
