import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { matchQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, Plus } from 'lucide-react';
import { isRemediationSourceKind } from '@/modules/storage/models/domain.models';
import { BoardAccessContext } from '@/ui/components/board/BoardVerification';
import { RemediationEditor } from '@/ui/components/board/CreateRemediation';
import { Button } from '@/ui/components/ui/button';
import { Skeleton } from '@/ui/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/components/ui/tabs';
import type { ProjectCheck } from '@/ui/hooks/useAnalyticsScope';
import { epicQueries } from '@/ui/lib/epics';
import { useEpicTimeSummariesBatch } from '@/ui/hooks/useEpicTimeSummariesBatch';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  analyticsQueries,
  analyticsQueryKeys,
  formatElapsed,
  formatUtcDate,
  shortEpicId,
  type AnalyticsTrack,
  type AnalyticsWorkDetailDto,
} from '@/ui/lib/analytics';
import { NOT_RECORDED } from '@/ui/lib/analytics-review-text';
import { SessionApiError } from '@/ui/lib/http-json';
import { tracksQueryKeys } from '@/ui/lib/tracks';
import type { Epic } from '@/ui/types';
import { AnalyticsDrawer, projectCheckAccess } from './AnalyticsDrawer';
import { AnalyticsTaskHandoffs } from './AnalyticsTaskHandoffs';
import { AnalyticsWorkUsage } from './AnalyticsWorkUsage';
import { AnalyticsTimeline, settledTimeText } from './AnalyticsTimeline';
import { StatusChip } from './AnalyticsStatus';
import { saveError, useRemediationDraft, type RemediationDraft } from './RemediationDrafts';

type Header = AnalyticsWorkDetailDto['header'];

function Stat({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
      {note && <dd className="text-xs text-muted-foreground">{note}</dd>}
    </div>
  );
}

/** R10: the live total and the settled total are different numbers with their own labels. */
function AgentTime({ detail }: { detail: AnalyticsWorkDetailDto }) {
  const { header, summary } = detail;
  const live = !header.deleted;
  const { totals, query } = useEpicTimeSummariesBatch(live ? [header.rootId] : [], {
    enabled: live,
  });
  if (!live)
    return (
      <Stat
        label="Agent time (estimate) at removal"
        value={settledTimeText(summary.settledTimeMs)}
        note="This epic and its tasks only"
      />
    );
  const minutes = totals?.get(header.rootId);
  return (
    <Stat
      label="Agent time (estimate)"
      value={
        minutes !== undefined
          ? formatElapsed(minutes * 60_000)
          : query.isPending && !query.isError
            ? '…'
            : 'unknown'
      }
      note="Includes tasks and linked remediation on the Board"
    />
  );
}

const isSourceRoot = (header: Header) => !header.deleted && isRemediationSourceKind(header.kind);

/**
 * A fresh roster without the draft's destination moves the draft to the page's scope, which
 * then is Main or an active track. The text stays; the source must be chosen again.
 */
function withListedDestination(
  draft: RemediationDraft | null,
  activeTrackIds: readonly string[] | undefined,
  track: AnalyticsTrack,
): RemediationDraft | null {
  if (!draft?.trackId || !activeTrackIds || activeTrackIds.includes(draft.trackId)) return draft;
  return {
    ...draft,
    trackId: activeTrackIds.includes(track) ? track : null,
    moved: true,
    form: draft.form && { ...draft.form, sourceId: '' },
  };
}

function RemediationAction({
  header,
  pending,
  onOpen,
}: {
  header: Header;
  pending: boolean;
  onOpen: (epic: Epic) => void;
}) {
  const fetchFn = useFetchFactory();
  const eligible = isSourceRoot(header);
  const epic = useQuery({
    ...epicQueries.detail(fetchFn, header.rootId),
    enabled: eligible,
  });
  const source = epic.data;
  if (!eligible || !source || source.parentId || !isRemediationSourceKind(source.kind)) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      className="gap-1.5"
      onClick={() => onOpen(source)}
      disabled={pending}
    >
      <Plus className="h-4 w-4" aria-hidden="true" />
      Create remediation
    </Button>
  );
}

