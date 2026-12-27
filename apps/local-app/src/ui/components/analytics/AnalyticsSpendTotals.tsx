import { Button } from '@/ui/components/ui/button';
import { Card } from '@/ui/components/ui/card';
import { providerDisplayName } from '@/ui/components/project/wizard/providerDisplay';
import type { AnalyticsSpendEpicDto } from '@/ui/lib/analytics';
import {
  formatSpend,
  isEmptyAmount,
  measured,
  modelLabel,
  share,
  wholeOf,
  type SpendAmount,
  type SpendMeasure,
  type SpendRole,
} from '@/ui/lib/analytics-quick';
import { barWidth, formatAmount, isIncomplete, spendTotals } from '@/ui/lib/analytics-spend-list';
import { USAGE_TEXT } from '@/ui/lib/analytics-usage-text';
import { cn } from '@/ui/lib/utils';
import { AmountText } from './AnalyticsSpendList';

function Value({ amount, measure }: { amount: SpendAmount; measure: SpendMeasure }) {
  return (
    <span className="text-right tabular-nums">
      <AmountText amount={amount} measure={measure} />
    </span>
  );
}

export interface AnalyticsSpendTotalsProps {
  title: string;
  subtitle: string;
  /** The ticked epics, or the whole filtered list when nothing is ticked. */
  epics: readonly AnalyticsSpendEpicDto[];
  measure: SpendMeasure;
  role: SpendRole | null;
  onRole: (role: SpendRole | null) => void;
  /** Absent when nothing is ticked. */
  onClear?: () => void;
}

export function AnalyticsSpendTotals(props: AnalyticsSpendTotalsProps) {
  const { epics, measure, role } = props;
  const totals = spendTotals(epics, measure, role);
  const corrections = measured(totals.corrections, measure);
  const workWhole = wholeOf([totals.original, totals.corrections], measure);
  const providersWhole = wholeOf(totals.providers, measure);
  const roleMax = Math.max(0, ...totals.roles.map((r) => measured(r.amount, measure) ?? 0));
  const modelMax = Math.max(
    0,
    ...totals.providers.flatMap((p) => p.models.map((m) => measured(m, measure) ?? 0)),
  );
  const selected = totals.roles.find((entry) => entry.key === role);
  const exact = measured(totals.exact, measure);
  const exactWhole = wholeOf([totals.exact, totals.estimated], measure);
  return (
    <Card role="complementary" aria-label="Totals" className="flex flex-col gap-5 p-5">
      <div>
        <div className="flex items-start justify-between gap-3">
          <h3 className="min-w-0 break-words text-base font-semibold">{props.title}</h3>
          {props.onClear && (
            <Button variant="outline" size="sm" onClick={props.onClear}>
              Clear
            </Button>
          )}
        </div>
        <p className="break-words text-sm text-muted-foreground">{props.subtitle}</p>
        <p data-testid="spend-total" className="mt-2 text-3xl font-semibold tabular-nums">
          {formatAmount(totals.total, measure)}
          {measure === 'tokens' && !isEmptyAmount(totals.total) && ' tokens'}
        </p>
        {isIncomplete(totals.total, measure) && (
          <p className="text-sm font-medium">{USAGE_TEXT.incompleteAmount}</p>
        )}
        <p className="text-sm">
          {totals.average !== null &&
            `${formatSpend(totals.average, measure)} per epic on average. `}
          {isEmptyAmount(totals.corrections)
            ? 'No usage on corrections.'
            : corrections === null
              ? 'Corrections are not priced.'
              : `${formatSpend(corrections, measure)}${
                  workWhole ? `, ${share(corrections, workWhole)},` : ''
                } went on corrections.`}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <h4 className="text-sm font-semibold">By role</h4>
        <p className="mb-1 text-sm text-muted-foreground">Click a role to see only its models.</p>
        {totals.roles.map((entry) => (
          <Button
            key={entry.key}
            variant={role === entry.key ? 'selected' : 'ghost'}
            aria-pressed={role === entry.key}
            onClick={() => props.onRole(role === entry.key ? null : entry.key)}
            className="grid h-auto min-h-9 w-full grid-cols-[6rem_minmax(0,1fr)_auto] gap-2 px-2 py-1 font-normal"
          >
            <span className="text-left">{entry.label}</span>
            <span aria-hidden className="block">
              <span
                className={cn(
                  'block h-2.5 rounded-r',
                  role && role !== entry.key ? 'bg-muted-foreground' : entry.fill,
                )}
                style={{ width: barWidth(measured(entry.amount, measure), roleMax) }}
              />
            </span>
            <Value amount={entry.amount} measure={measure} />
          </Button>
        ))}
      </div>
      <div className="flex flex-col gap-3">
        <div className="flex min-h-9 items-center justify-between gap-3">
          <h4 className="text-sm font-semibold">
            {selected
              ? `Models used for ${selected.label.toLowerCase()}`
              : 'Models used, by provider'}
          </h4>
          {role && (
            <Button variant="outline" size="sm" onClick={() => props.onRole(null)}>
              All roles
            </Button>
          )}
        </div>
        {totals.providers.map((provider) => {
          const value = measured(provider, measure);
          const name = provider.provider
            ? providerDisplayName(provider.provider)
            : 'Unknown provider';
          return (
            <div key={provider.provider ?? ''} className="flex flex-col gap-1.5 border-t pt-2.5">
              <div className="flex justify-between gap-3 text-sm font-semibold">
                <span>
                  {name}{' '}
                  {value !== null && !!providersWhole && (
                    <span className="font-normal text-muted-foreground">
                      {share(value, providersWhole)}
                    </span>
                  )}
                </span>
                <Value amount={provider} measure={measure} />
              </div>
              <ul aria-label={`Models of ${name}`} className="flex flex-col gap-1.5 pl-5 text-sm">
                {provider.models.map((model) => (
                  <li
                    key={model.model ?? ''}
                    className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_auto] items-center gap-2"
                  >
                    <span className="break-words">{modelLabel(model.model)}</span>
                    <span aria-hidden className="block">
                      <span
                        className={cn(
                          'block h-2 rounded-r',
                          selected?.fill ?? 'bg-muted-foreground',
                        )}
                        style={{ width: barWidth(measured(model, measure), modelMax) }}
                      />
                    </span>
                    <Value amount={model} measure={measure} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
        {!totals.providers.length && (
          <p className="text-sm text-muted-foreground">
            {role ? 'This role did no work here.' : 'No usage is recorded here.'}
          </p>
        )}
      </div>
      {exact !== null && !!exactWhole && (
        <p className="border-t pt-3 text-sm text-muted-foreground">
          {share(exact, exactWhole)} of this total is exact. The rest is an estimate: a share of
          sessions that also worked on other epics, split by agent time.
        </p>
      )}
    </Card>
  );
}
