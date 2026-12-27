import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ui/components/ui/table';
import {
  formatSpend,
  type SpendFilter,
  type SpendMeasure,
  type codingModelRows,
} from '@/ui/lib/analytics-quick';
import { shortModelName } from '@/ui/lib/model-utils';
import { cn } from '@/ui/lib/utils';
import { TabHeading, modelName } from './AnalyticsQuickParts';

export function AnalyticsQuickModels({
  rows,
  taskMeasuresAvailable,
  measure,
  filter,
  onFilter,
}: {
  rows: ReturnType<typeof codingModelRows>;
  taskMeasuresAvailable: boolean;
  measure: SpendMeasure;
  filter: SpendFilter | null;
  onFilter: (filter: SpendFilter | null) => void;
}) {
  const max = Math.max(1e-9, ...rows.map((row) => row.perTask ?? 0));
  // One model can come through two providers. The provider then tells the rows apart.
  const names = rows.map((row) => shortModelName(row.model));
  const sharedModel = new Set(rows.map((row) => row.model)).size < rows.length;
  return (
    <>
      <TabHeading title="How each coding model did">
        Task difficulty is not recorded, so compare with care. Click a model to list the epics it
        worked on{sharedModel ? ', through every provider' : ''}.
      </TabHeading>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No coding model is recorded in this period.</p>
      ) : (
        <Table className="min-w-[760px] tabular-nums">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[20%]">Coding model</TableHead>
              <TableHead className="w-[30%]">Accepted first time</TableHead>
              <TableHead className="w-[28%]">
                {measure === 'cost' ? 'Estimated cost per task' : 'Tokens per task'}
              </TableHead>
              <TableHead className="text-right">Tasks done</TableHead>
              <TableHead className="text-right">Reopened later</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, index) => {
              const name =
                row.provider && names.indexOf(names[index]) !== names.lastIndexOf(names[index])
                  ? modelName(row.provider, row.model)
                  : names[index];
              const pressed = filter?.kind === 'model' && filter.model === row.model;
              const accepted =
                row.acceptance === null ? null : `${Math.round(row.acceptance * 100)}%`;
              return (
                <TableRow
                  key={JSON.stringify([row.provider, row.model])}
                  data-state={pressed ? 'selected' : undefined}
                >
                  <th scope="row" className="p-1 text-left">
                    <button
                      type="button"
                      aria-pressed={pressed}
                      onClick={() => onFilter(pressed ? null : { kind: 'model', model: row.model })}
                      className={cn(
                        'min-h-10 w-full rounded-md px-3 text-left font-semibold',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      )}
                    >
                      {name}
                    </button>
                  </th>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <div aria-hidden className="h-3.5 flex-1 rounded bg-muted">
                        <div
                          className="h-3.5 rounded bg-muted-foreground"
                          style={{ width: `${(row.acceptance ?? 0) * 100}%` }}
                        />
                      </div>
                      <span className="w-11 font-semibold">{accepted ?? '—'}</span>
                    </div>
                    <span className="sr-only">
                      {row.acceptedFirst} of {row.decided} decided tasks
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <div
                        aria-hidden
                        className="h-3.5 rounded-r bg-role-building"
                        style={{ width: `${((row.perTask ?? 0) / max) * 70}%` }}
                      />
                      <span className="font-semibold">
                        {row.tasks ? formatSpend(row.perTask, measure, true) : '—'}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right">{row.tasks}</TableCell>
                  <TableCell className="text-right">
                    {taskMeasuresAvailable ? row.reopened : '—'}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </>
  );
}
