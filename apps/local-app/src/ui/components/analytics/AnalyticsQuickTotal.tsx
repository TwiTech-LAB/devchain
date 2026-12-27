import { useState, type KeyboardEvent } from 'react';
import { formatUtcDay, plural, type AnalyticsSpendDto } from '@/ui/lib/analytics';
import {
  MEASURE_LABELS,
  SPEND_ROLES,
  averageEpic,
  finishedEpics,
  formatSpend,
  measured,
  modelAmounts,
  share,
  spendColumns,
  sumAmounts,
  wholeOf,
  withUnit,
  type SpendColumn,
  type SpendFilter,
  type SpendMeasure,
  type SpendRole,
} from '@/ui/lib/analytics-quick';
import { cn } from '@/ui/lib/utils';
import { BoxRow, BoxTitle, HoverBox, Swatch, TabHeading, modelName } from './AnalyticsQuickParts';
import { useLabelStep } from './useLabelStep';

const COST_HEIGHT_PX = 128;
const EPICS_HEIGHT_PX = 56;

const longDayFormat = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

function roleValues(column: SpendColumn, measure: SpendMeasure) {
  return SPEND_ROLES.map((role) => {
    const cells = column.cells.filter((cell) => cell.role === role.key);
    const amount = sumAmounts(cells);
    return { ...role, cells, amount, value: measured(amount, measure) };
  });
}