function PanelBody({
  detail,
  trackName,
  projectId,
  track,
  onOpenPhase,
  onCreateRemediation,
  creating,
}: {
  projectId: string;
  track: AnalyticsTrack;
  onOpenPhase: (rootId: string) => void;
  onCreateRemediation: (source: Epic) => void;
  creating: boolean;
  detail: AnalyticsWorkDetailDto;
  trackName: (header: Header) => string;
}) {
  const { header, summary } = detail;
  const name = header.title ?? shortEpicId(header.rootId);
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs text-muted-foreground">
              {shortEpicId(header.rootId)}
            </span>
            <StatusChip item={header} />
          </div>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <GitBranch aria-hidden className="h-3 w-3" />
            {trackName(header)}
          </span>
        </div>
        <h3 className="mt-2 text-xl font-semibold">
          {header.deleted ? (
            <>
              <span className="font-mono">{shortEpicId(header.rootId)}</span>
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                removed from Board
              </span>
            </>
          ) : (
            name
          )}
        </h3>
        <p className="text-xs text-muted-foreground">
          {header.createdAt ? formatUtcDate(header.createdAt) : NOT_RECORDED} · Times in UTC
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-4 rounded-lg border p-4 sm:grid-cols-4">
          <Stat label="Remediations" value={summary.remediations.length} />
          <Stat label="Follow-ups" value={summary.followUpCount} />
          <Stat
            label="Elapsed"
            value={summary.elapsedMs === null ? NOT_RECORDED : formatElapsed(summary.elapsedMs)}
          />
          <AgentTime detail={detail} />
        </dl>
        <Tabs defaultValue="timeline" className="mt-4">
          <TabsList>
            <TabsTrigger value="timeline">Timeline</TabsTrigger>
            <TabsTrigger value="handoffs">Task handoffs</TabsTrigger>
            <TabsTrigger value="usage">Usage</TabsTrigger>
          </TabsList>
          <TabsContent value="timeline" className="mt-4">
            <AnalyticsTimeline detail={detail} />
          </TabsContent>
          <TabsContent value="handoffs" className="mt-4">
            <AnalyticsTaskHandoffs detail={detail} />
          </TabsContent>
          <TabsContent value="usage" className="mt-4">
            <AnalyticsWorkUsage
              projectId={projectId}
              track={track}
              epicId={header.rootId}
              onOpenPhase={onOpenPhase}
            />
          </TabsContent>
        </Tabs>
      </div>
      <div className="flex items-center justify-end gap-2 border-t px-6 py-3">
        <RemediationAction header={header} pending={creating} onOpen={onCreateRemediation} />
      </div>
    </>
  );
}

