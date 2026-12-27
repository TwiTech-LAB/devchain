import { Card } from '@/ui/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/components/ui/tabs';
import { TooltipProvider } from '@/ui/components/ui/tooltip';
import { plural, type AnalyticsSpendDto } from '@/ui/lib/analytics';
import {
  averageEpic,
  codingModelRows,
  finishedEpics,
  formatSpend,
  measured,
  withUnit,
  type SpendFilter,
  type QuickTab,
  type SpendMeasure,
} from '@/ui/lib/analytics-quick';
import { AnalyticsQuickModels } from './AnalyticsQuickModels';
import {
  AnalyticsQuickRemediation,
  remediationRatio,
  type RemediationGroups,
} from './AnalyticsQuickRemediation';
import { AnalyticsQuickTotal } from './AnalyticsQuickTotal';

function perTaskRange(rows: ReturnType<typeof codingModelRows>, measure: SpendMeasure) {
  if (!rows.some((row) => row.tasks)) return 'No tasks';
  const values = rows.flatMap((row) => row.perTask ?? []);
  if (!values.length) return formatSpend(null, measure);
  const [low, high] = [Math.min(...values), Math.max(...values)].map((value) =>
    formatSpend(value, measure, true),
  );
  return low === high ? low : `${low} to ${high}`;
}

export interface AnalyticsQuickViewProps {
  data: AnalyticsSpendDto;
  measure: SpendMeasure;
  tab: QuickTab;
  onTabChange: (tab: QuickTab) => void;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
}

/** The top card of the Analytics page: three tabs, each with its key number. */
export function AnalyticsQuickView({
  data,
  measure,
  tab,
  onTabChange,
  filter,
  onFilter,
}: AnalyticsQuickViewProps) {
  const finished = finishedEpics(data.epics);
  const groups: RemediationGroups = {
    none: averageEpic(
      finished.filter((epic) => !epic.remediationCount),
      measure,
    ),
    needed: averageEpic(
      finished.filter((epic) => epic.remediationCount),
      measure,
    ),
  };
  const rows = codingModelRows(data, measure);
  const ratio = remediationRatio(groups);
  const unpriced = data.prices.runsWithUsage - data.prices.runsFullyPriced;
  const tabs: { key: QuickTab; name: string; value: string }[] = [
    {
      key: 'total',
      name: 'Total cost and tokens',
      value: `${formatSpend(measured(data.total, 'cost'), 'cost')} · ${withUnit(data.total.tokens, 'tokens')}`,
    },
    {
      key: 'remediation',
      name: 'Remediation',
      value: ratio ? `${ratio}× the ${measure === 'cost' ? 'cost' : 'tokens'}` : 'No comparison',
    },
    { key: 'models', name: 'Coding models, per task', value: perTaskRange(rows, measure) },
  ];
  const props = { measure, filter, onFilter };

  return (
    <TooltipProvider delayDuration={0}>
      <Card className="overflow-hidden">
        <Tabs value={tab} onValueChange={(value) => onTabChange(value as QuickTab)}>
          <TabsList
            aria-label="Quick view"
            className="flex h-auto w-full flex-wrap justify-start rounded-none border-b border-border bg-background p-0"
          >
            {tabs.map(({ key, name, value }) => (
              <TabsTrigger
                key={key}
                value={key}
                className="flex-[1_1_220px] flex-col items-start whitespace-normal rounded-none border-b-[3px] border-transparent px-6 pb-3 pt-3.5 text-left data-[state=active]:border-primary data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none"
              >
                <span className="text-[13px] font-normal text-muted-foreground">{name}</span>
                <span className="text-xl font-semibold leading-snug text-foreground">{value}</span>
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="total" className="mt-0 space-y-4 px-6 py-5">
            <AnalyticsQuickTotal data={data} {...props} />
          </TabsContent>
          <TabsContent value="remediation" className="mt-0 space-y-4 px-6 py-5">
            <AnalyticsQuickRemediation groups={groups} {...props} />
          </TabsContent>
          <TabsContent value="models" className="mt-0 space-y-4 px-6 py-5">
            <AnalyticsQuickModels
              rows={rows}
              taskMeasuresAvailable={data.taskMeasuresAvailable}
              {...props}
            />
          </TabsContent>
        </Tabs>
        {unpriced > 0 && (
          <p className="border-t border-border px-6 py-2.5 text-[13px] text-muted-foreground">
            {plural(unpriced, 'session has', 'sessions have')} no price or an incomplete one. Their
            tokens still count. Costs are estimates at list prices, not a bill.
          </p>
        )}
      </Card>
    </TooltipProvider>
  );
}
