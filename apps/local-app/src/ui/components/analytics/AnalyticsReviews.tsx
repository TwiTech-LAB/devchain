import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronRight, MessagesSquare } from 'lucide-react';
import { EmptyState } from '@/ui/components/shared/EmptyState';
import { Button } from '@/ui/components/ui/button';
import { Skeleton } from '@/ui/components/ui/skeleton';
import type { AnalyticsGatesQuery } from '@/ui/hooks/useAnalyticsData';
import type { ProjectCheck } from '@/ui/hooks/useAnalyticsScope';
import {
  formatElapsed,
  formatUtcDate,
  shortEpicId,
  type AnalyticsGatesDto,
} from '@/ui/lib/analytics';
import {
  CORRECTION_PATH_LABELS,
  CORRECTION_PATHS,
  FINDING_ROWS,
  FINDING_TIER_LABELS,
  FINDING_TIERS,
  NOT_RECORDED,
  REVIEW_ROWS,
  REVIEW_TEXT,
  reviewsSummary,
} from '@/ui/lib/analytics-review-text';
import { cn } from '@/ui/lib/utils';
import { AnalyticsDrawer } from './AnalyticsDrawer';

const focusRing =
  'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

interface Count {
  count: number | null;
  phaseIds: string[];
}
interface Row {
  id: string;
  label: string;
  /** Null reads "Not recorded". */
  value: string | null;
  unit?: string;
  /** Width of the bar, 0 to 1. */
  share?: number;
  /** The phases behind the value. */
  phaseIds: string[];
  phaseNote?: (phaseId: string) => string | undefined;
}
interface Section {
  id: string;
  heading: string;
  rows: Row[];
}

const total = (id: string, label: string, { count, phaseIds }: Count): Row => ({
  id,
  label,
  value: count === null ? null : String(count),
  phaseIds,
});
const ratio = (id: string, label: string, part: Count, of: Count, unit: string): Row => ({
  id,
  label,
  value: part.count === null || of.count === null ? null : `${part.count} / ${of.count}`,
  unit,
  phaseIds: part.phaseIds,
});
/** States that need attention: a row only when there is one. */
const exceptions = (
  rows: [id: string, label: string, count: Count][],
  of: Count,
  unit = 'requests',
) =>
  rows
    .filter(([, , count]) => count.count)
    .map(([id, label, count]) => ratio(id, label, count, of, unit));

function findingRows({ findings }: AnalyticsGatesDto): Row[] {
  const { recorded, coverage } = findings;
  const share = (id: string, label: string, part: Count) =>
    ratio(`findings-${id}`, label, part, recorded, 'findings');
  return [
    total('findings-recorded', FINDING_ROWS.recorded, recorded),
    ...(recorded.count
      ? [
          ...FINDING_TIERS.map((tier) =>
            share(tier, FINDING_TIER_LABELS[tier], findings.byTier[tier]),
          ),
          share('fixed', FINDING_ROWS.fixed, findings.fixed),
          share('open', FINDING_ROWS.open, findings.open),
          ...exceptions(
            [['findings-not-fixed', FINDING_ROWS.notFixed, findings.stillOpenAfterReReview]],
            recorded,
            'findings',
          ),
        ]
      : []),
    ...(coverage.of === null
      ? []
      : [
          {
            id: 'findings-coverage',
            label: FINDING_ROWS.coverage,
            value: `${coverage.withFindings} / ${coverage.of}`,
            unit: 'decisions',
            phaseIds: coverage.phaseIds,
          },
        ]),
  ];
}