export function AnalyticsPhasePanel({
  projectId,
  track,
  rootId,
  onClose,
  onReturnFocus,
  onOpenPhase,
  trackName,
  projectName,
  activeTrackIds,
  projectCheck,
}: {
  projectId: string;
  track: AnalyticsTrack;
  rootId: string | null;
  onClose: () => void;
  /** Receives the root of the closed panel, also when the URL opened it, to return focus to its row. */
  onReturnFocus: (rootId: string) => void;
  onOpenPhase: (rootId: string) => void;
  trackName: (header: Pick<Header, 'trackId' | 'removedTrack'>) => string;
  projectName?: string;
  /** Active track IDs of a fresh roster; undefined while the roster is being read. */
  activeTrackIds?: readonly string[];
  /** Set while the selected project is checked again: the panel and the draft stay, writes wait. */
  projectCheck?: ProjectCheck;
}) {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const open = rootId !== null;
  const lastRoot = useRef(rootId);
  if (rootId) lastRoot.current = rootId;
  const detail = useQuery({
    ...analyticsQueries.detail(fetchFn, projectId, track, rootId ?? ''),
    enabled: open,
  });
  // A 404 is definitive for this scope: the cached history and its action are no longer true.
  const missing = detail.error instanceof SessionApiError && detail.error.status === 404;
  const failure = detail.isError && (
    <div role="alert" className="flex flex-col items-start gap-3 px-6 py-4 text-sm">
      {missing
        ? 'This epic has no recorded history in the selected track.'
        : 'Failed to load the phase history.'}
      {!missing && (
        <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>
          Retry
        </Button>
      )}
    </div>
  );
  // The draft outlives the panel's view of its source and the panel itself. Its destination
  // starts as the source's track.
  const {
    draft: stored,
    change: changeDraft,
    open: openDraft,
    submit,
    sending,
  } = useRemediationDraft(projectId);
  const draft = withListedDestination(stored, activeTrackIds, track);
  useLayoutEffect(() => {
    if (draft !== stored)
      changeDraft((current) => withListedDestination(current, activeTrackIds, track));
  }, [activeTrackIds, changeDraft, draft, stored, track]);
  // The page reads the roster for its own track only. A draft checks its own destination
  // each time the panel reads the phase again.
  const destination = draft?.trackId;
  useEffect(() => {
    if (!destination || !rootId) return;
    const phase = analyticsQueryKeys.detail(projectId, track, rootId);
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || !['success', 'error'].includes(event.action.type)) return;
      if (!matchQuery({ queryKey: phase, exact: true }, event.query)) return;
      void queryClient.refetchQueries(
        { queryKey: tracksQueryKeys.list(projectId) },
        { cancelRefetch: false },
      );
    });
  }, [destination, projectId, queryClient, rootId, track]);
  // A kept draft opens after the panel: two dialogs that open together hide each other.
  const [panelMounted, setPanelMounted] = useState(false);
  useEffect(() => setPanelMounted(true), []);
  const shown = !missing ? detail.data : undefined;
  // A source in a track other than the destination is lost too; only a roster without the
  // destination moves the draft.
  const sourceLost =
    !!draft &&
    rootId === draft.source.id &&
    (missing ||
      (!!shown &&
        (!isSourceRoot(shown.header) || (shown.header.trackId ?? null) !== draft.trackId)));
  const destinationName = (trackId: string | null) => trackName({ trackId, removedTrack: false });
  // One verification state for the panel and the draft.
  const access = useMemo(() => projectCheckAccess(projectCheck), [projectCheck]);

  return (
    <BoardAccessContext.Provider value={access}>
      <AnalyticsDrawer
        open={open}
        title="Phase history"
        description="Timeline, task handoffs and usage of one epic, also after it was removed from the Board."
        onClose={onClose}
        projectCheck={projectCheck}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (lastRoot.current) onReturnFocus(lastRoot.current);
        }}
      >
        {shown ? (
          <>
            {failure}
            <PanelBody
              detail={shown}
              trackName={trackName}
              projectId={projectId}
              track={track}
              onOpenPhase={onOpenPhase}
              onCreateRemediation={openDraft}
              creating={sending || draft?.save.state === 'pending'}
            />
          </>
        ) : detail.isError ? (
          failure
        ) : (
          <div className="flex flex-col gap-3 px-6 py-4" aria-busy="true" aria-label="Loading">
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-20" />
            <Skeleton className="h-60" />
          </div>
        )}
      </AnalyticsDrawer>
      {draft && panelMounted && (
        <RemediationEditor
          key={`${draft.source.projectId}:${draft.source.id}`}
          epic={draft.source}
          trackId={draft.trackId}
          notice={
            draft.moved
              ? `The track of this draft was removed. The draft now targets ${destinationName(draft.trackId)}. Choose the source again.`
              : undefined
          }
          initialDraft={draft.form}
          onDraftChange={(form) => changeDraft((current) => current && { ...current, form })}
          projectName={projectName}
          sourceLost={sourceLost}
          onSubmit={(form) => submit(draft.trackId, form)}
          isSubmitting={draft.save.state === 'pending'}
          error={saveError(draft.save)}
          onClose={() => changeDraft(() => null)}
        />
      )}
    </BoardAccessContext.Provider>
  );
}
