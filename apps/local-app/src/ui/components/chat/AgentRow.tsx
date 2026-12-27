import { useCallback, useRef, type ReactNode, type RefCallback } from 'react';
import {
  AlertTriangle,
  Circle,
  Copy,
  Loader2,
  Pencil,
  Power,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  UserCheck,
  UserX,
} from 'lucide-react';
import { unread, useTerminalQuestions } from '../terminal/questions/context';
import { AgentContextBar } from './AgentContextBar';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/ui/components/ui/context-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components/ui/tooltip';
import { cn } from '@/ui/lib/utils';
import { formatEpicTimeMinutes, MIN_VISIBLE_AGENT_TIME_BUFFER_MINUTES } from '@/ui/lib/epic-time';
import { HOLD_REASON_LABELS } from '@/ui/hooks/chat/useMessagePools';
import type { AgentOrGuest } from '@/ui/hooks/useChatQueries';
import type { AgentContextMetrics } from '@/ui/hooks/useAgentSessionMetrics';
import type { AgentEventBusAnchorDescriptor } from './agent-event-bus';

interface AgentRowProps {
  agent: AgentOrGuest;
  isSelected: boolean;
  isOnline: boolean;
  activityState: string | null;
  currentActivityTitle: string | null;
  sessionMetrics?: AgentContextMetrics;
  contextMetricsKey?: string;
  pendingRestart: boolean;
  providerIconUri: string | null;
  providerName: string | null;
  configDisplayName: string | null;
  configDisplayTitle?: string | null;
  contextTrackingEnabled: boolean;
  hasSelectedProject: boolean;
  hasSession: boolean;
  sessionId: string | null;
  isLaunching: boolean;
  isRestarting: boolean;
  isLaunchingChat: boolean;
  /** Messages held by human prompt ownership; only positive counts render. */
  humanHeldMessageCount?: number;
  canReleaseHeldMessages?: boolean;
  onReleaseHeldMessages?: () => void;
  releasingHeldMessages?: boolean;
  canForceSend?: boolean;
  onForceSend?: () => void;
  forceSending?: boolean;
  holdReasonLabel?: string;
  activityBadge?: ReactNode;
  /**
   * Whole minutes of settled unlogged time for this main-project agent.
   * Undefined on guest rows; values at the shared visibility
   * threshold render a fading amber overlay on the existing right-side rail.
   */
  unloggedTimeMinutes?: number;
  eventBusAnchor?: AgentEventBusAnchorDescriptor;
  anchorRef?: RefCallback<HTMLElement>;
  /** Whether to show the "Overrides…" context-menu entry (hidden for guests). */
  canOverride?: boolean;
  /** Opens the shared Overrides dialog; receives the row trigger for focus restoration. */
  onOpenOverrides?: (trigger: HTMLElement | null) => void;
  isTeamLead?: boolean;
  canClone?: boolean;
  onClone?: () => void;
  /** Parked agent: dimmed, not selectable, context menu offers only Enable. */
  isDisabled?: boolean;
  canDisable?: boolean;
  onDisable?: () => void;
  onEnable?: () => void;
  canDelete?: boolean;
  onDelete?: () => void;
  pendingDelete?: boolean;
  canEditTeam?: boolean;
  onEditTeam?: () => void;
  onClick: () => void;
  onRestart: () => Promise<void> | void;
  onLaunch: () => Promise<unknown> | void;
  onCreateTrack?: () => void;
  onTerminate: () => void;
  onToggleContextTracking: () => void;
}

interface AgentIdentityProps {
  agentName: string;
  configDisplayName: string | null;
  /** Full-detail tooltip for the config label (e.g. "model: X · effort: Y"). */
  configDisplayTitle?: string | null;
  currentActivityTitle?: string | null;
  isTeamLead?: boolean;
}

const HELD_BADGE_CLASS =
  'inline-flex h-6 shrink-0 items-center rounded-full border border-status-warn/40 bg-status-warn/10 px-2 text-[10px] font-medium leading-none text-status-warn';
const HELD_BADGE_BUTTON_CLASS = cn(
  HELD_BADGE_CLASS,
  'transition-colors hover:bg-accent disabled:cursor-wait disabled:opacity-60',
);