function buildSections(gates: AnalyticsGatesDto): Section[] {
  const { finalReview: final, corrections } = gates;
  const { firstPass } = final;
  const approvedFirst = new Set(firstPass.approvedPhaseIds);
  const elapsed = new Map(corrections.elapsed.map((row) => [row.phaseId, row.elapsedMs]));
  const approvedLater = corrections.elapsed.filter((row) => row.elapsedMs !== null);
  return [
    {
      id: 'final',
      heading: REVIEW_TEXT.finalHeading,
      rows: [
        total('final-requests', REVIEW_ROWS.requests, final.requests),
        ratio(
          'final-decisions',
          REVIEW_ROWS.decisions,
          final.decisions,
          final.requests,
          'requests',
        ),
        {
          id: 'final-first-pass',
          label: REVIEW_ROWS.firstPass,
          value:
            firstPass.of === null || firstPass.approved === null
              ? null
              : `${firstPass.approved} / ${firstPass.of}`,
          unit: 'phases',
          phaseIds: firstPass.phaseIds,
          phaseNote: (id) =>
            approvedFirst.has(id) ? REVIEW_TEXT.firstApproved : REVIEW_TEXT.firstReturned,
        },
        ratio('final-again', REVIEW_ROWS.reReviews, final.reReviews, final.requests, 'requests'),
        ...exceptions(
          [
            ['final-open', REVIEW_ROWS.open, final.open],
            ['final-undelivered', REVIEW_ROWS.undelivered, final.undelivered],
            ['final-unconfirmed', REVIEW_ROWS.deliveryNotConfirmed, final.deliveryNotConfirmed],
          ],
          final.requests,
        ),
      ],
    },
    { id: 'findings', heading: REVIEW_TEXT.findingsHeading, rows: findingRows(gates) },
    {
      id: 'corrections',
      heading: REVIEW_TEXT.correctionsHeading,
      rows: [
        ratio(
          'corrections-count',
          REVIEW_ROWS.corrections,
          corrections,
          final.decisions,
          'decisions',
        ),
        ...(corrections.count
          ? CORRECTION_PATHS.map((path) => ({
              ...ratio(
                `corrections-${path}`,
                CORRECTION_PATH_LABELS[path],
                corrections.byPath[path],
                corrections,
                'decisions',
              ),
              share: (corrections.byPath[path].count ?? 0) / (corrections.count ?? 1),
            }))
          : []),
        ...(corrections.elapsed.length
          ? [
              {
                id: 'corrections-approved',
                label: REVIEW_ROWS.approvedAfterReturn,
                value: `${approvedLater.length} / ${corrections.elapsed.length}`,
                unit: 'phases',
                phaseIds: corrections.elapsed.map((row) => row.phaseId),
                phaseNote: (id: string) => {
                  const ms = elapsed.get(id) ?? null;
                  return ms === null
                    ? REVIEW_TEXT.approvalNotRecorded
                    : REVIEW_TEXT.returnToApproval(formatElapsed(ms));
                },
              },
            ]
          : []),
      ],
    },
  ];
}

const nothingRecorded = ({ finalReview }: AnalyticsGatesDto) =>
  finalReview.requests.count === null && finalReview.firstPass.of === null;

function ReadFailure({
  text,
  onRetry,
  className,
}: {
  text: string;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div role="alert" className={cn('flex items-center gap-3 text-sm', className)}>
      {text}
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** One line under the measures. It opens the Reviews drawer. */
export function AnalyticsReviewsLine({
  gates,
  open,
  onOpen,
  buttonRef,
}: {
  gates: AnalyticsGatesQuery;
  open: boolean;
  onOpen: () => void;
  buttonRef: RefObject<HTMLButtonElement>;
}) {
  const first = gates.data;
  if (gates.isPending)
    return <Skeleton className="h-5 w-80" aria-busy="true" aria-label={REVIEW_TEXT.loading} />;
  if (!first) return <ReadFailure text={REVIEW_TEXT.failed} onRetry={() => void gates.refetch()} />;
  const { decisions, firstPass } = first.finalReview;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onOpen}
        className={cn(
          'inline-flex items-center gap-1 text-left text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline',
          focusRing,
        )}
      >
        <span>
          <span className="font-medium text-foreground">{REVIEW_TEXT.heading}:</span>{' '}
          {reviewsSummary(decisions.count, firstPass.approved, firstPass.of)}
        </span>
        <ChevronRight aria-hidden className="h-4 w-4 shrink-0" />
      </button>
      {gates.isRefetchError && (
        <ReadFailure text={REVIEW_TEXT.stale} onRetry={() => void gates.refetch()} />
      )}
    </div>
  );
}

interface PhaseLinks {
  phaseTitles: ReadonlyMap<string, string | null>;
  /** The project is being checked again, so no phase can be opened. */
  blocked: boolean;
  onOpenPhase: (phaseId: string) => void;
}

function PhaseList({
  phaseIds,
  phaseNote,
  phaseTitles,
  blocked,
  onOpenPhase,
}: Pick<Row, 'phaseIds' | 'phaseNote'> & PhaseLinks) {
  return (
    <ul className="flex flex-col gap-1">
      {phaseIds.map((id) => {
        const title = phaseTitles.get(id);
        const name = title ?? shortEpicId(id);
        const note = phaseNote?.(id);
        return (
          <li key={id}>
            <button
              type="button"
              data-review-target={id}
              aria-label={REVIEW_TEXT.openPhase(name)}
              onClick={() => onOpenPhase(id)}
              disabled={blocked}
              className={cn(
                'text-left text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline',
                focusRing,
                !title && 'font-mono',
              )}
            >
              {name}
            </button>
            {note && <span className="text-muted-foreground"> · {note}</span>}
          </li>
        );
      })}
    </ul>
  );
}

