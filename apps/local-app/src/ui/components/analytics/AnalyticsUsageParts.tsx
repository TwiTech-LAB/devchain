import { Bot } from 'lucide-react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ui/components/ui/table';
import {
  formatElapsed,
  formatUtcDate,
  formatUtcTime,
  type AnalyticsAgentTimeDto,
  type AnalyticsUsageDto,
} from '@/ui/lib/analytics';
import {
  CAPTURE_STATE_LABELS,
  ESTIMATE_NOTE_SENTENCES,
  EVIDENCE_LABELS,
  NOT_REPORTED,
  USAGE_TEXT,
  limitationSentence,
  nativeUnitLabel,
} from '@/ui/lib/analytics-usage-text';

export type UsageModelTotal = AnalyticsUsageDto['models'][number];
export type UsageRun = AnalyticsUsageDto['items'][number];

const numberFormat = new Intl.NumberFormat();
const costFormat = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

const usdFormat = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'narrowSymbol',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** A small amount never reads as zero. */
function formatAmount(amount: number, format: Intl.NumberFormat) {
  return amount > 0 && amount < 0.0001
    ? USAGE_TEXT.underAmount(format.format(0.0001))
    : format.format(amount);
}

/** The estimate of one row or session. `notes` are codes of the estimate. */
export function EstimateValue({
  usd,
  incomplete,
  notes = [],
}: {
  usd: number | null;
  incomplete: boolean;
  notes?: readonly string[];
}) {
  if (usd === null) return <span className="text-muted-foreground">{USAGE_TEXT.notPriced}</span>;
  return (
    <>
      <span className="tabular-nums">{formatAmount(usd, usdFormat)}</span>
      {incomplete && (
        <span className="block text-xs text-muted-foreground">{USAGE_TEXT.incompleteEstimate}</span>
      )}
      {notes.map((note) => (
        <span key={note} className="block text-xs text-muted-foreground">
          {ESTIMATE_NOTE_SENTENCES[note] ?? note}
        </span>
      ))}
    </>
  );
}

export function PriceBasis({ snapshotDate }: { snapshotDate: string | null }) {
  return (
    <p className="text-xs text-muted-foreground">
      {USAGE_TEXT.priceBasis(snapshotDate && formatUtcDate(snapshotDate))}
    </p>
  );
}

