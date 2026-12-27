import { cn } from '@/ui/lib/utils';
import { startTransition, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import { Loader2, AlertCircle, Terminal as TerminalIcon } from 'lucide-react';
import { providerConfigQueries } from '@/ui/lib/provider-configs';
import { projectPresetQueries } from '@/ui/lib/project-presets';
import { restartKeyForMain } from '@/ui/lib/restart-keys';
import {
  useLowerTerminalWindows,
  useTerminalWindowManager,
  useTerminalWindows,
} from '@/ui/terminal-windows';
import { useToastHelpers } from '@/ui/lib/toast-helpers';
import { TranscriptProject } from '@/ui/hooks/transcript-lifecycle';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { useActiveSessionConfirm } from '@/ui/hooks/useActiveSessionConfirm';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { useTeamQuickEdit } from '@/ui/hooks/chat/useTeamQuickEdit';
import { usePresetApply } from '@/ui/hooks/chat/usePresetApply';
import { useAgentConfigSwitch } from '@/ui/hooks/chat/useAgentConfigSwitch';
import { useAgentAdminActions } from '@/ui/hooks/chat/useAgentAdminActions';
import {
  useMessagePools,
  isForceEligible,
  ForceConflictError,
  HOLD_REASON_LABELS,
  type DeferredHoldReason,
  type PoolDetails,
  type ForceDeliveryResult,
} from '@/ui/hooks/chat/useMessagePools';
import {
  useForceDeliveryConfirm,
  type ForceDeliveryTarget,
} from '@/ui/hooks/chat/useForceDeliveryConfirm';

// Inline terminal components
import { InlineTerminalPanel } from '@/ui/components/chat/InlineTerminalPanel';
import { MainForkMenu } from '@/ui/components/chat/MainForkMenu';
import { SessionBar, SessionBarActions, SessionForkAction } from '@/ui/components/chat/SessionBar';
import { SessionSwitcher } from '@/ui/components/chat/SessionSwitcher';
import {
  providerMismatchReason,
  savePointsUnavailableReason,
  sessionProviderMismatch,
  showSavePointControls,
} from '@/ui/components/chat/SessionTree';
import { useAgentSessionTree } from '@/ui/hooks/useAgentSessionTree';
import {
  CustomPromptPicker,
  type CustomPromptPickerTarget,
} from '@/ui/components/chat/CustomPromptPicker';
import {
  InlineTerminalHeader,
  type InlineTerminalTab,
} from '@/ui/components/chat/InlineTerminalHeader';
import {
  AssignAgentTimeDialog,
  type AssignAgentTimeTarget,
} from '@/ui/components/chat/AssignAgentTimeDialog';
import { Button } from '@/ui/components/ui/button';
import { useAgentTimeBuffers } from '@/ui/hooks/useAgentTimeBuffers';
import { epicTimeQueryKeys, formatEpicTimeMinutes } from '@/ui/lib/epic-time';

// Session reader
import {
  useLiveSessionBindingRefresh,
  useSessionTranscript,
} from '@/ui/hooks/useSessionTranscript';
import { SessionViewerPanel } from '@/ui/components/session-reader/SessionViewerPanel';

// Extracted hooks
import { useChatQueries } from '@/ui/hooks/useChatQueries';
import { dismissOnEscape } from '@/ui/components/chat/TrackOverlays';
import { CreateTrackDialog, useCreateTrackDialog } from '@/ui/components/chat/ChatTrackPicker';
import { useChatTrack } from '@/ui/hooks/chat/useChatTrack';
import type { Preset } from '@/ui/lib/preset-types';
import { Checkbox } from '@/ui/components/ui/checkbox';
import { Slider } from '@/ui/components/ui/slider';
import { Label } from '@/ui/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { useChatSocket } from '@/ui/hooks/useChatSocket';
import { useChatSessionControls } from '@/ui/hooks/useChatSessionControls';
import { useAgentConsoleUiState } from '@/ui/hooks/useAgentConsoleUiState';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import type { TerminalHandle } from '@/ui/components/Terminal';
import {
  isTerminalControl,
  terminalBlockedByDialog,
} from '@/ui/components/terminal/terminal-controls';
import { useInlineTerminalPromptShortcut } from '@/ui/hooks/chat/useInlineTerminalPromptShortcut';

// Extracted components
import {
  ChatSidebar,
  type ChatSidebarData,
  type ChatSidebarSessionController,
  type ChatSidebarAdminActions,
} from '@/ui/components/chat/ChatSidebar';
import { SessionLifecycleModals } from '@/ui/components/chat/SessionLifecycleModals';
import { useProfileConfigsForSwitch } from '@/ui/hooks/useProfileConfigsForSwitch';
import { PreviousSessionsTable } from '@/ui/components/chat/PreviousSessionsTable';
import { SessionReadSlideOver } from '@/ui/components/chat/SessionReadSlideOver';

const EMPTY_PRESETS: Preset[] = [];
const EMPTY_CONFIGS = new Map<string, never[]>();

interface HumanReleaseTarget {
  agentId: string;
  agentName: string;
  messageCount: number;
  holdReason?: DeferredHoldReason;
  logPromptIds?: string[];
  hasDraft?: boolean;
  permissionMarks?: PoolDetails['permissionMarks'];
}

function recordsEqual<T>(left: Readonly<Record<string, T>>, right: Readonly<Record<string, T>>) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && rightKeys.every((key) => left[key] === right[key]);
}

const TYPED_TEXT_WARNING =
  'Text that was typed in the terminal can also still be there. Then a message is added to it, and both are sent together.';

function describeHumanRelease(target: HumanReleaseTarget | null): string {
  if (!target) return '';
  const noun = target.messageCount === 1 ? 'message' : 'messages';
  const effect = `${target.messageCount} queued ${noun} for ${target.agentName} will send when the terminal is quiet.`;
  const draft = target.hasDraft ? ` ${TYPED_TEXT_WARNING}` : '';
  if (target.permissionMarks?.length)
    return `${effect} Claude Code may still wait for a permission. DevChain asks it first and refuses while it waits. Without an answer from it, the messages go out. Each message ends with Enter, and this Enter can approve the permission.${draft} Look at the terminal first.`;
  if (target.holdReason === 'provider_prompt')
    return `${effect} Answer an open prompt in the terminal first. DevChain refuses while it sees one, but it cannot always tell, and each message ends with Enter. So a message can answer a prompt.${draft} Look at the terminal first.`;
  if (target.holdReason === 'terminal_menu') {
    return `${effect} DevChain sees a menu in the terminal, and each message ends with Enter. This Enter can choose the marked option.${draft} Look at the terminal first.`;
  }
  if (target.holdReason === 'human_draft')
    return `${effect} ${TYPED_TEXT_WARNING} Look at the terminal first.`;
  if (target.holdReason === 'unsent_text')
    return `${effect} Your draft or text from an earlier message may still be in the input box. Then the next message is added to this text, and both are sent together. Look at the terminal first.`;
  if (target.holdReason !== 'operator_input') return effect;
  return `${effect} A key of the operator may have left text or a menu in the prompt. DevChain does not check it again, and each message ends with Enter. Look at the terminal first.`;
}

export function ChatPage() {
  const selection = useSelectedProject();
  return (
    <TranscriptProject.Provider value={selection.selectedProjectId ?? null}>
      <ChatContent selection={selection} />
    </TranscriptProject.Provider>
  );
}

