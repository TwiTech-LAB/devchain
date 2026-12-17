import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import { chatQueryKeys } from '@/ui/hooks/useChatQueries';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useRuntime } from '@/ui/hooks/useRuntime';
import { agentQueries } from '@/ui/lib/agents';
import { fetchAgentPresence } from '@/ui/lib/sessions';
import { trackQueries, type TrackDetails } from '@/ui/lib/tracks';
import { cn } from '@/ui/lib/utils';
import { describeEpicCounts, EpicCounts, EpicPanel, trackEpicProgress } from './TrackEpicProgress';
import { TrackAction } from './TrackOverlays';
import { getAttentionReasons, getDotState } from './team-status-dots';

const VISIBILITY_FOCUS_PAIR_MS = 250;

function useTrackListExpansion(projectId: string) {
  const bootId = useRuntime().runtimeInfo?.bootId;
  const key = `devchain:chatSidebar:otherTracks:${projectId}`;
  const [choice, setChoice] = useState<{ key: string; expanded: boolean; bootId?: string }>();
  const expanded = useMemo(() => {
    if (choice?.key === key && choice.bootId === bootId) return choice.expanded;
    try {
      return !!bootId && localStorage.getItem(key) === bootId;
    } catch {
      return false;
    }
  }, [bootId, choice, key]);

  function toggle() {
    setChoice({ key, bootId, expanded: !expanded });
    try {
      if (expanded) localStorage.removeItem(key);
      else if (bootId) localStorage.setItem(key, bootId);
    } catch {
      // The toggle still works when browser storage is unavailable.
    }
  }

  return { expanded, toggle };
}

function workingLabel(count: number | null) {
  return count === null ? 'working count unavailable' : `${count} working`;
}

function WorkingCount({ count }: { count: number | null }) {
  return (
    <span
      title={count === null ? 'Working count unavailable' : 'Agents currently working'}
      className={cn(
        'flex w-12 shrink-0 items-center justify-center gap-1 tabular-nums',
        count !== null && count > 0
          ? 'font-semibold text-status-ok brightness-[0.86]'
          : 'text-muted-foreground',
      )}
    >
      <Bot aria-hidden className="h-4 w-4" />
      {count ?? '—'}
    </span>
  );
}

interface OtherTrackAgentsProps {
  projectId: string;
  tracks: TrackDetails[];
  selectedId: string;
  onSelect: (scope: string) => void;
  onCreate: () => void;
  pickerRef?: RefObject<HTMLButtonElement | null>;
}

export function OtherTrackAgents(props: OtherTrackAgentsProps) {
  const anchor = useRef<HTMLElement>(null);
  const createRef = useRef<HTMLButtonElement>(null);
  const hadTracks = useRef(false);
  const hasTracks = props.tracks.length > 0;
  useLayoutEffect(() => {
    if (hadTracks.current && !hasTracks && document.activeElement === document.body) {
      createRef.current?.focus();
    }
    hadTracks.current = hasTracks;
  }, [hasTracks]);

  return (
    <section
      ref={anchor}
      aria-label="All tracks"
      className="flex min-h-0 max-h-[40%] flex-col border-t px-2"
    >
      {hasTracks ? (
        <TrackList {...props} anchor={anchor} />
      ) : (
        <div className="flex items-center justify-between py-1.5 pl-1 text-xs">
          <h3 className="font-medium">All tracks (0)</h3>
          <Button
            type="button"
            ref={createRef}
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={props.onCreate}
          >
            <Plus className="h-4 w-4" aria-hidden />
            <span>Create track</span>
          </Button>
        </div>
      )}
    </section>
  );
}