export function AgentTimeSplit({ time }: { time: AnalyticsAgentTimeDto }) {
  const parts = [
    [USAGE_TEXT.originalTime, time.original],
    [USAGE_TEXT.correctionTime, time.correction],
  ] as const;
  return (
    <dl aria-label={USAGE_TEXT.agentTime} className="grid grid-cols-2 gap-3 rounded-lg border p-3">
      {parts.map(([label, part]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="text-sm font-semibold tabular-nums">
            {part.ms === null
              ? USAGE_TEXT.noTime
              : part.ms < 30_000
                ? USAGE_TEXT.underMinute
                : formatElapsed(part.ms)}
            {part.unknownEpicCount > 0 && (
              <span className="block text-xs font-normal text-muted-foreground">
                {USAGE_TEXT.unknownEpics(part.unknownEpicCount)}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A missing value reads "not reported", never 0. */
export function value(
  amount: number | null,
  format: (amount: number) => string = numberFormat.format,
) {
  return amount === null ? (
    <span className="text-muted-foreground">{NOT_REPORTED}</span>
  ) : (
    format(amount)
  );
}

/** The cost that the providers reported, and how many sessions of the row it leaves out. */
function RecordedCost({
  row,
}: {
  row: Pick<UsageModelTotal, 'recordedCostUsd' | 'runsWithoutRecordedCost'>;
}) {
  return (
    <>
      {value(row.recordedCostUsd, (amount) => formatAmount(amount, costFormat))}
      {row.runsWithoutRecordedCost > 0 && (
        <span className="block text-xs text-muted-foreground">
          {USAGE_TEXT.withoutRecordedCost(row.runsWithoutRecordedCost)}
        </span>
      )}
    </>
  );
}

/** The model rows of one run, in the shape of a total. */
export function runTotals(run: UsageRun): UsageModelTotal[] {
  return run.models.map(({ nativeAmount, nativeUnit, ...row }) => ({
    model: row.model,
    evidence: row.evidence,
    input: row.input,
    output: row.output,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    requestCount: row.requestCount,
    recordedCostUsd: row.recordedCostUsd,
    runsWithoutRecordedCost: 0,
    native: nativeUnit === null ? [] : [{ unit: nativeUnit, amount: nativeAmount }],
    runCount: 1,
    incomplete: false,
    rowsWithoutValue: 0,
    estimatedUsd: row.estimate.usd,
    runsNotFullyPriced: row.estimate.usd === null || row.estimate.incomplete ? 1 : 0,
    estimateNotes: row.estimate.notes,
  }));
}

export function UsageModelTable({
  rows,
  label,
}: {
  rows: readonly UsageModelTotal[];
  label: string;
}) {
  if (!rows.length)
    return <p className="text-sm text-muted-foreground">No model usage was recorded.</p>;
  const cost = rows.some((row) => row.recordedCostUsd !== null);
  // A unit gets a column only when some row reported an amount for it; 0 is a reported amount.
  const units = [
    ...new Set(
      rows.flatMap((row) => row.native.filter((n) => n.amount !== null).map((n) => n.unit)),
    ),
  ].sort();
  return (
    <Table aria-label={label} className="text-xs">
      <TableHeader>
        <TableRow className="bg-muted hover:bg-muted">
          <TableHead>Model</TableHead>
          <TableHead>Evidence</TableHead>
          <TableHead className="text-right">Input</TableHead>
          <TableHead className="text-right">Output</TableHead>
          <TableHead className="text-right">Cache read</TableHead>
          <TableHead className="text-right">Cache write</TableHead>
          <TableHead className="text-right">Requests</TableHead>
          <TableHead className="text-right">{USAGE_TEXT.estimatedCost}</TableHead>
          {cost && <TableHead className="text-right">{USAGE_TEXT.recordedCost}</TableHead>}
          {units.map((unit) => (
            <TableHead key={unit} className="text-right">
              {nativeUnitLabel(unit)}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={`${row.model}\u0000${row.evidence}`}>
            <TableCell>
              <span className="whitespace-nowrap font-medium">
                {row.evidence === 'none' ? EVIDENCE_LABELS.none : row.model}
              </span>
              {row.incomplete && (
                <span className="block text-xs text-muted-foreground">
                  {USAGE_TEXT.incomplete(row.rowsWithoutValue)}
                </span>
              )}
            </TableCell>
            <TableCell className="text-muted-foreground">
              {EVIDENCE_LABELS[row.evidence] ?? row.evidence}
            </TableCell>
            <TableCell className="text-right tabular-nums">{value(row.input)}</TableCell>
            <TableCell className="text-right tabular-nums">{value(row.output)}</TableCell>
            <TableCell className="text-right tabular-nums">{value(row.cacheRead)}</TableCell>
            <TableCell className="text-right tabular-nums">{value(row.cacheWrite)}</TableCell>
            <TableCell className="text-right tabular-nums">{value(row.requestCount)}</TableCell>
            <TableCell className="text-right">
              <EstimateValue
                usd={row.estimatedUsd}
                incomplete={row.runsNotFullyPriced > 0}
                notes={row.estimateNotes}
              />
            </TableCell>
            {cost && (
              <TableCell className="text-right tabular-nums">
                <RecordedCost row={row} />
              </TableCell>
            )}
            {units.map((unit) => {
              const native = row.native.find((n) => n.unit === unit);
              return (
                <TableCell key={unit} className="text-right tabular-nums">
                  {value(native?.amount ?? null)}
                </TableCell>
              );
            })}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function UsageRunSummary({ run }: { run: UsageRun }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 text-sm">
        <Bot aria-hidden className="h-4 w-4 text-muted-foreground" />
        <span className="font-medium">{run.agentName ?? 'Unknown agent'}</span>
        {run.agentRole && <span className="text-muted-foreground">{run.agentRole}</span>}
        {run.providerName && <span className="text-muted-foreground">· {run.providerName}</span>}
      </div>
      <div className="text-muted-foreground">
        {USAGE_TEXT.configured(run.configuredModel)}
        {run.configuredEffort && ` · effort ${run.configuredEffort}`}
      </div>
      <div className="text-muted-foreground">
        Started <time dateTime={run.startedAt}>{formatUtcTime(run.startedAt)}</time> ·{' '}
        {CAPTURE_STATE_LABELS[run.captureState] ?? run.captureState}
      </div>
      {run.limitations.length > 0 && (
        <ul className="text-muted-foreground" aria-label="Limits">
          {run.limitations.map((code) => (
            <li key={code}>{limitationSentence(code)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