function ChatContent({ selection }: { selection: ReturnType<typeof useSelectedProject> }) {
  const { selectedProjectId, selectedProject, projectsLoading } = selection;
  const queryClient = useQueryClient();
  const { toast } = useToastHelpers();
  const { confirmIfActiveSessions, dialogProps: activeSessionDialogProps } =
    useActiveSessionConfirm();
  const projectId = selectedProjectId ?? null;
  const hasSelectedProject = Boolean(projectId);
  const openTerminalWindow = useTerminalWindowManager();
  const apiFetch = useFetchFactory();
  const { windows: terminalWindows, focusedWindowId, foregroundInlineId } = useTerminalWindows();
  // The navigation link stays mounted. Only the link that opened Chat may yield focus on entry.
  const inlineFocusSource = useRef<Element | null>(
    document.activeElement?.closest('a[href="/chat"]') ?? null,
  );
  const [mainTerminalHandle, setMainTerminalHandle] = useState<TerminalHandle | null>(null);
  const [customPromptPickerOpen, setCustomPromptPickerOpen] = useState(false);
  const [sessionsModalOpen, setSessionsModalOpen] = useState(false);
  const [sessionBarDialogOpen, setSessionBarDialogOpen] = useState(false);
  const forkTrigger = useRef<HTMLButtonElement | null>(null);
  /** The live session that the open Fork confirmation forks, captured when it opened. */
  const [liveForkRequest, setLiveForkRequest] = useState<{
    agentId: string;
    sessionId: string;
  } | null>(null);
  const [humanReleaseTarget, setHumanReleaseTarget] = useState<HumanReleaseTarget | null>(null);

  // Tick for relative durations (busy badge)
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // ============================================
  // Initialize Hooks
  // ============================================

  const { tracks, tracksError, restoringTrack, trackResolved, selectedTrack, selectTrack } =
    useChatTrack(projectId);
  const trackDialog = useCreateTrackDialog(projectId);
  const openCreateTrack = trackDialog.openCreate;
  const trackId = selectedTrack?.id;
  const ownerAgentId = selectedTrack?.ownerAgentId;
  const queries = useChatQueries({
    projectId,
    trackId,
    ownerAgentId,
  });
  const { refetchPreflight } = queries;

  const {
    pools: messagePools,
    releaseHumanHeldMessages,
    releasingAgentId,
    forceDeferredDelivery,
    forcingAgentId,
  } = useMessagePools(projectId);

  // The endpoint recomputes waitingMs on every poll, so the pools array is a
  // fresh reference even when held counts are identical; retain the previous
  // record then, or the sidebar data bundle would churn every poll interval.
  const prevHeldCountsRef = useRef<Record<string, number>>({});
  const humanHeldMessageCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const pool of messagePools ?? []) {
      if (pool.humanHeldMessageCount > 0) {
        counts[pool.agentId] = pool.humanHeldMessageCount;
      }
    }
    const previous = prevHeldCountsRef.current;
    if (recordsEqual(previous, counts)) {
      return previous;
    }
    prevHeldCountsRef.current = counts;
    return counts;
  }, [messagePools]);

  const prevReleaseEligibleRef = useRef<Record<string, true>>({});
  const humanHeldReleaseEligibleAgentIds = useMemo(() => {
    const eligible: Record<string, true> = {};
    for (const pool of messagePools ?? []) {
      if (
        pool.humanHeldMessageCount > 0 &&
        pool.humanReleaseEligibleAt !== undefined &&
        pool.humanReleaseEligibleAt <= nowTick
      ) {
        eligible[pool.agentId] = true;
      }
    }
    const previous = prevReleaseEligibleRef.current;
    if (recordsEqual(previous, eligible)) return previous;
    prevReleaseEligibleRef.current = eligible;
    return eligible;
  }, [messagePools, nowTick]);

  const prevForceEligibleRef = useRef<Record<string, true>>({});
  const forceEligibleAgentIds = useMemo(() => {
    const eligible: Record<string, true> = {};
    for (const pool of messagePools ?? []) {
      if (isForceEligible(pool, nowTick)) eligible[pool.agentId] = true;
    }
    const previous = prevForceEligibleRef.current;
    if (recordsEqual(previous, eligible)) return previous;
    prevForceEligibleRef.current = eligible;
    return eligible;
  }, [messagePools, nowTick]);

  const prevHoldReasonLabelsRef = useRef<Record<string, string>>({});
  const holdReasonLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const pool of messagePools ?? []) {
      if (
        pool.holdReason &&
        pool.holdReason !== 'human_draft' &&
        !forceEligibleAgentIds[pool.agentId]
      ) {
        labels[pool.agentId] = HOLD_REASON_LABELS[pool.holdReason];
      }
    }
    const previous = prevHoldReasonLabelsRef.current;
    if (recordsEqual(previous, labels)) return previous;
    prevHoldReasonLabelsRef.current = labels;
    return labels;
  }, [messagePools, forceEligibleAgentIds]);

  const agentUiState = useAgentConsoleUiState({
    projectId,
    trackId,
    agentPresence: queries.agentPresence,
    agents: queries.agents,
    rosterReady: trackResolved && queries.agentsQuerySuccess,
    ownerAgentId,
  });

  const { attachInlineTerminalForAgent, handleSelectAgent } = agentUiState;

  // One project-wide admitted read of claimable agent time; feeds every
  // main-agent row dot and the selected inline-terminal header action.
  const {
    admitted: agentTimeAdmitted,
    snapshot: agentTimeBufferSnapshot,
    minutesByAgentId: unloggedMinutesByAgentId,
  } = useAgentTimeBuffers(projectId);
  const [assignTimeTarget, setAssignTimeTarget] = useState<AssignAgentTimeTarget | null>(null);
  const inlineHeaderRef = useRef<HTMLDivElement | null>(null);

  // Inline terminal attach handler
  const handleInlineTerminalAttach = useCallback(
    (agentId: string, sessionId: string | null) => {
      attachInlineTerminalForAgent(agentId, sessionId);
    },
    [attachInlineTerminalForAgent],
  );

  const moreActionsRef = useRef<HTMLButtonElement>(null);
  const returnToActions = useCallback((event: Event) => {
    event.preventDefault();
    // A replacement dialog or the empty All tracks footer may have taken focus.
    if (
      document.activeElement === document.body ||
      (event.target instanceof Node && event.target.contains(document.activeElement))
    ) {
      moreActionsRef.current?.focus();
    }
  }, []);
  const snapshotReady = trackResolved && queries.agentsQuerySuccess && queries.hasPresenceSnapshot;

  // Session controls
  const sessionControls = useChatSessionControls({
    projectId,
    trackId,
    selectedAgentId: agentUiState.selectedAgentId,
    agentPresence: queries.agentPresence,
    agents: snapshotReady ? queries.agents : undefined,
    presenceReady: queries.presenceReady,
    onInlineTerminalAttach: handleInlineTerminalAttach,
  });
  const {
    handleRestartSession,
    handleTerminateSession,
    handleTerminateAllAgents,
    setTerminateAllConfirm,
    setTerminateConfirm,
  } = sessionControls;

  const { pendingLaunchAgent, setPendingLaunchAgent, setMcpModalOpen } = sessionControls;
  const closePresetConfirm = activeSessionDialogProps.onOpenChange;
  useEffect(() => {
    closePresetConfirm(false);
    setTerminateAllConfirm(false);
    setTerminateConfirm(null);
    setMcpModalOpen(false);
    setPendingLaunchAgent(null);
  }, [
    projectId,
    trackId,
    closePresetConfirm,
    setMcpModalOpen,
    setPendingLaunchAgent,
    setTerminateAllConfirm,
    setTerminateConfirm,
  ]);

  // ============================================
  // Pending Restart State Management
  // ============================================

  const [pendingRestartAgentIds, setPendingRestartAgentIds] = useState<Set<string>>(new Set());

  // Helper to add composite restart keys to pending set
  const markAgentsForRestart = useCallback((keys: string[]) => {
    setPendingRestartAgentIds((prev) => {
      const next = new Set(prev);
      keys.forEach((k) => next.add(k));
      return next;
    });
  }, []);

  const clearPendingRestarts = useCallback((agentIds: string[]) => {
    if (!agentIds.length) return;
    setPendingRestartAgentIds((prev) => {
      const next = new Set(prev);
      for (const id of agentIds) next.delete(restartKeyForMain(id));
      return next.size === prev.size ? prev : next;
    });
  }, []);

  const handleRestartSessionWithClear = useCallback(
    async (agentId: string) => {
      if (await handleRestartSession(agentId)) clearPendingRestarts([agentId]);
    },
    [handleRestartSession, clearPendingRestarts],
  );

  const handleTerminateSessionWithClear = useCallback(
    async (agentId: string, sessionId: string) => {
      if (await handleTerminateSession(agentId, sessionId)) clearPendingRestarts([agentId]);
    },
    [handleTerminateSession, clearPendingRestarts],
  );

  const handleTerminateAllAgentsWithClear = useCallback(async () => {
    const stoppedAgentIds = await handleTerminateAllAgents();
    clearPendingRestarts(stoppedAgentIds);
  }, [handleTerminateAllAgents, clearPendingRestarts]);

  // ============================================
  // Preset Query & Mutation
  // ============================================

  const mainProjectId = trackResolved && !trackId ? projectId : null;
  const { data: presetsData, isSuccess: presetsReady } = useQuery({
    ...projectPresetQueries.list(apiFetch, projectId),
    enabled: !!mainProjectId,
  });
  const presets = presetsData?.presets ?? EMPTY_PRESETS;
  const activePreset = presetsData?.activePreset ?? null;

  // Filter agents with valid profileIds for preset validation
  const agentsWithProfiles = useMemo(
    () =>
      queries.agents.filter(
        (a): a is typeof a & { profileId: string } => typeof a.profileId === 'string',
      ),
    [queries.agents],
  );

  // Fetch provider configs for all agent profiles (for preset validation)
  const { data: configsMap, isSuccess: configsReady } = useQuery({
    ...providerConfigQueries.byProfiles(
      apiFetch,
      projectId,
      agentsWithProfiles.map((agent) => agent.profileId),
    ),
    enabled: !!mainProjectId && agentsWithProfiles.length > 0,
  });

  const canChoosePreset =
    !!mainProjectId &&
    snapshotReady &&
    presetsReady &&
    (agentsWithProfiles.length === 0 || configsReady);
  const { validatedPresets, handleApplyPreset, applyingPreset } = usePresetApply({
    projectId: mainProjectId,
    apiFetch,
    presets: canChoosePreset ? presets : EMPTY_PRESETS,
    agentsWithProfiles,
    configsMap: agentsWithProfiles.length ? configsMap : EMPTY_CONFIGS,
    agents: queries.agents,
    agentPresence: queries.agentPresence,
    markAgentsForRestart,
    confirmIfActiveSessions,
  });

  // ============================================
  // Provider Config Switching
  // ============================================

  const { handleSwitchConfig, updatingConfigAgentIds } = useAgentConfigSwitch({
    apiFetch,
    projectId,
    agentPresence: queries.agentPresence,
    markAgentsForRestart,
  });

  // ── Agent admin actions (clone / delete / quick-add) ──
  const {
    pendingCloneAgent,
    setPendingCloneAgent,
    pendingCloneName,
    cloneTargetTeam,
    handleConfirmClone,
    cloningAgent,
    pendingDeleteAgent,
    setPendingDeleteAgent,
    pendingDeleteAgentId,
    pendingDeleteHasSession,
    handleConfirmDelete,
    deletingAgent,
    requestDisableAgent,
    pendingDisableAgent,
    cancelDisableAgent,
    handleConfirmDisable,
    disablingAgent,
    enableAgent,
    handleAddTeamAgent,
  } = useAgentAdminActions({
    apiFetch,
    projectId,
    agents: queries.agents,
    activeSessions: queries.activeSessions,
  });

  const [readSlideOverSessionId, setReadSlideOverSessionId] = useState<string | null>(null);
  /** The Sessions trigger, set when Read was chosen in the Sessions dialog. */
  const readFromSessionsRef = useRef<HTMLButtonElement | null>(null);
  const sessionsReopenedRef = useRef(false);
  const [launchTableDialogOpen, setLaunchTableDialogOpen] = useState(false);
  const [trackOverlayOpen, setTrackOverlayOpen] = useState(false);
  const [forkOverlayOpen, setForkOverlayOpen] = useState(false);
  const sessionsFlowOpen =
    forkOverlayOpen ||
    sessionsModalOpen ||
    sessionBarDialogOpen ||
    launchTableDialogOpen ||
    trackDialog.isOpen ||
    trackOverlayOpen ||
    sessionControls.terminateAllConfirm ||
    activeSessionDialogProps.open ||
    liveForkRequest !== null ||
    !!readSlideOverSessionId;
  useLowerTerminalWindows(sessionsFlowOpen);

  // ── Quick-edit team modal (domain hook) ──
  const quickEdit = useTeamQuickEdit({ projectId });

  // Socket handling - capture socketRef for ESC key interception
  const { socketRef } = useChatSocket({ projectId });

  // ============================================
  // Derived State
  // ============================================

  const { selectedAgent, inlineTerminalState, showInlineTerminal, inlineTerminalSessionId } =
    agentUiState;

  const selectedAgentPresence = selectedAgent ? queries.agentPresence[selectedAgent.id] : undefined;
  // Not configsMap: it turns a failed fetch into an empty list, which reads as "no config".
  const selectedAgentConfigs = useProfileConfigsForSwitch(selectedAgent?.profileId);
  const isSelectedAgentOnline = Boolean(
    selectedAgentPresence?.online && selectedAgentPresence.sessionId,
  );
  // Reads the tree that the session bar loads. With no live ID it pages and refetches nothing.
  const barSessionTree = useAgentSessionTree(
    isSelectedAgentOnline && inlineTerminalSessionId && selectedAgent ? selectedAgent.id : null,
    projectId ?? null,
    undefined,
    { refetchOnMount: false },
  );
  // Presence gives the live ID before the list of sessions loads. The binding can come then.
  useLiveSessionBindingRefresh(isSelectedAgentOnline ? inlineTerminalSessionId : null);

  useEffect(() => {
    setSessionsModalOpen(false);
  }, [inlineTerminalSessionId, isSelectedAgentOnline]);

  // The Fork confirmation belongs to one live session; it closes when the bar shows another
  // session or goes away, so its Escape guard and window lowering end with it.
  useEffect(() => {
    setLiveForkRequest(null);
  }, [projectId, trackId, selectedAgent?.id, inlineTerminalSessionId, isSelectedAgentOnline]);

  const inlineTerminalAgentName = inlineTerminalState
    ? (queries.agents.find((a) => a.id === inlineTerminalState.agentId)?.name ?? null)
    : null;
  const inlineTerminalAgentId = inlineTerminalState?.agentId ?? null;
  const inlineTerminalSession = inlineTerminalSessionId
    ? Array.isArray(queries.activeSessions)
      ? queries.activeSessions.find((session) => session.id === inlineTerminalSessionId)
      : undefined
    : undefined;
  const inlineTerminalSessionName = inlineTerminalSession?.name ?? null;
  const isInlineTerminalSessionRunning = queries.isSessionRunning(inlineTerminalSessionId);

  const isInlineSessionWindowOpen = useMemo(() => {
    if (!inlineTerminalSessionId) return false;
    return terminalWindows.some((w) => w.id === inlineTerminalSessionId && !w.minimized);
  }, [inlineTerminalSessionId, terminalWindows]);

  // Per-agent tab state for Terminal/Session toggle
  const [agentTabStates, setAgentTabStates] = useState<Record<string, InlineTerminalTab>>({});
  const inlineActiveTab: InlineTerminalTab =
    (inlineTerminalAgentId ? agentTabStates[inlineTerminalAgentId] : undefined) ?? 'terminal';

  const handleInlineTabChange = useCallback(
    (tab: InlineTerminalTab) => {
      if (!inlineTerminalAgentId) return;
      if (tab === 'terminal') inlineFocusSource.current = document.activeElement;
      setAgentTabStates((prev) => ({ ...prev, [inlineTerminalAgentId]: tab }));
    },
    [inlineTerminalAgentId],
  );

  // Session transcript metrics for the Session tab chip
  const sessionTranscript = useSessionTranscript(
    inlineTerminalSession ? inlineTerminalSessionId : null,
    {
      isSessionRunning: isInlineTerminalSessionRunning,
    },
  );

  // ── Manual buffered-time assignment ──

  const handleOpenAssignTime = useCallback(() => {
    const snapshot = agentTimeBufferSnapshot;
    if (!snapshot || !inlineTerminalAgentId || !agentTimeAdmitted) {
      return;
    }
    const item = snapshot.items.find((entry) => entry.agentId === inlineTerminalAgentId);
    if (!item || !snapshot.capturedAt || item.minutes < 1) {
      return;
    }
    const agentName =
      queries.agents.find((agent) => agent.id === inlineTerminalAgentId)?.name ??
      inlineTerminalAgentId;
    setAssignTimeTarget({
      agentId: item.agentId,
      agentName,
      capturedAt: snapshot.capturedAt,
      snapshotToken: item.snapshotToken,
      durationMs: item.durationMs,
      minutes: item.minutes,
      segmentCount: item.segmentCount,
      oldestActivityAt: item.oldestActivityAt,
      newestActivityAt: item.newestActivityAt,
    });
  }, [agentTimeAdmitted, agentTimeBufferSnapshot, inlineTerminalAgentId, queries.agents]);

  // Resolves after the dialog unmounts: its Radix focus restoration must not
  // override the success target. The trigger action may already be gone;
  // never focus a detached control — Terminal tab + inline terminal → the
  // terminal itself, otherwise the stable header root.
  const restorePostDialogFocus = useCallback(() => {
    window.setTimeout(() => {
      if (inlineActiveTab === 'terminal' && !isInlineSessionWindowOpen && mainTerminalHandle) {
        mainTerminalHandle.focus();
      } else {
        inlineHeaderRef.current?.focus();
      }
    }, 0);
  }, [inlineActiveTab, isInlineSessionWindowOpen, mainTerminalHandle]);

  const handleAssignTimeSuccess = useCallback(
    (target: AssignAgentTimeTarget, epic: { id: string; title: string }) => {
      setAssignTimeTarget(null);
      void queryClient.invalidateQueries({ queryKey: epicTimeQueryKeys.bufferRoot() });
      void queryClient.invalidateQueries({ queryKey: epicTimeQueryKeys.detailRoot() });
      void queryClient.invalidateQueries({ queryKey: epicTimeQueryKeys.batchRoot() });
      toast({
        title: 'Time logged',
        description: `Logged ${formatEpicTimeMinutes(target.minutes)} to ${epic.title}.`,
      });
      restorePostDialogFocus();
    },
    [queryClient, restorePostDialogFocus, toast],
  );

  // Reset discards the unlogged balance without an Epic: only the buffer
  // family changes (Epic-bound totals are untouched) and no time-logged
  // announcement fires — the closed dialog and refreshed markers are the
  // whole feedback.
  const handleResetTimeSuccess = useCallback(() => {
    setAssignTimeTarget(null);
    void queryClient.invalidateQueries({ queryKey: epicTimeQueryKeys.bufferRoot() });
    restorePostDialogFocus();
  }, [queryClient, restorePostDialogFocus]);

  const selectedInlineUnloggedMinutes = inlineTerminalAgentId
    ? (unloggedMinutesByAgentId[inlineTerminalAgentId] ?? 0)
    : 0;
  // Capability, not amount: declared whenever the main runtime is admitted so
  // the header menu keeps its checkbox even at zero or hidden amounts.
  const inlineUnloggedTime =
    agentTimeAdmitted && inlineTerminalAgentId
      ? {
          minutes: selectedInlineUnloggedMinutes,
          onAssign: handleOpenAssignTime,
        }
      : null;

  // ============================================
  // Handlers
  // ============================================

  const handleOpenHumanRelease = useCallback(
    (agentId: string) => {
      const pool = messagePools?.find((candidate) => candidate.agentId === agentId);
      if (!pool || pool.humanHeldMessageCount <= 0) return;
      setHumanReleaseTarget({
        agentId,
        agentName: pool.agentName,
        messageCount: pool.humanHeldMessageCount,
        holdReason: pool.holdReason,
        logPromptIds: pool.logPromptIds,
        hasDraft: pool.hasDraft,
        permissionMarks: pool.permissionMarks,
      });
    },
    [messagePools],
  );

  const handleConfirmHumanRelease = useCallback(() => {
    if (!humanReleaseTarget) return;
    void releaseHumanHeldMessages({
      agentId: humanReleaseTarget.agentId,
      ...(humanReleaseTarget.permissionMarks?.length && {
        permissionWarningShown: true,
        permissionMarks: humanReleaseTarget.permissionMarks,
      }),
      ...(humanReleaseTarget.hasDraft &&
        humanReleaseTarget.logPromptIds?.length && { draftWarningShown: true }),
      ...(humanReleaseTarget.logPromptIds && { logPromptIds: humanReleaseTarget.logPromptIds }),
      menuWarningShown: humanReleaseTarget.holdReason === 'terminal_menu' || undefined,
    })
      .then(() => {
        setHumanReleaseTarget(null);
        toast({
          title: 'Queued messages released',
          description: 'Delivery will begin after the terminal remains quiet for two seconds.',
        });
      })
      .catch((error: unknown) => {
        if (humanReleaseTarget.permissionMarks?.length || humanReleaseTarget.logPromptIds?.length)
          setHumanReleaseTarget(null);
        toast({
          title: 'Queued messages are still held',
          description: error instanceof Error ? error.message : 'Release failed.',
          variant: 'destructive',
        });
      });
  }, [humanReleaseTarget, releaseHumanHeldMessages, toast]);

  const handleForceDeliveryResult = useCallback(
    (result: ForceDeliveryResult, target: ForceDeliveryTarget) => {
      const resultMessages: Record<
        string,
        { title: string; description: string; variant?: 'destructive' }
      > = {
        delivered: {
          title: 'Messages sent',
          description: `${target.messageCount} message${target.messageCount === 1 ? '' : 's'} delivered to the terminal.`,
        },
        unconfirmed: {
          title: 'Delivery unconfirmed',
          description: 'Messages were pasted but terminal confirmation timed out.',
        },
        deferred: {
          title: 'Messages still queued',
          description: 'Input or context changed before delivery could start.',
        },
        failed: {
          title: 'Delivery failed',
          description: result.reason ?? 'An error occurred during delivery.',
          variant: 'destructive',
        },
      };
      toast(resultMessages[result.status] ?? resultMessages.failed);
    },
    [toast],
  );

  const handleForceDeliveryError = useCallback(
    (error: unknown) => {
      if (error instanceof ForceConflictError) {
        toast({
          title: 'Queue changed',
          description: 'Review and confirm again.',
        });
        return;
      }
      toast({
        title: 'Send now failed',
        description: error instanceof Error ? error.message : 'Request failed.',
        variant: 'destructive',
      });
    },
    [toast],
  );

  const forceDeliveryConfirm = useForceDeliveryConfirm({
    pools: messagePools,
    now: nowTick,
    forceDeferredDelivery,
    forcingAgentId,
    onResult: handleForceDeliveryResult,
    onError: handleForceDeliveryError,
  });
  const openForceDeliveryConfirm = forceDeliveryConfirm.open;

  const handleOpenForceDelivery = useCallback(
    (agentId: string) => {
      openForceDeliveryConfirm(messagePools?.find((p) => p.agentId === agentId));
    },
    [messagePools, openForceDeliveryConfirm],
  );

  const handleSelectMainAgent = useCallback(
    (agentId: string) => {
      inlineFocusSource.current = document.activeElement;
      if (agentId === inlineTerminalAgentId && inlineActiveTab === 'terminal') {
        mainTerminalHandle?.focus();
      }
      handleSelectAgent(agentId);
    },
    [handleSelectAgent, inlineTerminalAgentId, inlineActiveTab, mainTerminalHandle],
  );

  const canOpenMainCustomPrompts = Boolean(
    projectId &&
      showInlineTerminal &&
      inlineTerminalSessionId &&
      inlineActiveTab === 'terminal' &&
      !isInlineSessionWindowOpen &&
      mainTerminalHandle,
  );

  const customPromptTarget = useMemo<CustomPromptPickerTarget | null>(() => {
    if (
      projectId &&
      showInlineTerminal &&
      inlineTerminalSessionId &&
      inlineActiveTab === 'terminal' &&
      !isInlineSessionWindowOpen &&
      mainTerminalHandle
    ) {
      return {
        sessionId: inlineTerminalSessionId,
        projectId,
        fetchFn: apiFetch,
        terminalHandle: mainTerminalHandle,
      };
    }

    return null;
  }, [
    apiFetch,
    inlineActiveTab,
    inlineTerminalSessionId,
    isInlineSessionWindowOpen,
    mainTerminalHandle,
    projectId,
    showInlineTerminal,
  ]);

  useEffect(() => {
    if (customPromptPickerOpen && !customPromptTarget) {
      setCustomPromptPickerOpen(false);
    }
  }, [customPromptPickerOpen, customPromptTarget]);

  const handleOpenCustomPrompts = useCallback(() => {
    if (customPromptTarget) {
      setCustomPromptPickerOpen(true);
    }
  }, [customPromptTarget]);

  useInlineTerminalPromptShortcut(canOpenMainCustomPrompts, handleOpenCustomPrompts);

  const handleOpenTerminal = useCallback(
    (agentId: string) => {
      const presence = queries.agentPresence[agentId];
      if (!presence?.online || !presence.sessionId) return;

      const session = queries.activeSessions.find((s) => s.id === presence.sessionId);
      if (session) {
        openTerminalWindow(session, projectId);
      }
    },
    [queries.agentPresence, queries.activeSessions, openTerminalWindow, projectId],
  );

  const handleVerifyMcp = useCallback(async (): Promise<boolean> => {
    queryClient.invalidateQueries({ queryKey: ['preflight'] });
    const result = await refetchPreflight();
    const data = result.data as
      | { providers?: Array<{ id: string; mcpStatus: string }> }
      | undefined;
    if (!sessionControls.pendingLaunchAgent || !data?.providers) return false;
    const providerCheck = data.providers.find(
      (p) => p.id === sessionControls.pendingLaunchAgent!.providerId,
    );
    return providerCheck?.mcpStatus === 'pass';
  }, [queryClient, refetchPreflight, sessionControls.pendingLaunchAgent]);

  // ESC key interception for terminal sessions
  useEffect(() => {
    const handleGlobalEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isTerminalControl(e.target)) return;
      if (customPromptPickerOpen || sessionsFlowOpen || terminalBlockedByDialog()) return;

      let targetSessionId: string | null = null;
      // Escape claims the terminal before its input. A claim from a terminal that this window
      // does not show (the Session tab hides it) gives the PTY that hidden view's last grid.
      const inlineTerminalVisible = inlineActiveTab === 'terminal' || isInlineSessionWindowOpen;
      const terminal =
        e.target instanceof Element && e.target.closest<HTMLElement>('[data-terminal-session]');
      if (terminal && terminal.dataset.terminalSession) {
        targetSessionId = terminal.dataset.terminalSession;
      } else if (showInlineTerminal && inlineTerminalSessionId && inlineTerminalVisible) {
        targetSessionId = inlineTerminalSessionId;
      } else if (focusedWindowId) {
        targetSessionId = focusedWindowId;
      }

      if (targetSessionId && socketRef.current?.connected) {
        e.preventDefault();
        e.stopPropagation();
        // Claim authority before sending input — focusedWindowId is UI-only state
        // and does not trigger terminal:focus. claimAuthority is idempotent.
        socketRef.current.emit('terminal:focus', { sessionId: targetSessionId });
        socketRef.current.emit('terminal:input', {
          sessionId: targetSessionId,
          data: '\x1b',
        });
      }
    };

    document.addEventListener('keydown', handleGlobalEscape, { capture: true });
    return () => document.removeEventListener('keydown', handleGlobalEscape, { capture: true });
  }, [
    customPromptPickerOpen,
    sessionsFlowOpen,
    showInlineTerminal,
    inlineTerminalSessionId,
    inlineActiveTab,
    isInlineSessionWindowOpen,
    focusedWindowId,
    socketRef,
  ]);

  // ============================================
  // Render CTAs
  // ============================================

  const shouldShowDirectLaunchCta = Boolean(
    queries.presenceReady && selectedAgent && !isSelectedAgentOnline,
  );
  const launchingSelectedAgent =
    selectedAgent && sessionControls.launchingAgentIds[selectedAgent.id];

  const directLaunchCta =
    shouldShowDirectLaunchCta && selectedAgent ? (
      <div className="space-y-0">
        <div className="flex items-center justify-between gap-4 rounded-lg border border-dashed border-border bg-muted/40 p-4">
          <div>
            <p className="text-sm font-semibold text-foreground">Agent is not active.</p>
            <p className="text-xs text-muted-foreground">
              Launch a session to open this agent&apos;s terminal.
            </p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => sessionControls.handleLaunchSession(selectedAgent.id)}
              disabled={launchingSelectedAgent || !hasSelectedProject}
            >
              {launchingSelectedAgent ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Launching…
                </>
              ) : (
                'Launch Session'
              )}
            </Button>
            {projectId && !trackId && selectedAgent.isProjectOwner && (
              <Button type="button" size="sm" variant="outline" onClick={openCreateTrack}>
                Create track
              </Button>
            )}
          </div>
        </div>
        {projectId && (
          <PreviousSessionsTable
            key={`${projectId}:${selectedAgent.id}`}
            agentId={selectedAgent.id}
            agentName={selectedAgent.name}
            projectId={projectId}
            onRead={setReadSlideOverSessionId}
            onRestore={(sessionId, switchToProviderConfigId) =>
              sessionControls.handleRestoreSession(
                sessionId,
                selectedAgent.id,
                undefined,
                switchToProviderConfigId,
              )
            }
            onStartFromHere={(sessionId, availability) =>
              sessionControls.handleStartFromSavePoint(sessionId, selectedAgent.id, availability)
            }
            onRollback={(sessionId, savePointId, keepCurrent, savePointLabel) =>
              void sessionControls.handleRollbackSession(
                sessionId,
                savePointId,
                selectedAgent.id,
                keepCurrent,
                undefined,
                savePointLabel,
              )
            }
            currentProviderName={selectedAgent.providerConfig?.providerName ?? null}
            providerConfigs={selectedAgentConfigs}
            restoringSessionIds={sessionControls.restoringSessionIds}
            forkingSessionIds={sessionControls.forkingSessionIds}
            rollingBackSessionIds={sessionControls.rollingBackSessionIds}
            onDialogOpenChange={setLaunchTableDialogOpen}
          />
        )}
      </div>
    ) : null;

  // ============================================
  // ChatSidebar prop bundles (memoized for referential stability)
  // ============================================

  const trackPicker = useMemo(
    () => ({
      tracks,
      tracksError,
      mainProjectId,
      moreActionsRef,
      returnToActions,
      trackId: trackId ?? 'main',
      onSelect: selectTrack,
      onCreate: openCreateTrack,
    }),
    [tracks, tracksError, trackId, mainProjectId, returnToActions, selectTrack, openCreateTrack],
  );
  const sidebarData = useMemo<ChatSidebarData>(
    () => ({
      projectId,
      trackPicker,
      trackOwnerAgentId: ownerAgentId,
      onTrackOverlayOpenChange: setTrackOverlayOpen,
      agents: queries.agents,
      guests: queries.guests,
      agentPresence: queries.agentPresence,
      presenceReady: queries.presenceReady,
      hasPresenceSnapshot: queries.hasPresenceSnapshot,
      onlineCount: sessionControls.onlineCount,
      agentsLoading: queries.agentsLoading,
      agentsError: queries.agentsError,
      selectedAgentId: agentUiState.selectedAgentId,
      hasSelectedProject,
      getProviderForAgent: queries.getProviderForAgent,
      validatedPresets,
      activePreset,
      projectProfiles: queries.profiles,
      humanHeldMessageCounts,
      humanHeldReleaseEligibleAgentIds,
      forceEligibleAgentIds,
      holdReasonLabels,
      unloggedTimeMinutes: unloggedMinutesByAgentId,
    }),
    [
      projectId,
      trackPicker,
      ownerAgentId,
      queries.agents,
      queries.guests,
      queries.agentPresence,
      queries.presenceReady,
      queries.hasPresenceSnapshot,
      sessionControls.onlineCount,
      queries.agentsLoading,
      queries.agentsError,
      agentUiState.selectedAgentId,
      hasSelectedProject,
      queries.getProviderForAgent,
      validatedPresets,
      activePreset,
      queries.profiles,
      humanHeldMessageCounts,
      humanHeldReleaseEligibleAgentIds,
      forceEligibleAgentIds,
      holdReasonLabels,
      unloggedMinutesByAgentId,
    ],
  );

  const sidebarSessionController = useMemo<ChatSidebarSessionController>(
    () => ({
      launchingAgentIds: sessionControls.launchingAgentIds,
      restartingAgentId: sessionControls.restartingAgentId,
      terminatingAll: sessionControls.terminatingAll,
      onSelectAgent: handleSelectMainAgent,
      onTerminateAllConfirm: () => setTerminateAllConfirm(true),
      onLaunchSession: sessionControls.handleLaunchSession,
      onRestartSession: handleRestartSessionWithClear,
      onTerminateConfirm: (agentId, sessionId) => setTerminateConfirm({ agentId, sessionId }),
      onReleaseHeldMessages: handleOpenHumanRelease,
      onForceDelivery: handleOpenForceDelivery,
      forcingAgentId,
      releasingHeldAgentId: releasingAgentId,
      pendingRestartAgentIds,
      onApplyPreset: handleApplyPreset,
      applyingPreset,
      onSwitchConfig: handleSwitchConfig,
      updatingConfigAgentIds,
    }),
    [
      sessionControls.launchingAgentIds,
      sessionControls.restartingAgentId,
      sessionControls.terminatingAll,
      handleSelectMainAgent,
      setTerminateAllConfirm,
      sessionControls.handleLaunchSession,
      handleRestartSessionWithClear,
      setTerminateConfirm,
      handleOpenHumanRelease,
      handleOpenForceDelivery,
      releasingAgentId,
      forcingAgentId,
      pendingRestartAgentIds,
      handleApplyPreset,
      applyingPreset,
      handleSwitchConfig,
      updatingConfigAgentIds,
    ],
  );

  const sidebarAdminActions = useMemo<ChatSidebarAdminActions>(
    () => ({
      onCloneAgent: (agent, ctx) =>
        setPendingCloneAgent({
          agent,
          teamId: ctx?.teamId,
          teamName: ctx?.teamName,
          isTeamLead: ctx?.isTeamLead,
        }),
      onDeleteAgent: setPendingDeleteAgent,
      onDisableAgent: requestDisableAgent,
      onEnableAgent: enableAgent,
      pendingDeleteAgentId,
      onAddTeamAgent: handleAddTeamAgent,
      onEditTeam: quickEdit.openEditTeam,
    }),
    [
      setPendingCloneAgent,
      setPendingDeleteAgent,
      requestDisableAgent,
      enableAgent,
      pendingDeleteAgentId,
      handleAddTeamAgent,
      quickEdit.openEditTeam,
    ],
  );

  // ============================================
  // Early Returns
  // ============================================

  if (projectsLoading || restoringTrack) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <div className="flex items-center gap-2">
          <Loader2 className="h-6 w-6 animate-spin" />
          <span>{projectsLoading ? 'Loading projects…' : 'Loading track…'}</span>
        </div>
      </div>
    );
  }

  if (!hasSelectedProject) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-center text-muted-foreground">
        <AlertCircle className="mb-4 h-12 w-12" />
        <h2 className="text-xl font-semibold text-foreground">Select a project to open Chat</h2>
        <p className="mt-2 max-w-md">
          Use the project selector in the header to choose a project and open an agent terminal.
        </p>
      </div>
    );
  }

  function renderConsoleContent(): React.ReactNode {
    if (!selectedAgent) {
      return (
        <div className="flex flex-1 items-center justify-center text-center">
          <div>
            <TerminalIcon className="mx-auto mb-4 h-16 w-16 text-muted-foreground" />
            <h2 className="text-xl font-semibold">No agent selected</h2>
            <p className="text-muted-foreground">Select an agent to open its terminal.</p>
          </div>
        </div>
      );
    }

    if (isSelectedAgentOnline && inlineTerminalSessionId) {
      const { id: agentId } = selectedAgent;
      const pendingAction =
        sessionControls.restartingAgentId === agentId
          ? 'restart'
          : sessionControls.launchingAgentIds[agentId]
            ? 'stop'
            : sessionControls.forkingSessionIds[inlineTerminalSessionId]
              ? 'fork'
              : null;
      const otherActionPending =
        (pendingAction !== null && pendingAction !== 'fork') ||
        sessionControls.savingSessionIds[inlineTerminalSessionId] ||
        sessionControls.rollingBackSessionIds[inlineTerminalSessionId];
      const savePoints = barSessionTree.savePoints;
      const liveNode = barSessionTree.byId.get(inlineTerminalSessionId)?.node;
      const currentProviderName = selectedAgent.providerConfig?.providerName;
      let forkDisabledReason: string | undefined;
      if (otherActionPending) {
        forkDisabledReason = 'Wait until the current action completes.';
      } else if (
        liveNode &&
        currentProviderName &&
        sessionProviderMismatch(liveNode, currentProviderName)
      ) {
        forkDisabledReason = providerMismatchReason(
          liveNode,
          currentProviderName,
          selectedAgent.name,
        );
      } else if (savePoints?.available === false) {
        forkDisabledReason = savePointsUnavailableReason(savePoints.reason);
      } else if (selectedAgentPresence?.activityState === 'busy') {
        forkDisabledReason = 'Wait until the agent completes its turn.';
      } else if (liveNode?.agentId && liveNode.agentId !== agentId) {
        forkDisabledReason = 'Restore to this agent first.';
      } else if (!liveNode || !liveNode.providerSessionId || !liveNode.transcriptAvailable) {
        forkDisabledReason = 'Send a message first so there is a conversation to fork.';
      }
      const fork = showSavePointControls(savePoints)
        ? {
            disabledReason: forkDisabledReason,
            onFork: (trigger?: HTMLButtonElement | null) => {
              forkTrigger.current = trigger ?? null;
              setLiveForkRequest({ agentId, sessionId: inlineTerminalSessionId });
            },
          }
        : undefined;
      return (
        <div className="flex flex-1 min-h-0 flex-col">
          <div
            className={cn(
              'flex h-full flex-col overflow-hidden rounded-xl border border-border bg-terminal text-terminal-foreground shadow-sm',
              foregroundInlineId === inlineTerminalSessionId && 'relative z-[41]',
            )}
          >
            <InlineTerminalHeader
              floating={isInlineSessionWindowOpen}
              agentName={inlineTerminalAgentName}
              showChatToggle={false}
              onOpenWindow={
                inlineTerminalAgentId ? () => handleOpenTerminal(inlineTerminalAgentId) : undefined
              }
              onOpenPrompts={canOpenMainCustomPrompts ? handleOpenCustomPrompts : undefined}
              activeTab={inlineActiveTab}
              onTabChange={handleInlineTabChange}
              hasTranscript={Boolean(inlineTerminalSession)}
              sessionId={inlineTerminalSessionId}
              sessionName={inlineTerminalSessionName}
              projectId={projectId}
              unloggedTime={inlineUnloggedTime}
              headerRef={inlineHeaderRef}
              sessionChip={
                sessionTranscript.metrics
                  ? {
                      metrics: sessionTranscript.metrics,
                      activeTab: inlineActiveTab,
                      onSwitchToSession: () => handleInlineTabChange('session'),
                    }
                  : undefined
              }
            />
            <InlineTerminalPanel
              agentId={inlineTerminalAgentId}
              projectId={projectId}
              sessionId={inlineTerminalSessionId}
              agentName={inlineTerminalAgentName}
              isWindowOpen={isInlineSessionWindowOpen}
              activeTab={inlineActiveTab}
              sessionContent={
                <SessionViewerPanel
                  sessionId={inlineTerminalSessionId}
                  metrics={sessionTranscript.metrics}
                  isLive={isInlineTerminalSessionRunning ?? sessionTranscript.isLive}
                />
              }
              focusSource={inlineFocusSource}
              terminalRef={setMainTerminalHandle}
            />
            <SessionBar
              left={
                <>
                  {projectId && (
                    <SessionSwitcher
                      key={`${projectId}:${agentId}`}
                      agentId={agentId}
                      agentName={selectedAgent.name}
                      projectId={projectId}
                      liveSessionId={inlineTerminalSessionId}
                      liveSessionName={inlineTerminalSessionName}
                      activityState={selectedAgentPresence?.activityState}
                      currentProviderName={currentProviderName}
                      providerConfigs={selectedAgentConfigs}
                      controls={sessionControls}
                      open={sessionsModalOpen}
                      onOpenChange={setSessionsModalOpen}
                      onRead={(id, sessionsTrigger) => {
                        readFromSessionsRef.current = sessionsTrigger;
                        setReadSlideOverSessionId(id);
                      }}
                      onDialogOpenChange={setSessionBarDialogOpen}
                    />
                  )}
                  {fork &&
                    (projectId &&
                    !trackId &&
                    trackResolved &&
                    selectedAgentPresence?.sessionId === inlineTerminalSessionId ? (
                      <MainForkMenu
                        key={JSON.stringify([projectId, agentId, inlineTerminalSessionId])}
                        source={{
                          projectId,
                          expectedAgentId: agentId,
                          sourceSessionId: inlineTerminalSessionId,
                        }}
                        {...fork}
                        pending={pendingAction !== null}
                        onOverlayChange={setForkOverlayOpen}
                        onTrackFork={sessionControls.handleTrackFork}
                        onDestination={(destination, copy) => {
                          startTransition(() => {
                            selectTrack(destination);
                            handleSelectAgent(copy);
                          });
                        }}
                      />
                    ) : (
                      <SessionForkAction
                        pendingAction={pendingAction}
                        disabledReason={fork.disabledReason}
                        onFork={() => fork.onFork()}
                      />
                    ))}
                </>
              }
            >
              <SessionBarActions
                pendingAction={pendingAction}
                onRestart={() => void handleRestartSessionWithClear(agentId)}
                onStop={() =>
                  sidebarSessionController.onTerminateConfirm(agentId, inlineTerminalSessionId)
                }
              />
            </SessionBar>
            <ConfirmDialog
              open={liveForkRequest !== null}
              onOpenChange={(open) => {
                if (!open) setLiveForkRequest(null);
              }}
              onConfirm={() => {
                if (!liveForkRequest) return;
                const { agentId: forkAgentId, sessionId } = liveForkRequest;
                void sessionControls.handleStartFromSavePoint(
                  sessionId,
                  forkAgentId,
                  savePoints,
                  sessionId,
                );
              }}
              onCloseAutoFocus={(event) => {
                if (forkTrigger.current) {
                  event.preventDefault();
                  if (forkTrigger.current.isConnected) forkTrigger.current.focus();
                }
              }}
              confirmDisabled={!fork || !!forkDisabledReason || !!pendingAction}
              title="Fork current session?"
              description="The current session stops and stays in the list. A new session starts with a copy of this conversation."
              confirmText="Fork"
            />
          </div>
        </div>
      );
    }

    return (
      <div
        className="flex flex-1 items-start justify-center overflow-y-auto p-6"
        aria-live="polite"
      >
        <div className="w-full max-w-4xl">
          {directLaunchCta ?? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading session state…
            </div>
          )}
        </div>
      </div>
    );
  }

  // ============================================
  // Main Render
  // ============================================

  return (
    <div
      className="flex h-full gap-4"
      onBlurCapture={() => {
        inlineFocusSource.current = null;
      }}
    >
      {/* Left Sidebar */}
      <ChatSidebar
        data={sidebarData}
        sessionController={sidebarSessionController}
        adminActions={sidebarAdminActions}
      />

      {/* Right Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">{renderConsoleContent()}</div>

      {projectId && (
        <CreateTrackDialog
          key={projectId}
          projectId={projectId}
          trackId={trackId}
          dialog={trackDialog}
          onSelect={selectTrack}
        />
      )}
      <SessionLifecycleModals
        terminateConfirm={sessionControls.terminateConfirm}
        setTerminateConfirm={setTerminateConfirm}
        terminateAllConfirm={sessionControls.terminateAllConfirm}
        onStopCloseAutoFocus={returnToActions}
        setTerminateAllConfirm={setTerminateAllConfirm}
        mcpModalOpen={sessionControls.mcpModalOpen}
        setMcpModalOpen={sessionControls.setMcpModalOpen}
        onlineCount={sessionControls.onlineCount}
        pendingLaunchAgent={sessionControls.pendingLaunchAgent}
        setPendingLaunchAgent={sessionControls.setPendingLaunchAgent}
        projectRootPath={selectedTrack?.checkoutPath ?? selectedProject?.rootPath}
        projectName={selectedProject?.name}
        trackName={selectedTrack?.name}
        mcpEndpoint={pendingLaunchAgent?.mcpEndpoint}
        hasSelectedProject={hasSelectedProject}
        onTerminateSession={handleTerminateSessionWithClear}
        onTerminateAllAgents={handleTerminateAllAgentsWithClear}
        onMcpConfigured={sessionControls.handleMcpConfigured}
        onVerifyMcp={handleVerifyMcp}
        launchingAgentIds={sessionControls.launchingAgentIds}
        terminatingAll={sessionControls.terminatingAll}
      />

      {/* Clone agent confirmation */}
      <Dialog
        open={!!pendingCloneAgent}
        onOpenChange={(open) => {
          if (!open) setPendingCloneAgent(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clone agent</DialogTitle>
            <DialogDescription>
              {cloneTargetTeam ? (
                <>
                  A copy of &ldquo;{pendingCloneAgent?.agent.name}&rdquo; will be created as &ldquo;
                  {pendingCloneName}&rdquo; in team &ldquo;{cloneTargetTeam.teamName}&rdquo;.
                  Continue?
                </>
              ) : (
                <>
                  A fresh copy of &ldquo;{pendingCloneAgent?.agent.name}&rdquo; will be created as
                  &ldquo;{pendingCloneName}&rdquo;. It won&apos;t belong to any team. Continue?
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingCloneAgent(null)}>
              Cancel
            </Button>
            <Button onClick={handleConfirmClone} disabled={cloningAgent}>
              {cloningAgent ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Cloning...
                </>
              ) : (
                'Clone'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete agent confirmation */}
      <Dialog
        open={!!pendingDeleteAgent}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteAgent(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete agent</DialogTitle>
            <DialogDescription>
              {pendingDeleteHasSession
                ? `"${pendingDeleteAgent?.name}" has an active session. Confirming will stop the session and then permanently delete the agent. Continue?`
                : `Delete "${pendingDeleteAgent?.name}" from this team? This permanently removes the agent.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingDeleteAgent(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleConfirmDelete} disabled={deletingAgent}>
              {deletingAgent ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                'Delete'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Disable agent confirmation (shown unless the agent is known to be offline) */}
      <Dialog
        open={!!pendingDisableAgent}
        onOpenChange={(open) => {
          if (!open) cancelDisableAgent();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disable agent</DialogTitle>
            <DialogDescription>
              {`Disabling "${pendingDisableAgent?.name}" stops its running session, if it has one. Epics assigned to the agent stay assigned and wait until the agent is enabled.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={cancelDisableAgent}>
              Cancel
            </Button>
            <Button onClick={handleConfirmDisable} disabled={disablingAgent}>
              {disablingAgent ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Disabling...
                </>
              ) : (
                'Disable'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quick-edit team */}
      <Dialog
        open={!!quickEdit.quickEditTeam}
        onOpenChange={(open) => {
          if (!open) quickEdit.closeEditTeam();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit team &quot;{quickEdit.quickEditTeam?.teamName}&quot;</DialogTitle>
            <DialogDescription>Adjust team capacity settings.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 py-2">
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label>Max team members</Label>
                <span className="text-xs text-muted-foreground">{quickEdit.maxMembers}</span>
              </div>
              <Slider
                min={2}
                max={10}
                step={1}
                value={[quickEdit.maxMembers]}
                onValueChange={([v]) => {
                  quickEdit.setMaxMembers(v);
                  if (quickEdit.maxConcurrentTasks > v) {
                    quickEdit.setMaxConcurrentTasks(v);
                  }
                }}
              />
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label>Max concurrent tasks</Label>
                <span className="text-xs text-muted-foreground">
                  {quickEdit.maxConcurrentTasks}
                </span>
              </div>
              <Slider
                min={1}
                max={quickEdit.maxMembers}
                step={1}
                value={[quickEdit.maxConcurrentTasks]}
                onValueChange={([v]) => quickEdit.setMaxConcurrentTasks(v)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="qe-allow-lead-create"
                  checked={quickEdit.allowTeamLeadCreateAgents}
                  onCheckedChange={(checked) =>
                    quickEdit.setAllowTeamLeadCreateAgents(checked === true)
                  }
                />
                <Label htmlFor="qe-allow-lead-create" className="text-sm font-normal">
                  Allow team lead to autonomously create team agents
                </Label>
              </div>
              <p className="text-xs text-muted-foreground pl-6">
                Controls only the autonomous AI agent. Humans can always add agents via the chat
                sidebar.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => quickEdit.closeEditTeam()}>
              Cancel
            </Button>
            <Button onClick={() => quickEdit.submit()} disabled={quickEdit.isPending}>
              {quickEdit.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                'Save'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SessionReadSlideOver
        sessionId={readSlideOverSessionId}
        isSessionRunning={queries.isSessionRunning(readSlideOverSessionId)}
        onClose={() => {
          const sessionsTrigger = readFromSessionsRef.current;
          readFromSessionsRef.current = null;
          setReadSlideOverSessionId(null);
          // Back to the Sessions dialog the transcript was opened from, while its bar still shows.
          if (sessionsTrigger?.isConnected) {
            sessionsReopenedRef.current = true;
            setSessionsModalOpen(true);
          }
        }}
        onCloseAutoFocus={(event) => {
          // The reopened Sessions dialog keeps the focus it took.
          if (!sessionsReopenedRef.current) return;
          sessionsReopenedRef.current = false;
          event.preventDefault();
        }}
      />
      <AssignAgentTimeDialog
        open={assignTimeTarget !== null}
        projectId={projectId}
        target={assignTimeTarget}
        onCancel={() => setAssignTimeTarget(null)}
        onSuccess={handleAssignTimeSuccess}
        onReset={handleResetTimeSuccess}
      />
      {customPromptTarget && (
        <CustomPromptPicker
          open={customPromptPickerOpen}
          target={customPromptTarget}
          onOpenChange={setCustomPromptPickerOpen}
        />
      )}
      <ConfirmDialog
        open={humanReleaseTarget !== null}
        onOpenChange={(open) => {
          if (!open && releasingAgentId === null) setHumanReleaseTarget(null);
        }}
        onConfirm={handleConfirmHumanRelease}
        title="Release queued messages, my draft is clear"
        description={describeHumanRelease(humanReleaseTarget)}
        confirmText="Yes"
        cancelText="No"
        loading={releasingAgentId === humanReleaseTarget?.agentId}
      />
      <ConfirmDialog {...forceDeliveryConfirm.dialogProps} />
      <ConfirmDialog
        {...activeSessionDialogProps}
        wrapText
        onKeyDown={dismissOnEscape(activeSessionDialogProps.onOpenChange)}
        confirmDisabled={!canChoosePreset || applyingPreset}
        onCloseAutoFocus={returnToActions}
      />
    </div>
  );
}
