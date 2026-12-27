import {
  decidingEpics,
  gateStates,
  isWaiting,
  type GateRequestState,
} from '../review-gates/gate-state';
import type { GateEvent } from '../storage/models/gate-event';
import { isInTrackScope, type TrackScope } from '../storage/models/track-scope';
import { pageRows } from './paging';

export const MAX_OPEN_REVIEW_ROWS = 15;
export const MAX_OPEN_REVIEW_BYTES = 6 * 1024;

export interface OpenReviewScope {
  scope: TrackScope;
  /** The current track of each live epic of the project. Null is Main. */
  epicTracks: ReadonlyMap<string, string | null>;
}

/** The epics that wait for the request, for each phase that a reader of the scope sees. */
function waitingEpics(
  { rows, phases }: GateRequestState,
  { scope, epicTracks }: OpenReviewScope,
): string[] {
  const deciding = decidingEpics(rows, (id) => epicTracks.has(id));
  return [...deciding].flatMap(([phaseId, epicIds]) =>
    isWaiting(phases.get(phaseId))
      ? epicIds.filter((id) => scope === 'all' || isInTrackScope(epicTracks.get(id)!, scope))
      : [],
  );
}

/** The review requests that still wait, newest first. */
export function openReviews(facts: readonly GateEvent[], reader: OpenReviewScope) {
  const open = gateStates(facts).flatMap((state) => {
    const { request, recipients, delivery } = state;
    const epicIds = waitingEpics(state, reader);
    if (!epicIds.length) return [];
    return [
      {
        requestId: request.id,
        ref: request.ref,
        state: delivery,
        recordedAt: request.recordedAt,
        senderAgentId: request.agentId,
        recipients: recipients.length,
        epicIds,
      },
    ];
  });
  // `gateStates` gives the oldest request first.
  return open.reverse();
}
type OpenReview = ReturnType<typeof openReviews>[number];

/** One page that stays inside the row limit and, as compact JSON, the byte limit. */
export function openReviewPage(
  rows: readonly OpenReview[],
  { limit = MAX_OPEN_REVIEW_ROWS, cursor }: { limit?: number; cursor?: string },
) {
  const cut = (size: number) => {
    const { items, nextCursor } = pageRows(rows, (row) => [row.recordedAt, row.requestId], {
      limit: size,
      cursor,
    });
    return { items, total: rows.length, nextCursor };
  };
  let size = Math.min(limit, MAX_OPEN_REVIEW_ROWS);
  let page = cut(size);
  // Each try is a complete cut, so `nextCursor` always names the last row that is returned.
  while (size > 1 && Buffer.byteLength(JSON.stringify(page)) > MAX_OPEN_REVIEW_BYTES)
    page = cut(--size);
  return page;
}
