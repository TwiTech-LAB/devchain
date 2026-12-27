import {
  formatSpend,
  share,
  withUnit,
  type EpicAverage,
  type SpendFilter,
  type SpendMeasure,
} from '@/ui/lib/analytics-quick';
import { barWidth } from '@/ui/lib/analytics-spend-list';
import { plural } from '@/ui/lib/analytics';
import { cn } from '@/ui/lib/utils';
import { BoxRow, BoxTitle, HoverBox, Swatch, TabHeading } from './AnalyticsQuickParts';

export interface RemediationGroups {
  none: EpicAverage | null;
  needed: EpicAverage | null;
}

/** How many times the average epic with remediation is the one without. Null without a price. */
export function remediationRatio({ none, needed }: RemediationGroups): string | null {
  if (!none?.whole || needed?.whole == null) return null;
  return (needed.whole / none.whole).toFixed(1);
}

const GROUPS = [
  { key: 'none', label: 'No remediation' },
  { key: 'needed', label: 'Needed remediation' },
] as const;

/** The outer width is the amount. The parts divide it by their shares. */
function GroupBar({ average, max }: { average: EpicAverage; max: number }) {
  const { total, original, corrections, whole } = average;
  return (
    <span className="flex h-[22px] gap-0.5" style={{ width: `${((total ?? 0) / max) * 85}%` }}>
      {whole !== null ? (
        <>
          <span
            data-part="first"
            className={cn('rounded-l-sm bg-muted-foreground', !corrections && 'rounded-r-sm')}
            style={{ width: barWidth(original, whole) }}
          />
          {!!corrections && (
            <span
              data-part="corrections"
              className="rounded-r-sm bg-status-warn"
              style={{ width: barWidth(corrections, whole) }}
            />
          )}
        </>
      ) : (
        <span data-part="unsplit" className="grow rounded-sm border border-muted-foreground" />
      )}
    </span>
  );
}

export function AnalyticsQuickRemediation({
  groups,
  measure,
  filter,
  onFilter,
}: {
  groups: RemediationGroups;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
}) {
  const { none, needed } = groups;
  const ratio = remediationRatio(groups);
  const max = Math.max(1e-9, none?.total ?? 0, needed?.total ?? 0);
  const title = ratio
    ? `Epics that needed remediation ${
        measure === 'cost' ? `cost ${ratio} times as much` : `used ${ratio} times as many tokens`
      }`
    : 'Epics with and without remediation';
  return (
    <>
      <TabHeading title={title}>
        {none && needed
          ? `Tasks on average: ${needed.tasks.toFixed(1)} with remediation, against ${none.tasks.toFixed(1)} without. `
          : ''}
        Click a group to list its epics.
      </TabHeading>
      <div className="flex flex-col gap-2">
        {GROUPS.map(({ key, label }) => {
          const average = groups[key];
          const pressed = filter?.kind === 'remediation' && filter.group === key;
          const button = (
            <button
              type="button"
              aria-pressed={pressed}
              disabled={!average}
              onClick={() => onFilter(pressed ? null : { kind: 'remediation', group: key })}
              className={cn(
                'flex w-full flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border bg-background p-3 text-left',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                pressed && 'border-primary bg-selected',
              )}
            >
              <span className="w-48 shrink-0">
                <span className="block font-semibold">{label}</span>
                <span className="block text-[13px] text-muted-foreground">
                  {average
                    ? `${plural(average.epics, 'epic', 'epics')}, average`
                    : 'no finished epic'}
                </span>
              </span>
              {average && (
                <span className="flex min-w-0 flex-[1_1_260px] items-center gap-2.5">
                  <GroupBar average={average} max={max} />
                  <span className="text-[17px] font-semibold">
                    {formatSpend(average.total, measure)}
                  </span>
                </span>
              )}
            </button>
          );
          if (!average) return <div key={key}>{button}</div>;
          const { total, corrections, whole } = average;
          return (
            <HoverBox
              key={key}
              side="bottom"
              box={
                <>
                  <BoxTitle name="Average epic" value={withUnit(total, measure)} />
                  <BoxRow
                    fill="bg-muted-foreground"
                    name="First delivery"
                    value={average.original}
                    whole={whole}
                    measure={measure}
                  />
                  <BoxRow
                    fill="bg-status-warn"
                    name="Corrections"
                    value={corrections}
                    whole={whole}
                    measure={measure}
                  />
                  <div className="text-muted-foreground">
                    {plural(average.epics, 'finished epic', 'finished epics')},{' '}
                    {withUnit(average.sum, measure)} together.
                    {corrections !== null && whole
                      ? ` ${share(corrections, whole)} of the average went on corrections.`
                      : ''}
                  </div>
                </>
              }
            >
              {button}
            </HoverBox>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-[13px] text-muted-foreground">
        <Swatch fill="bg-muted-foreground">First delivery</Swatch>
        <Swatch fill="bg-status-warn">Corrections, done in remediation epics</Swatch>
      </div>
    </>
  );
}
