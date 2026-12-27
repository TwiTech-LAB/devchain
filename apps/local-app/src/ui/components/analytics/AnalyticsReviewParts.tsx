import { useState } from 'react';
import {
  ChevronDown,
  CircleCheck,
  Layers2,
  Send,
  SendHorizontal,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import { Badge } from '@/ui/components/ui/badge';
import {
  formatElapsed,
  type AnalyticsReviewRequestDto,
  type AnalyticsReviewRoundDto,
  type AnalyticsReviewTimelineItemDto,
  type AnalyticsWorkDetailDto,
} from '@/ui/lib/analytics';
import {
  DECISION_LABELS,
  DELIVERY_LABELS,
  FINDING_STATE_LABELS,
  FINDING_TIER_LABELS,
  RECIPIENT_STATE_LABELS,
  REVIEW_STATE_LABELS,
  REVIEW_TEXT,
} from '@/ui/lib/analytics-review-text';
import { cn } from '@/ui/lib/utils';
import { AnalyticsTimelineRow } from './AnalyticsTimelineRow';

type Request = AnalyticsReviewRequestDto;
type Round = AnalyticsReviewRoundDto;
type Item = AnalyticsReviewTimelineItemDto;

// A late delivery callback can be recorded after the reply. The request and its delivery come first.
const rank = (item: Item) =>
  item.type === 'review_requested' ? 0 : item.type === 'review_delivery' ? 1 : 2;

function recipientsText({ recipients }: Request) {
  if (!recipients.length) return REVIEW_TEXT.noRecipient;
  const names = recipients.map(
    ({ name, state }) =>
      (name ?? REVIEW_TEXT.unknownAgent) +
      (state === 'delivered' ? '' : ` (${RECIPIENT_STATE_LABELS[state]})`),
  );
  return REVIEW_TEXT.to(names);
}

function RoundFindings({ round }: { round: Round }) {
  const [open, setOpen] = useState(false);
  const { findings } = round;
  if (!findings)
    return <p className="mt-1 text-xs text-muted-foreground">{REVIEW_TEXT.findingsNotRecorded}</p>;
  if (!findings.length) return null;
  const listId = `analytics-findings-${round.id}`;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
        className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronDown
          aria-hidden
          className={cn('h-3 w-3 transition-transform', open && 'rotate-180')}
        />
        {REVIEW_TEXT.findings(findings.length)}
        <span className="sr-only">{REVIEW_TEXT.ofRound(round.number)}</span>
      </button>
      {open && (
        <ul id={listId} className="mt-2 flex flex-col gap-2 border-l-2 border-border pl-3">
          {findings.map(({ ref, tier, state, rounds }) => (
            <li key={ref} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium">{FINDING_TIER_LABELS[tier]}</span>
              <span className="select-all font-mono">{ref}</span>
              {rounds > 1 && (
                <span className="text-muted-foreground">{REVIEW_TEXT.listedIn(rounds)}</span>
              )}
              <Badge variant="outline" className="ml-auto font-normal">
                {FINDING_STATE_LABELS[state]}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ReviewItemRow({
  item,
  request,
  rounds,
}: {
  item: Item;
  request: Request;
  rounds: readonly Round[];
}) {
  switch (item.type) {
    case 'review_requested':
      return (
        <AnalyticsTimelineRow
          icon={Send}
          title={REVIEW_TEXT.requested}
          at={item.occurredAt}
          detail={REVIEW_TEXT.by(item.name)}
        />
      );
    case 'review_delivery': {
      const { delivery } = request;
      return (
        <AnalyticsTimelineRow
          icon={delivery === 'open' ? SendHorizontal : TriangleAlert}
          title={DELIVERY_LABELS[delivery]}
          at={delivery === 'delivery_not_confirmed' ? null : item.occurredAt}
          detail={recipientsText(request)}
        />
      );
    }
    case 'review_superseded':
      return (
        <AnalyticsTimelineRow
          icon={Layers2}
          title={REVIEW_TEXT.superseded}
          at={item.occurredAt}
          detail={REVIEW_TEXT.supersededDetail}
        />
      );
    case 'review_decided': {
      const round = rounds.find(({ id }) => item.rowIds.includes(id));
      if (!round) return null;
      const parts = [
        REVIEW_TEXT.by(item.name),
        REVIEW_TEXT.round(round.number),
        round.path && REVIEW_TEXT.correctedBy(round.path),
      ].filter(Boolean);
      return (
        <AnalyticsTimelineRow
          icon={round.decision === 'approved' ? CircleCheck : Undo2}
          title={DECISION_LABELS[round.decision]}
          at={item.occurredAt}
          detail={parts.join(' · ')}
        >
          <RoundFindings round={round} />
        </AnalyticsTimelineRow>
      );
    }
  }
}

/** One request with its delivery and its decision. */
function ReviewRequest({
  request,
  items,
  phaseId,
  rounds,
}: {
  request: Request;
  items: readonly Item[];
  phaseId: string;
  rounds: readonly Round[];
}) {
  const state =
    request.phases.find((phase) => phase.phaseId === phaseId)?.state ?? request.delivery;
  const name = [REVIEW_TEXT.finalHeading, request.ref].filter(Boolean).join(' ');
  return (
    <div role="group" aria-label={name} className="rounded-lg border p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{REVIEW_TEXT.finalHeading}</span>
        {request.ref && (
          <span className="select-all font-mono text-xs text-muted-foreground">{request.ref}</span>
        )}
        <Badge variant="outline" className="ml-auto font-normal">
          {REVIEW_STATE_LABELS[state]}
        </Badge>
      </div>
      <ol className="flex flex-col">
        {[...items]
          .sort((a, b) => rank(a) - rank(b))
          .map((item) => (
            <ReviewItemRow
              key={`${item.type}-${item.rowIds[0] ?? ''}`}
              item={item}
              request={request}
              rounds={rounds}
            />
          ))}
      </ol>
    </div>
  );
}

/** The Reviews part of a phase timeline: one block for each request, oldest first. */
export function AnalyticsPhaseReviews({ detail }: { detail: AnalyticsWorkDetailDto }) {
  const { label, requests, rounds, firstPass, elapsedMs } = detail.reviews;
  const facts = [
    rounds.length ? REVIEW_TEXT.rounds(rounds.length) : null,
    firstPass === null ? null : firstPass ? REVIEW_TEXT.firstApproved : REVIEW_TEXT.firstReturned,
    elapsedMs === null ? null : REVIEW_TEXT.returnToApproval(formatElapsed(elapsedMs)),
  ].filter(Boolean);
  return (
    <section aria-labelledby="analytics-phase-reviews" className="flex flex-col gap-3">
      <div>
        <h4 id="analytics-phase-reviews" className="text-sm font-semibold">
          {REVIEW_TEXT.heading}
        </h4>
        {label && <p className="text-sm">{label}</p>}
        {facts.length > 0 && <p className="text-xs text-muted-foreground">{facts.join(' · ')}</p>}
      </div>
      {requests.map((request) => (
        <ReviewRequest
          key={request.requestId}
          request={request}
          items={detail.timeline.filter(
            (item): item is AnalyticsReviewTimelineItemDto =>
              'requestId' in item && item.requestId === request.requestId,
          )}
          phaseId={detail.header.rootId}
          rounds={rounds}
        />
      ))}
    </section>
  );
}