function TrackList({
  anchor,
  projectId,
  tracks,
  selectedId,
  onSelect,
  onCreate,
  pickerRef,
}: OtherTrackAgentsProps & { anchor: RefObject<HTMLElement> }) {
  const fetchFn = useFetchFactory();
  const listId = useId();
  const { expanded, toggle } = useTrackListExpansion(projectId);
  const agents = useQuery(agentQueries.list(fetchFn, projectId, 'all'));
  const panelKey = `${projectId}:${selectedId}`;
  const summary = useQuery(trackQueries.epicSummary(fetchFn, projectId));
  const { refetch } = summary;
  useEffect(() => {
    // A return can emit both events in either order, even after the first read settles.
    let previous: { type: string; at: number } | undefined;
    const onReturn = (event: Event) => {
      if (event.type === 'blur' || document.visibilityState !== 'visible') {
        previous = undefined;
        return;
      }
      const now = performance.now();
      if (
        previous &&
        previous.type !== event.type &&
        now - previous.at < VISIBILITY_FOCUS_PAIR_MS
      ) {
        previous = undefined;
        return;
      }
      previous = { type: event.type, at: now };
      void refetch({ cancelRefetch: false });
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    window.addEventListener('blur', onReturn);
    return () => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('blur', onReturn);
    };
  }, [projectId, refetch]);

  let message: string | undefined;
  if (summary.isError) message = 'Epic counts unavailable';
  else if (summary.isPending) message = 'Loading epics';
  const { scopes, ordered, outlined, digits, total, totalDigits } = useMemo(
    () => trackEpicProgress(tracks, summary.data ?? []),
    [tracks, summary.data],
  );
  // Without a snapshot the live state is unknown, not offline.
  const { data: presence } = useQuery({
    queryKey: chatQueryKeys.agentPresence(projectId),
    queryFn: () => fetchAgentPresence(projectId, fetchFn),
    // ChatPage owns polling, including the initial request on a cold cache.
    enabled: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const working = useMemo(() => {
    if (!agents.data || !presence) return null;
    const counts = new Map<string, number>();
    for (const agent of agents.data.items) {
      if ('type' in agent && agent.type === 'guest') continue;
      const current = presence[agent.id];
      if (getDotState(agent, current, getAttentionReasons(current)) !== 'working') continue;
      const scope = agent.trackId ?? 'main';
      counts.set(scope, (counts.get(scope) ?? 0) + 1);
    }
    return counts;
  }, [agents.data, presence]);
  const totalWorking = working
    ? scopes.reduce((sum, { id }) => sum + (working.get(id) ?? 0), 0)
    : null;
  const label = `All tracks (${tracks.length})`;
  const description = `${message ?? describeEpicCounts(total.counts)}, ${workingLabel(totalWorking)}`;
  const placeholder = message && (
    <span className="text-muted-foreground" title={message}>
      {summary.isError ? '—' : '…'}
    </span>
  );

  return (
    <>
      <div className="grid shrink-0 grid-cols-[minmax(0,max-content)_auto_1fr] items-center py-1.5 text-xs text-muted-foreground">
        {/* The summary stays clickable. The create button has its own column and tab stop. */}
        <h3 className="col-span-full row-start-1 grid grid-cols-subgrid">
          <Button
            type="button"
            variant="ghost"
            className="group col-span-full grid h-7 grid-cols-subgrid p-0 text-xs text-foreground focus-visible:ring-inset"
            onClick={toggle}
            aria-expanded={expanded}
            aria-controls={listId}
            aria-label={label}
            aria-description={expanded ? undefined : description}
          >
            <span className="flex min-w-0 items-center gap-1 px-1">
              <ChevronRight
                className="h-4 w-4 shrink-0 text-muted-foreground group-aria-expanded:rotate-90"
                aria-hidden
              />
              <span className="truncate">{label}</span>
            </span>
            {!expanded && (
              <span className="col-start-3 flex items-center justify-end gap-1">
                {placeholder || (
                  <EpicCounts progress={total} digits={totalDigits} outlined={outlined} />
                )}
                <WorkingCount count={totalWorking} />
              </span>
            )}
          </Button>
        </h3>
        <TrackAction
          label="Create track"
          className="col-start-2 row-start-1 text-foreground"
          onClick={onCreate}
        >
          <Plus className="h-4 w-4" aria-hidden />
        </TrackAction>
        {expanded && (
          <div className="col-start-3 row-start-1 flex items-center justify-end overflow-hidden pr-7 [scrollbar-gutter:stable] [scrollbar-width:thin]">
            <EpicPanel
              key={panelKey}
              anchor={anchor}
              statuses={ordered}
              outlined={outlined}
              message={message}
            />
            <span className="w-12 text-center" title="Agents currently working">
              Working
            </span>
          </div>
        )}
      </div>
      <div
        id={listId}
        hidden={!expanded}
        className="max-h-[168px] overflow-y-auto overscroll-contain [scrollbar-gutter:stable] [scrollbar-width:thin]"
      >
        {expanded &&
          scopes.map((scope) => {
            const { id, name } = scope;
            const current = id === selectedId;
            const count = working ? (working.get(id) ?? 0) : null;
            const select = () => {
              pickerRef?.current?.focus();
              onSelect(id);
            };
            return (
              <div key={id} className="flex h-[42px] items-center">
                <Button
                  type="button"
                  variant={current ? 'selected' : 'ghost'}
                  aria-current={current || undefined}
                  disabled={current}
                  onClick={select}
                  aria-label={`${current ? 'Current track,' : 'Switch to'} ${name}, ${workingLabel(count)}`}
                  aria-description={message ?? describeEpicCounts(scope.counts)}
                  className="h-full min-w-0 flex-1 gap-2 pl-2 pr-0 text-xs focus-visible:ring-inset disabled:opacity-100"
                >
                  <span className="flex-1 truncate text-left" title={name}>
                    {name}
                  </span>
                  {placeholder || (
                    <EpicCounts progress={scope} digits={digits} outlined={outlined} />
                  )}
                  <WorkingCount count={count} />
                </Button>
                {!message && scope.parents.length ? (
                  <EpicPanel
                    key={panelKey}
                    anchor={anchor}
                    statuses={ordered}
                    outlined={outlined}
                    track={{ name, parents: scope.parents, agents: agents.data?.items }}
                  />
                ) : (
                  <span className="w-7 shrink-0" />
                )}
              </div>
            );
          })}
      </div>
    </>
  );
}