function ReviewRow({
  row,
  open,
  onToggle,
  children,
}: {
  row: Row;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const expandable = row.value !== null && row.phaseIds.length > 0;
  const line = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-1">
        {row.label}
        {expandable && (
          <ChevronDown
            aria-hidden
            className={cn(
              'h-3 w-3 text-muted-foreground transition-transform',
              open && 'rotate-180',
            )}
          />
        )}
      </span>
      {row.share !== undefined && (
        <span aria-hidden className="h-2 w-24 overflow-hidden rounded-full bg-muted">
          <span
            className="block h-full rounded-full bg-primary"
            style={{ width: `${Math.round(row.share * 100)}%` }}
          />
        </span>
      )}{' '}
      {row.value === null ? (
        <span className="text-muted-foreground">{NOT_RECORDED}</span>
      ) : (
        <span className="tabular-nums">
          <span className="font-semibold">{row.value}</span>
          {row.unit && <span className="text-xs text-muted-foreground"> {row.unit}</span>}
        </span>
      )}
    </>
  );
  const layout = 'flex w-full items-center gap-3 py-2 text-left text-sm';
  if (!expandable)
    return (
      <li>
        <div className={layout}>{line}</div>
      </li>
    );
  const contentId = `review-row-${row.id}`;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={onToggle}
        className={cn(layout, 'hover:bg-accent', focusRing)}
      >
        {line}
      </button>
      {open && (
        <div id={contentId} className="mb-2 rounded-md bg-muted p-3 text-sm">
          {children}
        </div>
      )}
    </li>
  );
}

function ReviewSections({
  gates,
  openRow,
  onToggleRow,
  returnTo,
  ...links
}: {
  gates: AnalyticsGatesDto;
  openRow: string | null;
  onToggleRow: (id: string) => void;
  /** The phase that was opened last. Its button gets the focus back. */
  returnTo: { current: string | null };
} & PhaseLinks) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = returnTo.current;
    returnTo.current = null;
    if (!id) return;
    const buttons = container.current?.querySelectorAll<HTMLElement>('[data-review-target]') ?? [];
    Array.from(buttons)
      .find((button) => button.dataset.reviewTarget === id)
      ?.focus();
  }, [returnTo]);
  return (
    <div ref={container} className="flex flex-col gap-5">
      <p className="text-xs text-muted-foreground">
        {REVIEW_TEXT.basis(formatUtcDate(gates.collectedSince))}
      </p>
      {buildSections(gates).map((section) => {
        const headingId = `reviews-${section.id}`;
        const recorded = section.rows.some((row) => row.value !== null);
        return (
          <section key={section.id} aria-labelledby={headingId}>
            <h3 id={headingId} className="mb-1 text-sm font-semibold">
              {section.heading}
            </h3>
            {recorded ? (
              <ul className="divide-y">
                {section.rows.map((row) => (
                  <ReviewRow
                    key={row.id}
                    row={row}
                    open={openRow === row.id}
                    onToggle={() => onToggleRow(row.id)}
                  >
                    <PhaseList phaseIds={row.phaseIds} phaseNote={row.phaseNote} {...links} />
                  </ReviewRow>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">{NOT_RECORDED}</p>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function AnalyticsReviewsPanel({
  gates,
  open,
  suspended,
  phaseTitles,
  onOpenPhase,
  onClose,
  onReturnFocus,
  projectCheck,
}: {
  gates: AnalyticsGatesQuery;
  open: boolean;
  /** A phase is open in its own panel. The drawer hides and comes back in the same state. */
  suspended: boolean;
  phaseTitles: ReadonlyMap<string, string | null>;
  onOpenPhase: (phaseId: string) => void;
  onClose: () => void;
  onReturnFocus: () => void;
  /** Set while the selected project is checked again. */
  projectCheck?: ProjectCheck;
}) {
  const [openRow, setOpenRow] = useState<string | null>(null);
  const returnTo = useRef<string | null>(null);
  const isSuspended = useRef(suspended);
  isSuspended.current = suspended;
  const first = gates.data;

  const close = () => {
    setOpenRow(null);
    returnTo.current = null;
    onClose();
  };
  return (
    <AnalyticsDrawer
      open={open && !suspended}
      title={REVIEW_TEXT.heading}
      description={REVIEW_TEXT.drawerDescription}
      onClose={close}
      projectCheck={projectCheck}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (!isSuspended.current) onReturnFocus();
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        {first && gates.isRefetchError && (
          <ReadFailure
            text={REVIEW_TEXT.stale}
            onRetry={() => void gates.refetch()}
            className="mb-4"
          />
        )}
        {!first ? (
          gates.isPending ? (
            <div className="flex flex-col gap-3" aria-busy="true" aria-label={REVIEW_TEXT.loading}>
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-40" />
            </div>
          ) : (
            <ReadFailure text={REVIEW_TEXT.failed} onRetry={() => void gates.refetch()} />
          )
        ) : nothingRecorded(first) ? (
          <EmptyState
            icon={MessagesSquare}
            title={first.firstRecordedAt ? REVIEW_TEXT.emptyPeriodTitle : REVIEW_TEXT.emptyTitle}
            description={
              first.firstRecordedAt
                ? REVIEW_TEXT.emptyPeriodDescription
                : REVIEW_TEXT.emptyDescription
            }
          />
        ) : (
          <ReviewSections
            gates={first}
            openRow={openRow}
            onToggleRow={(id) => setOpenRow((current) => (current === id ? null : id))}
            returnTo={returnTo}
            phaseTitles={phaseTitles}
            blocked={!!projectCheck}
            onOpenPhase={(id) => {
              returnTo.current = id;
              onOpenPhase(id);
            }}
          />
        )}
      </div>
    </AnalyticsDrawer>
  );
}