function ColumnBox({
  column,
  unit,
  title,
  measure,
  highlighted,
}: {
  column: SpendColumn;
  unit: 'day' | 'week';
  title: string;
  measure: SpendMeasure;
  highlighted: SpendRole | null;
}) {
  const corrections = measured(column.corrections, measure);
  const workWhole = wholeOf([column.original, column.corrections], measure);
  const roles = roleValues(column, measure).filter(
    (role) => role.key !== 'other' || role.cells.length,
  );
  const rolesWhole = wholeOf(
    roles.map((role) => role.amount),
    measure,
  );
  const active = roles.find((role) => role.key === highlighted);
  return (
    <>
      <BoxTitle name={title} value={withUnit(measured(column.total, measure), measure)} />
      {[...roles].reverse().map((role) => (
        <BoxRow
          key={role.key}
          fill={role.fill}
          name={role.label}
          value={role.value}
          whole={rolesWhole}
          measure={measure}
          highlighted={role.key === highlighted}
        />
      ))}
      {active && active.cells.length > 0 && (
        <div className="space-y-0.5 border-t border-border pt-2">
          <div className="text-muted-foreground">Models used for {active.label.toLowerCase()}</div>
          {modelAmounts(active.cells, measure).map((row) => (
            <div key={row.key} className="flex justify-between gap-3 tabular-nums">
              <span>{modelName(row.provider, row.model)}</span>
              <span>{formatSpend(row.value, measure)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="text-muted-foreground">
        {corrections === null
          ? 'The part on corrections is not priced.'
          : `${formatSpend(corrections, measure)} of the ${unit}${
              workWhole ? `, ${share(corrections, workWhole)},` : ''
            } went on corrections.`}
      </div>
    </>
  );
}

function Column({
  column,
  unit,
  measure,
  max,
  maxFinished,
  labelled,
  pressed,
  onPick,
}: {
  column: SpendColumn;
  unit: 'day' | 'week';
  measure: SpendMeasure;
  max: number;
  maxFinished: number;
  labelled: boolean;
  pressed: boolean;
  onPick: () => void;
}) {
  const [highlighted, setHighlighted] = useState<SpendRole | null>(null);
  const start = new Date(column.start);
  const title = `${unit === 'week' ? 'Week of ' : ''}${longDayFormat.format(start)}`;
  const total = measured(column.total, measure);
  const roles = roleValues(column, measure).filter((role) => role.value);
  const { none, needed } = column.finished;
  const label = [
    `${title}: ${withUnit(total, measure)}`,
    ...roles.map((role) => `${role.label} ${formatSpend(role.value, measure)}`),
    `${plural(none + needed, 'epic', 'epics')} finished, ${needed} with remediation`,
  ].join(', ');

  // The arrow keys give the keyboard the role that the pointer selects by position.
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
    if (!step || !roles.length) return;
    event.preventDefault();
    const at = roles.findIndex((role) => role.key === highlighted);
    const next = at < 0 ? (step > 0 ? 0 : roles.length - 1) : at + step;
    setHighlighted(roles[(next + roles.length) % roles.length].key);
  };

  return (
    <HoverBox
      box={
        <ColumnBox
          column={column}
          unit={unit}
          title={title}
          measure={measure}
          highlighted={highlighted}
        />
      }
    >
      <button
        type="button"
        aria-pressed={pressed}
        aria-label={label}
        onClick={onPick}
        onKeyDown={onKeyDown}
        onBlur={() => setHighlighted(null)}
        onPointerLeave={() => setHighlighted(null)}
        className={cn(
          'flex min-w-0 flex-1 flex-col gap-2.5 rounded-lg border border-transparent pb-2 pt-1.5',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          pressed && 'border-primary bg-selected',
        )}
      >
        <span className="flex h-40 w-full flex-col items-center justify-end border-b border-border">
          <span className="h-5 whitespace-nowrap text-[13px] font-semibold">
            {labelled && total !== 0 ? formatSpend(total, measure) : ''}
          </span>
          <span className="flex w-full flex-col-reverse items-center gap-0.5">
            {roles.map((role) => (
              <span
                key={role.key}
                data-role={role.key}
                onPointerEnter={() => setHighlighted(role.key)}
                className={cn(
                  'w-3/5 max-w-6 last:rounded-t-sm',
                  role.fill,
                  highlighted && highlighted !== role.key && 'opacity-35',
                )}
                style={{ height: `${((role.value ?? 0) / max) * COST_HEIGHT_PX}px` }}
              />
            ))}
          </span>
        </span>
        <span className="flex h-[84px] w-full flex-col items-center justify-end gap-0.5 border-b border-border">
          <span className="h-5 text-[13px] font-semibold">
            {labelled && none + needed ? none + needed : ''}
          </span>
          {needed > 0 && (
            <span
              data-finished="needed"
              className="w-3/5 max-w-6 rounded-t-sm bg-status-warn"
              style={{ height: `${(needed / maxFinished) * EPICS_HEIGHT_PX}px` }}
            />
          )}
          {none > 0 && (
            <span
              data-finished="none"
              className={cn('w-3/5 max-w-6 bg-muted-foreground', !needed && 'rounded-t-sm')}
              style={{ height: `${(none / maxFinished) * EPICS_HEIGHT_PX}px` }}
            />
          )}
        </span>
        <span aria-hidden className="h-4 w-full whitespace-nowrap text-center text-[13px]">
          {labelled ? formatUtcDay(column.start) : ''}
        </span>
      </button>
    </HoverBox>
  );
}

export function AnalyticsQuickTotal({
  data,
  measure,
  filter,
  onFilter,
}: {
  data: AnalyticsSpendDto;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
}) {
  const unit = data.days.unit;
  const columns = spendColumns(data);
  const finished = finishedEpics(data.epics);
  const average = averageEpic(finished, measure);
  const corrections = measured(data.corrections, measure);
  const workWhole = wholeOf([data.original, data.corrections], measure);
  const max = Math.max(1e-9, ...columns.map((column) => measured(column.total, measure) ?? 0));
  const maxFinished = Math.max(
    1,
    ...columns.map((column) => column.finished.none + column.finished.needed),
  );
  const used = new Set(columns.flatMap((column) => column.cells.map((cell) => cell.role)));
  // The wider of the two labels of each column decides how many columns get one.
  const labels = columns.map((column) => {
    const day = formatUtcDay(column.start);
    const value = formatSpend(measured(column.total, measure), measure);
    return day.length > value.length ? day : value;
  });
  const { axis, probes, step } = useLabelStep(labels);

  return (
    <>
      <TabHeading
        title={`${plural(finished.length, 'epic', 'epics')} finished for ${formatSpend(
          measured(data.total, 'cost'),
          'cost',
        )} and ${withUnit(data.total.tokens, 'tokens')}`}
      >
        {average?.total != null &&
          `On average ${withUnit(average.total, measure)} per finished epic. `}
        {corrections !== null && workWhole
          ? `${share(corrections, workWhole)} went on corrections. `
          : ''}
        Hover over a color for details. Click a {unit} to list the epics finished that {unit}.
      </TabHeading>
      {columns.length === 0 ? (
        <p className="text-sm text-muted-foreground">No usage in this period.</p>
      ) : (
        <div className="overflow-x-auto">
          <div className="flex min-w-[660px] gap-2">
            <div
              aria-hidden
              className="flex w-40 shrink-0 flex-col gap-2.5 pt-1.5 text-xs text-muted-foreground"
            >
              <div className="flex h-40 flex-col justify-end gap-0.5">
                <span className="text-sm font-semibold text-foreground">
                  {MEASURE_LABELS[measure]}
                </span>
                {[...SPEND_ROLES]
                  .reverse()
                  .filter((role) => used.has(role.key))
                  .map((role) => (
                    <Swatch key={role.key} fill={role.fill}>
                      {role.label}
                    </Swatch>
                  ))}
              </div>
              <div className="flex h-[84px] flex-col justify-end gap-0.5">
                <span className="text-sm font-semibold text-foreground">Epics finished</span>
                <Swatch fill="bg-status-warn">Needed remediation</Swatch>
                <Swatch fill="bg-muted-foreground">No remediation</Swatch>
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <div ref={axis} className="flex gap-1">
                {columns.map((column, index) => {
                  const pressed = filter?.kind === 'finished' && filter.start === column.start;
                  return (
                    <Column
                      key={column.start}
                      column={column}
                      unit={unit}
                      measure={measure}
                      max={max}
                      maxFinished={maxFinished}
                      // A label near the end would be clipped, so it stays out.
                      labelled={index % step === 0 && index + step <= columns.length}
                      pressed={pressed}
                      onPick={() =>
                        onFilter(pressed ? null : { kind: 'finished', start: column.start, unit })
                      }
                    />
                  );
                })}
              </div>
              <div
                ref={probes}
                aria-hidden
                className="invisible relative h-0 overflow-hidden text-[13px] font-semibold"
              >
                {labels.map((label, index) => (
                  <span key={index} className="absolute whitespace-nowrap">
                    {label}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
