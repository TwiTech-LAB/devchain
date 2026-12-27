import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Terminal, type TerminalHandle } from '@/ui/components/Terminal';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { useToast } from '@/ui/hooks/use-toast';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { TERMINAL_SESSIONS_QUERY_KEY } from '@/ui/components/terminal-dock/TerminalDock';
import {
  type ActiveSession,
  fetchAgentSummary,
  fetchActiveSessions,
  formatSessionAgentLabel,
  fetchEpicSummary,
  fetchProfileSummary,
  fetchProjectSummary,
  fetchProviderSummary,
  renameSession,
  terminateSession,
} from '@/ui/lib/sessions';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { trackQueries } from '@/ui/lib/tracks';
import { getProviderIconDataUri } from '@/ui/lib/providers';
import {
  useTerminalWindows,
  type TerminalWindowDetail,
  type TerminalWindowMenuItem,
} from './TerminalWindowsContext';

function shortSessionId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

interface TerminalSessionWindowContentProps {
  session: ActiveSession;
  windowId?: string;
  onRequestClose: () => void;
}

export function TerminalSessionWindowContent({
  session,
  windowId = session.id,
  onRequestClose,
}: TerminalSessionWindowContentProps) {
  const handleRef = useRef<TerminalHandle | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { selectedProjectId } = useSelectedProject();
  const { updateWindowMeta, setWindowHandle, focusedWindowId } = useTerminalWindows();
  const focused = useRef(false);
  focused.current = focusedWindowId === windowId;
  const canAutoFocus = useCallback(() => focused.current, []);
  const apiFetch = useFetchFactory();
  const [confirmTerminate, setConfirmTerminate] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftName, setDraftName] = useState(session.name ?? '');
  const closingRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const terminalSessionsQueryKey = useMemo(
    () => [...TERMINAL_SESSIONS_QUERY_KEY, selectedProjectId ?? 'all'] as const,
    [selectedProjectId],
  );

  // Local display name — source-of-truth for this window's rename UX.
  // Cache is a sync channel for cross-surface updates, not the primary source.
  // Remediation: R4 (epic 5b9c46e1) — local state avoids inserting into the
  // dock cache which would create phantom entries.
  const [windowName, setWindowName] = useState<string | null>(session.name ?? null);

  const { data: cachedSessionName } = useQuery({
    queryKey: terminalSessionsQueryKey,
    queryFn: () => fetchActiveSessions(selectedProjectId ?? undefined, apiFetch),
    select: (data): string | null => {
      const found = data.find((s) => s.id === session.id);
      return found?.name ?? null;
    },
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // Intentionally omit windowName from deps to avoid sync loops.
  useEffect(() => {
    if (cachedSessionName != null && cachedSessionName !== windowName) {
      setWindowName(cachedSessionName);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only cache changes should sync the name; local renames must not be overwritten.
  }, [cachedSessionName]);

  const { data: epic } = useQuery({
    queryKey: ['terminal-window', 'epic', session.epicId],
    queryFn: () => fetchEpicSummary(session.epicId!, apiFetch),
    enabled: Boolean(session.epicId),
    staleTime: 2 * 60 * 1000, // 2 minutes - epic titles can change
    gcTime: 5 * 60 * 1000,
  });

  const { data: agent } = useQuery({
    queryKey: ['terminal-window', 'agent', session.agentId],
    queryFn: () => fetchAgentSummary(session.agentId!, apiFetch),
    enabled: Boolean(session.agentId),
    staleTime: 5 * 60 * 1000, // 5 minutes - agent data rarely changes
    gcTime: 10 * 60 * 1000,
  });

  const { data: tracks } = useQuery(
    trackQueries.list(apiFetch, agent?.trackId ? agent.projectId : null),
  );
  const trackName = tracks?.find(({ id }) => id === agent?.trackId)?.name;

  // Profile and provider queries only run when agent.providerName is not available (fallback for older servers)
  const needsProviderFetch = Boolean(agent?.profileId && !agent?.providerName);
  const { data: profile } = useQuery({
    queryKey: ['terminal-window', 'profile', agent?.profileId],
    queryFn: () => fetchProfileSummary(agent!.profileId, apiFetch),
    enabled: needsProviderFetch,
    staleTime: 10 * 60 * 1000, // 10 minutes - profiles rarely change
    gcTime: 30 * 60 * 1000,
  });

  const { data: provider } = useQuery({
    queryKey: ['terminal-window', 'provider', profile?.providerId],
    queryFn: () => fetchProviderSummary(profile!.providerId, apiFetch),
    enabled: Boolean(profile?.providerId && !agent?.providerName),
    staleTime: 60 * 60 * 1000, // 1 hour - providers almost never change
    gcTime: 24 * 60 * 60 * 1000, // 24 hours
  });

  // Use providerName from agent (enriched) or fallback to provider chain
  const resolvedProviderName = agent?.providerName ?? provider?.name;

  const { data: project } = useQuery({
    queryKey: ['terminal-window', 'project', epic?.projectId],
    queryFn: () => fetchProjectSummary(epic!.projectId, apiFetch),
    enabled: Boolean(epic?.projectId),
    staleTime: 10 * 60 * 1000, // 10 minutes - project names rarely change
    gcTime: 30 * 60 * 1000,
  });

  const handleCopyTmux = useCallback(async () => {
    if (!session.tmuxSessionId) {
      toast({
        title: 'No tmux session id',
        description: 'This session has not published a tmux id yet.',
        variant: 'destructive',
      });
      return;
    }

    try {
      await navigator.clipboard.writeText(session.tmuxSessionId);
      toast({
        title: 'Copied tmux id',
        description: `${session.tmuxSessionId} copied to clipboard.`,
      });
    } catch (error) {
      toast({
        title: 'Copy failed',
        description:
          error instanceof Error
            ? error.message
            : 'Clipboard access is unavailable in this context.',
        variant: 'destructive',
      });
    }
  }, [session.tmuxSessionId, toast]);

  const handleCopyTmuxCommand = useCallback(async () => {
    if (!session.tmuxSessionId) {
      toast({
        title: 'No tmux session id',
        description: 'This session has not published a tmux id yet.',
        variant: 'destructive',
      });
      return;
    }

    try {
      const command = `tmux a -t ${session.tmuxSessionId}`;
      await navigator.clipboard.writeText(command);
      toast({
        title: 'Copied tmux command',
        description: `${command} copied to clipboard.`,
      });
    } catch (error) {
      toast({
        title: 'Copy failed',
        description:
          error instanceof Error
            ? error.message
            : 'Clipboard access is unavailable in this context.',
        variant: 'destructive',
      });
    }
  }, [session.tmuxSessionId, toast]);

  const displayName = windowName ?? shortSessionId(session.id);

  const handleCopySessionId = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(session.id);
      toast({ description: 'Session ID copied.' });
    } catch {
      toast({ title: 'Copy failed', variant: 'destructive' });
    }
  }, [session.id, toast]);

  const handleRenameSubmit = useCallback(
    (value: string) => {
      const trimmed = value.trim() || null;
      setIsRenaming(false);

      const previousName = windowName;
      if (trimmed === previousName) return;

      setWindowName(trimmed);

      const queryKey = terminalSessionsQueryKey;
      queryClient.setQueryData<ActiveSession[]>(queryKey, (old) => {
        if (!old) return old;
        return old.map((s) => (s.id === session.id ? { ...s, name: trimmed } : s));
      });

      renameSession(session.id, selectedProjectId ?? '', trimmed, apiFetch).catch((err) => {
        setWindowName(previousName);
        queryClient.setQueryData<ActiveSession[]>(queryKey, (old) => {
          if (!old) return old;
          return old.map((s) => (s.id === session.id ? { ...s, name: previousName } : s));
        });
        toast({
          title: 'Rename failed',
          description: err instanceof Error ? err.message : 'Could not rename session.',
          variant: 'destructive',
        });
      });
    },
    [
      windowName,
      terminalSessionsQueryKey,
      queryClient,
      session.id,
      selectedProjectId,
      apiFetch,
      toast,
    ],
  );

  const handleRenameKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        handleRenameSubmit(draftName);
      } else if (e.key === 'Escape') {
        setIsRenaming(false);
        setDraftName(windowName ?? '');
      }
    },
    [draftName, handleRenameSubmit, windowName],
  );

  useEffect(() => {
    if (isRenaming && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [isRenaming]);

  const terminateMutation = useMutation({
    mutationFn: async () => {
      await terminateSession(session.id, apiFetch);
      await queryClient.invalidateQueries({ queryKey: terminalSessionsQueryKey });
    },
    onSuccess: () => {
      toast({
        title: 'Session terminated',
        description: `Session ${displayName} has been terminated.`,
      });
      if (!closingRef.current) {
        closingRef.current = true;
        onRequestClose();
      }
    },
    onError: (error: unknown) => {
      toast({
        title: 'Terminate failed',
        description:
          error instanceof Error ? error.message : 'Unable to terminate the session right now.',
        variant: 'destructive',
      });
    },
    onSettled: () => {
      setConfirmTerminate(false);
    },
  });

  const requestTerminate = useCallback(() => setConfirmTerminate(true), []);

  const providerIconUri = useMemo(
    () => getProviderIconDataUri(resolvedProviderName),
    [resolvedProviderName],
  );

  const details = useMemo(
    () =>
      [
        {
          label: 'Session',
          value: displayName,
          title: session.id,
          interactive: true,
          sessionId: session.id,
          isRenaming,
          draftName,
          renameInputRef,
          onRenameStart: () => {
            setDraftName(windowName ?? '');
            setIsRenaming(true);
          },
          onDraftChange: setDraftName,
          onRenameKeyDown: handleRenameKeyDown,
          onRenameBlur: () => handleRenameSubmit(draftName),
          onCopyId: handleCopySessionId,
        },
        project?.name
          ? {
              label: 'Project',
              value: project.name,
              title: project.name,
            }
          : null,
        epic?.title
          ? {
              label: 'Epic',
              value: epic.title,
              title: epic.title,
            }
          : null,
        {
          label: 'Agent',
          value: agent?.name ?? 'Unassigned',
          title: agent?.name ?? undefined,
        },
        trackName
          ? {
              label: 'Track',
              value: trackName,
              title: trackName,
            }
          : null,
        providerIconUri
          ? {
              label: 'providerIcon',
              value: providerIconUri,
              hidden: true,
            }
          : null,
      ].filter(Boolean) as TerminalWindowDetail[],
    [
      session.id,
      displayName,
      isRenaming,
      draftName,
      agent?.name,
      trackName,
      project?.name,
      epic?.title,
      providerIconUri,
      handleRenameKeyDown,
      handleRenameSubmit,
      handleCopySessionId,
      windowName,
    ],
  );

  const menuItems: TerminalWindowMenuItem[] = useMemo(
    () => [
      {
        id: 'copy-tmux',
        label: 'Copy tmux id',
        onSelect: handleCopyTmux,
        disabled: !session.tmuxSessionId,
      },
      {
        id: 'copy-tmux-command',
        label: 'Copy tmux attach command',
        onSelect: handleCopyTmuxCommand,
        disabled: !session.tmuxSessionId,
      },
      {
        id: 'terminate-session',
        label: 'Terminate session',
        tone: 'destructive',
        onSelect: requestTerminate,
      },
    ],
    [handleCopyTmux, handleCopyTmuxCommand, session.tmuxSessionId, requestTerminate],
  );

  const publishWindowMeta = useCallback(
    (handle: TerminalHandle | null) => {
      const sessionTitle = epic?.title ?? displayName ?? `Session ${shortSessionId(session.id)}`;
      const title =
        trackName && agent?.name
          ? `${sessionTitle} • ${formatSessionAgentLabel(agent.name, trackName)}`
          : sessionTitle;
      const subtitleParts = [agent?.name || 'Unassigned agent'];
      if (project?.name) {
        subtitleParts.push(project.name);
      }

      const effectiveMenuItems: TerminalWindowMenuItem[] = [
        ...menuItems,
        {
          id: 'clear-buffer',
          label: 'Clear terminal buffer',
          onSelect: () => handle?.clear?.(),
          disabled: !handle,
          shortcut: 'Ctrl+K',
        },
      ];

      updateWindowMeta(windowId, {
        title,
        subtitle: subtitleParts.filter(Boolean).join(' • ') || undefined,
        menuItems: effectiveMenuItems,
        details,
      });
    },
    [
      agent?.name,
      trackName,
      displayName,
      epic?.title,
      project?.name,
      session.id,
      windowId,
      details,
      menuItems,
      updateWindowMeta,
    ],
  );

  useEffect(() => {
    publishWindowMeta(handleRef.current);
  }, [publishWindowMeta]);

  const handleTerminalRef = useCallback(
    (handle: TerminalHandle | null) => {
      handleRef.current = handle;
      setWindowHandle(windowId, handle);
      publishWindowMeta(handle);
    },
    [publishWindowMeta, windowId, setWindowHandle],
  );

  const handleSessionEnded = useCallback(() => {
    if (closingRef.current) {
      return;
    }
    toast({
      title: 'Session ended',
      description: `Session ${displayName} has completed.`,
    });
    closingRef.current = true;
    onRequestClose();
  }, [onRequestClose, displayName, toast]);

  return (
    <>
      <Terminal
        ref={handleTerminalRef}
        sessionId={session.id}
        agentId={session.agentId}
        canAutoFocus={canAutoFocus}
        projectId={selectedProjectId ?? agent?.projectId}
        onSessionEnded={handleSessionEnded}
      />
      <ConfirmDialog
        open={confirmTerminate}
        onOpenChange={setConfirmTerminate}
        onConfirm={() => terminateMutation.mutate()}
        title="Terminate session"
        description={`Terminate session ${displayName}? This will stop the underlying tmux pane.`}
        confirmText="Terminate"
        variant="destructive"
        loading={terminateMutation.isPending}
      />
    </>
  );
}

/**
 * Opens the window of a session, or shows the one that is open. `projectId` is the project that
 * owns the session, not just the selected one: its list decides when the window closes. Pass null
 * if the owner is not known.
 */
export function useTerminalWindowManager() {
  const { windows, openWindow, closeWindow, focusWindow, restoreWindow } = useTerminalWindows();

  return useCallback(
    (session: ActiveSession, projectId: string | null | undefined, questionKey?: string) => {
      const existing = windows.find((w) => w.sessionId === session.id);
      if (existing) {
        if (existing.minimized) restoreWindow(existing.id);
        else focusWindow(existing.id);
        return;
      }
      openWindow({
        attention: questionKey ? { questionKey } : undefined,
        id: session.id,
        sessionId: session.id,
        // The list of a project omits a session without an agent, so it cannot show that it ended.
        projectId: (session.agentId && projectId) || undefined,
        title: session.name ?? `Session ${shortSessionId(session.id)}`,
        subtitle: 'Loading metadata…',
        menuItems: [],
        details: [
          {
            label: 'Session',
            value: session.name ?? shortSessionId(session.id),
            title: session.id,
          },
        ],
        content: (
          <TerminalSessionWindowContent
            key={session.id}
            session={session}
            onRequestClose={() => closeWindow(session.id)}
          />
        ),
      });
    },
    [closeWindow, focusWindow, openWindow, restoreWindow, windows],
  );
}