export function AgentIdentity({
  agentName,
  configDisplayName,
  configDisplayTitle,
  currentActivityTitle,
  isTeamLead = false,
}: AgentIdentityProps) {
  return (
    <div className="min-w-0 flex-1 overflow-hidden text-left">
      <div className="flex h-5 min-w-0 items-baseline gap-1.5 leading-5">
        <span
          className={cn(
            'min-w-0 truncate font-medium text-foreground',
            isTeamLead && 'text-[#8f4f39] dark:text-[#d08a67]',
          )}
          title={agentName}
        >
          {agentName}
        </span>
        {configDisplayName && (
          <span
            className="max-w-[45%] shrink truncate text-[11px] font-normal text-muted-foreground"
            title={configDisplayTitle ?? configDisplayName}
          >
            {configDisplayName}
          </span>
        )}
      </div>
      <div
        className="h-4 truncate text-xs text-muted-foreground"
        title={currentActivityTitle || undefined}
      >
        {currentActivityTitle}
      </div>
    </div>
  );
}

export function AgentRow({
  agent,
  isSelected,
  isOnline,
  activityState,
  currentActivityTitle,
  sessionMetrics,
  contextMetricsKey,
  pendingRestart,
  providerIconUri,
  providerName,
  configDisplayName,
  configDisplayTitle,
  contextTrackingEnabled,
  hasSelectedProject,
  hasSession,
  sessionId,
  isLaunching,
  isRestarting,
  isLaunchingChat,
  humanHeldMessageCount = 0,
  canReleaseHeldMessages = false,
  onReleaseHeldMessages,
  releasingHeldMessages = false,
  canForceSend = false,
  onForceSend,
  forceSending = false,
  holdReasonLabel,
  activityBadge,
  unloggedTimeMinutes,
  eventBusAnchor,
  anchorRef,
  canOverride = false,
  onOpenOverrides,
  isTeamLead = false,
  canClone = false,
  onClone,
  isDisabled = false,
  canDisable = false,
  onDisable,
  onEnable,
  canDelete = false,
  onDelete,
  pendingDelete = false,
  canEditTeam = false,
  onEditTeam,
  onClick,
  onRestart,
  onLaunch,
  onCreateTrack,
  onTerminate,
  onToggleContextTracking,
}: AgentRowProps) {
  const questions = useTerminalQuestions();
  const waiting = isOnline && questions?.items.some((q) => q.agentId === agent.id && unread(q));
  const anyBusy = isLaunching || isRestarting;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerRef = useCallback<RefCallback<HTMLButtonElement>>(
    (element) => {
      triggerRef.current = element;
      anchorRef?.(element);
    },
    [anchorRef],
  );
  const heldCountText = `${humanHeldMessageCount} message${humanHeldMessageCount !== 1 ? 's' : ''} waiting`;
  const heldWaitingText =
    humanHeldMessageCount > 0
      ? holdReasonLabel === HOLD_REASON_LABELS.operator_input ||
        holdReasonLabel === HOLD_REASON_LABELS.provider_prompt ||
        holdReasonLabel === HOLD_REASON_LABELS.terminal_menu ||
        holdReasonLabel === HOLD_REASON_LABELS.unsent_text
        ? `${heldCountText}. ${holdReasonLabel}`
        : `${heldCountText} for you to finish typing`
      : null;
  const showsUnloggedMarker =
    unloggedTimeMinutes !== undefined &&
    unloggedTimeMinutes >= MIN_VISIBLE_AGENT_TIME_BUFFER_MINUTES;
  const unloggedLabel = showsUnloggedMarker
    ? `${formatEpicTimeMinutes(unloggedTimeMinutes)} not logged to an Epic.`
    : null;

  if (isDisabled) {
    return (
      <ContextMenu>
        <div className="flex items-center gap-1">
          <ContextMenuTrigger asChild>
            {/* aria-disabled, not `disabled`: the native attribute would block the context menu. */}
            <button
              ref={setTriggerRef}
              aria-disabled="true"
              className="flex min-w-0 flex-1 cursor-default items-center gap-2 rounded-md border border-transparent bg-card/40 px-3 py-2 text-sm opacity-50"
              role="listitem"
              aria-label={`${agent.name} (disabled)`}
              data-agent-event-bus-key={eventBusAnchor?.key}
              data-agent-event-bus-agent-id={eventBusAnchor?.agentId}
              data-agent-event-bus-team-id={eventBusAnchor?.teamId}
            >
              <Circle
                className="h-2 w-2 shrink-0 fill-current text-muted-foreground"
                aria-hidden="true"
              />
              <AgentIdentity
                agentName={agent.name}
                configDisplayName={configDisplayName}
                configDisplayTitle={configDisplayTitle}
              />
              <span className="shrink-0 rounded-full border border-border px-2 text-[10px] font-medium leading-5 text-muted-foreground">
                Disabled
              </span>
            </button>
          </ContextMenuTrigger>
        </div>
        <ContextMenuContent className="w-56">
          <ContextMenuItem onSelect={() => onEnable?.()}>
            <UserCheck className="mr-2 h-4 w-4" />
            Enable
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <ContextMenu>
      <div className="flex items-center gap-1">
        <ContextMenuTrigger asChild>
          <button
            ref={setTriggerRef}
            onClick={onClick}
            disabled={isLaunchingChat}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-2 rounded-md border border-r-2 border-transparent border-r-transparent bg-card/40 px-3 py-2 text-sm transition-colors hover:border-border hover:bg-muted/50',
              isTeamLead && 'bg-primary/5 hover:bg-primary/10',
              isSelected && 'border-border border-r-primary bg-muted hover:border-r-primary',
              isLaunchingChat && 'cursor-not-allowed opacity-50',
              unloggedTimeMinutes !== undefined && 'relative',
            )}
            role="listitem"
            aria-label={`Open terminal for ${agent.name}${isOnline ? ' (online)' : ' (offline)'}${heldWaitingText ? `, ${heldWaitingText}` : ''}${unloggedLabel ? `, ${unloggedLabel}` : ''}`}
            aria-current={isSelected ? 'true' : undefined}
            data-context-metrics-key={contextTrackingEnabled ? contextMetricsKey : undefined}
            data-agent-event-bus-key={eventBusAnchor?.key}
            data-agent-event-bus-agent-id={eventBusAnchor?.agentId}
            data-agent-event-bus-team-id={eventBusAnchor?.teamId}
          >
            {showsUnloggedMarker && (
              <span
                aria-hidden="true"
                data-unlogged-time-marker=""
                className="pointer-events-none absolute -right-0.5 top-0 h-1/2 w-0.5 bg-gradient-to-b from-status-warn to-transparent"
              />
            )}
            {waiting ? (
              <span
                className="shrink-0 text-xs text-status-warn"
                title="Needs your input"
                aria-hidden
              >
                ◆
              </span>
            ) : providerIconUri ? (
              <span
                className={cn(
                  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-[border-color,background-color,box-shadow] duration-300',
                  isOnline ? 'border-border bg-muted/40' : 'border-border/60 bg-muted/20',
                  isOnline &&
                    activityState === 'busy' &&
                    'border-primary/60 bg-primary/10 shadow-[0_0_8px_hsl(var(--primary)/0.35)] animate-busy-halo',
                )}
                title={
                  providerName
                    ? `Provider: ${providerName} (${isOnline ? 'online' : 'offline'})`
                    : undefined
                }
              >
                <img
                  src={providerIconUri}
                  className={cn(
                    'h-4 w-4 transition-[filter,opacity]',
                    !isOnline && 'grayscale opacity-50',
                  )}
                  aria-hidden="true"
                  alt=""
                />
              </span>
            ) : (
              <Circle
                className={cn(
                  'h-2 w-2 shrink-0 fill-current',
                  isOnline ? 'text-status-ok' : 'text-muted-foreground',
                )}
                aria-hidden="true"
              />
            )}
            <AgentIdentity
              agentName={agent.name}
              configDisplayName={configDisplayName}
              configDisplayTitle={configDisplayTitle}
              isTeamLead={isTeamLead}
              currentActivityTitle={isOnline ? currentActivityTitle : null}
            />
            {!heldWaitingText && activityBadge && (
              <span className="ml-1 shrink-0">{activityBadge}</span>
            )}
            {pendingRestart && isOnline && (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <AlertTriangle className="ml-1 h-4 w-4 flex-shrink-0 text-status-warn" />
                  </TooltipTrigger>
                  <TooltipContent>Restart to apply config changes</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
          </button>
        </ContextMenuTrigger>
        {heldWaitingText && canReleaseHeldMessages && onReleaseHeldMessages ? (
          <button
            type="button"
            onClick={onReleaseHeldMessages}
            disabled={releasingHeldMessages}
            className={HELD_BADGE_BUTTON_CLASS}
            title={heldWaitingText}
            aria-label={`Release ${humanHeldMessageCount} queued message${humanHeldMessageCount === 1 ? '' : 's'} for ${agent.name}`}
          >
            {releasingHeldMessages ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              `${humanHeldMessageCount} waiting`
            )}
          </button>
        ) : heldWaitingText && !canForceSend ? (
          <span className={HELD_BADGE_CLASS} title={heldWaitingText}>
            {humanHeldMessageCount}
          </span>
        ) : null}
        {canForceSend && onForceSend && (
          <button
            type="button"
            onClick={onForceSend}
            disabled={forceSending}
            className={HELD_BADGE_BUTTON_CLASS}
            aria-label={`Send now for ${agent.name}`}
          >
            {forceSending ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              'Send now'
            )}
          </button>
        )}
        {!heldWaitingText && !canForceSend && holdReasonLabel && (
          <span className={HELD_BADGE_CLASS} title={holdReasonLabel}>
            {holdReasonLabel}
          </span>
        )}
      </div>
      {sessionMetrics && contextTrackingEnabled && (
        <div className="px-3 -mt-0.5 pb-1">
          <AgentContextBar {...sessionMetrics} />
        </div>
      )}
      <ContextMenuContent className="w-56">
        {canOverride && onOpenOverrides && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              onOpenOverrides(triggerRef.current);
            }}
            disabled={!hasSelectedProject || anyBusy}
          >
            <SlidersHorizontal className="mr-2 h-4 w-4" />
            Overrides…
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuCheckboxItem
          checked={contextTrackingEnabled}
          onCheckedChange={onToggleContextTracking}
        >
          Context tracking
        </ContextMenuCheckboxItem>
        {canClone && onClone && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onClone()}>
              <Copy className="mr-2 h-4 w-4" />
              Clone
            </ContextMenuItem>
          </>
        )}
        {canEditTeam && onEditTeam && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onEditTeam()}>
              <Pencil className="mr-2 h-4 w-4" />
              Edit team
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={async (event) => {
            event.preventDefault();
            await onRestart();
          }}
          disabled={anyBusy || !hasSelectedProject}
        >
          {isRestarting ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RotateCcw className="mr-2 h-4 w-4" />
          )}
          Restart session
        </ContextMenuItem>
        {!hasSession && (
          <ContextMenuItem
            onSelect={async (event) => {
              event.preventDefault();
              await onLaunch();
            }}
            disabled={isLaunching || !hasSelectedProject}
          >
            {isLaunching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Launch session
          </ContextMenuItem>
        )}
        {onCreateTrack && (
          <ContextMenuItem onSelect={onCreateTrack} disabled={!hasSelectedProject}>
            Create track
          </ContextMenuItem>
        )}
        {hasSession && sessionId && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={(event) => {
                event.preventDefault();
                onTerminate();
              }}
              disabled={anyBusy || !hasSelectedProject}
            >
              <Power className="mr-2 h-4 w-4" />
              Terminate session
            </ContextMenuItem>
          </>
        )}
        {canDelete && onDelete && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => onDelete()}
              disabled={pendingDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" />
              {pendingDelete ? 'Deleting…' : 'Delete'}
            </ContextMenuItem>
          </>
        )}
        {canDisable && onDisable && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onDisable()}>
              <UserX className="mr-2 h-4 w-4" />
              Disable
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
