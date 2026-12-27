import { useState, useCallback, useRef, useMemo, useEffect, useLayoutEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/ui/hooks/use-toast';
import { Button } from '@/ui/components/ui/button';
import { Badge } from '@/ui/components/ui/badge';
import { TONE_CLASSES } from '@/ui/lib/status-tone';
import { ReviewsPageSkeleton } from './ReviewsPageSkeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/ui/components/ui/toggle-group';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/components/ui/tooltip';
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
  useDefaultLayout,
} from '@/ui/components/ui/resizable';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import {
  FolderOpen,
  FileCode,
  AlertCircle,
  GitCommitHorizontal,
  RefreshCw,
  Keyboard,
} from 'lucide-react';
import { cn } from '@/ui/lib/utils';
import {
  fetchAgentPresence,
  fetchActiveSessions,
  type ActiveSession,
  type AgentPresenceMap,
} from '@/ui/lib/sessions';
import { useTerminalWindowManager } from '@/ui/terminal-windows/TerminalSessionWindow';
import { keepDraftKeysLocal, ReviewHold, useReviewHold } from '@/ui/components/review/ReviewHold';
import { FileNavigator } from '@/ui/components/review/FileNavigator';
import { DiffViewer, type ViewType } from '@/ui/components/review/DiffViewer';
import { CommentPanel, type CommentNavigationTarget } from '@/ui/components/review/CommentPanel';
import { ReviewCommentsSection } from '@/ui/components/review/ReviewCommentsSection';
import { KeyboardShortcutsHelp } from '@/ui/components/review/KeyboardShortcutsHelp';
import { HelpButton } from '@/ui/components/shared';
import { useAppSocket } from '@/ui/hooks/useAppSocket';
import type { WsEnvelope } from '@/ui/lib/socket';
import { HeaderTrackSwitcher } from '@/ui/components/shared/HeaderTrackSwitcher';
import { useTrackRoute, useTrackRoutePending } from '@/ui/hooks/useTrackRoute';
import {
  activeTracks,
  readTrackSelection,
  saveTrackSelection,
  refreshTrackRoster,
  trackQueries,
} from '@/ui/lib/tracks';
import type { TrackDetails } from '@/ui/lib/tracks';
import { ParamKeyMap } from '@/ui/lib/url-filters';
import { useReviewSubscription } from '@/ui/hooks/useReviewSubscription';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  useCreateComment,
  useReplyToComment,
  useResolveComment,
  useDeleteComment,
  useEditComment,
} from '@/ui/hooks/useCommentMutations';
import { useKeyboardShortcuts } from '@/ui/hooks/useKeyboardShortcuts';
import {
  reviewQueries,
  reviewQueryKeys,
  fetchCommitDiff,
  fetchActiveReview,
  fetchBranches,
  fetchReviewComments,
  closeReview,
  createReview,
  isTrackCheckoutRefusal,
  type WorkingTreeFilter,
  type ChangedFile,
  type CommentType,
  type ReviewComment,
  type GitCommit,
} from '@/ui/lib/reviews';

type ReviewMode = 'working-tree' | 'commit';

// Group IDs for persisting panel layouts (shared with ReviewDetailPage)
const FILE_NAV_GROUP_ID = 'review-file-nav';
const SPLIT_GROUP_ID = 'review-comment-split';

// Empty state for when no changes
function NoChangesEmptyState() {
  return (
    <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
      <FileCode className="h-12 w-12 mb-4" />
      <p className="text-lg font-medium">No changes to review</p>
      <p className="text-sm">Your working tree is clean</p>
    </div>
  );
}

// Empty state for when no file is selected
function DiffViewerEmptyState() {
  return (
    <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
      <FileCode className="h-12 w-12 mb-4" />
      <p className="text-lg font-medium">Select a file to view diff</p>
      <p className="text-sm">Choose a file from the left panel</p>
    </div>
  );
}

export function ReviewsPage() {
  const fetchFn = useFetchFactory();
  const navigate = useNavigate();
  const {
    selectedProject,
    selectedProjectId,
    projectsLoading,
    projectsRefreshing,
    projectsError,
    refetchProjects,
  } = useSelectedProject();
  const routePending = useTrackRoutePending();
  const projectId =
    !routePending && !projectsLoading && !projectsError && selectedProject?.id === selectedProjectId
      ? selectedProjectId
      : undefined;
  const tracks = useQuery({
    ...trackQueries.list(fetchFn, projectId ?? null),
    select: activeTracks,
  });
  const queryClient = useQueryClient();
  const refreshTracks = useCallback(() => {
    if (projectId) void refreshTrackRoster(queryClient, projectId);
  }, [queryClient, projectId]);
  const handleTrackEvent = useCallback(
    ({ topic, type }: WsEnvelope) => {
      if (topic !== `project/${projectId}/state`) return;
      if (type === 'track.created' || type === 'track.updated' || type === 'track.removed') {
        refreshTracks();
      }
    },
    [projectId, refreshTracks],
  );
  useAppSocket({ message: handleTrackEvent, connect: refreshTracks }, [
    handleTrackEvent,
    refreshTracks,
  ]);

  const { entry, params, setSearch } = useTrackRoute(projectId);
  const requested = useMemo(() => {
    if (!projectId) return undefined;
    return (
      params.get(ParamKeyMap.track) ??
      params.get('track') ??
      (entry?.implicitMain ? undefined : readTrackSelection(projectId))
    );
  }, [entry, params, projectId]);
  const named = requested && requested !== 'all' && requested !== 'main';
  const track = named ? tracks.data?.find(({ id }) => id === requested) : undefined;
  const value = track?.id ?? (requested === 'main' ? 'main' : '');
  const settled = tracks.isSuccess && tracks.fetchStatus === 'idle';
  // Keep the keyed subtree through a same-scope check, without authorizing its queries.
  const checkingProject = projectsLoading || projectsRefreshing || projectsError || routePending;
  const ready = !!projectId && !projectsRefreshing && (!named || settled);
  const [confirmed, setConfirmed] = useState<{ projectId: string; track?: TrackDetails }>();
  const sameProject = confirmed && confirmed.projectId === selectedProjectId;
  const sameTrack = confirmed?.track?.id === (named ? requested : undefined);
  const retain = sameProject && (projectId ? sameTrack : checkingProject);
  const editor = ready ? { projectId, track } : retain ? confirmed : undefined;
  const retry = projectsError ? refetchProjects : tracks.isError ? tracks.refetch : undefined;

  useLayoutEffect(() => {
    if (ready) setConfirmed({ projectId, track });
    else if (!retain) setConfirmed(undefined);
  }, [ready, projectId, track, retain]);

  const selectTrack = useCallback(
    (id: string, replace = false) => {
      const next = new URLSearchParams(params);
      next.delete('track');
      if (id) next.set(ParamKeyMap.track, id);
      else next.delete(ParamKeyMap.track);
      setSearch(next.toString(), replace, { implicitMain: id === '' });
    },
    [params, setSearch],
  );

  useEffect(() => {
    if (!ready) return;
    const implicitMain = value === '';
    if (!implicitMain) saveTrackSelection(projectId, value);
    if (
      !entry ||
      params.has('track') ||
      params.get(ParamKeyMap.track) !== (value || null) ||
      Boolean(entry.implicitMain) !== implicitMain
    ) {
      selectTrack(value, true);
    }
  }, [entry, params, projectId, ready, selectTrack, value]);

  if (!editor && (projectsLoading || routePending || projectsRefreshing))
    return <ReviewsPageSkeleton />;
  if (!projectId && !editor) {
    return (
      <div className="flex flex-col items-center justify-center h-full py-16">
        <FolderOpen className="h-12 w-12 text-muted-foreground mb-4" />
        <h2 className="text-lg font-medium mb-2">No project selected</h2>
        <p className="text-muted-foreground mb-4">Select a project to view code reviews.</p>
        <Button onClick={() => navigate('/projects')}>Go to Projects</Button>
      </div>
    );
  }

  return (
    <>
      {!!tracks.data?.length && (
        <HeaderTrackSwitcher
          value={value}
          placeholder="Main"
          options={[
            { value: 'main', label: 'Main' },
            ...tracks.data.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onValueChange={selectTrack}
        />
      )}
      {tracks.isError && (
        <div role="alert" className="flex flex-col items-center gap-4 py-16">
          <p>Failed to load tracks</p>
          <Button onClick={() => tracks.refetch()}>Retry</Button>
        </div>
      )}
      {editor ? (
        <ReviewHold.Provider value={ready ? null : { retry }}>
          <ScopedReviews
            key={`${editor.projectId}:${editor.track?.id ?? 'main'}`}
            selectedProjectId={editor.projectId}
            track={editor.track}
          />
        </ReviewHold.Provider>
      ) : (
        !tracks.isError && <ReviewsPageSkeleton />
      )}
    </>
  );
}

function ScopedReviews({
  selectedProjectId,
  track,
}: {
  selectedProjectId: string;
  track?: TrackDetails;
}) {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const trackId = track?.id;
  const paused = !!useReviewHold();

  // UI state
  const [mode, setMode] = useState<ReviewMode>('working-tree');
  const [filter, setFilter] = useState<WorkingTreeFilter>('all');
  const [baseRef, setBaseRef] = useState<string>('HEAD');
  const [selectedCommit, setSelectedCommit] = useState<GitCommit | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffViewType, setDiffViewType] = useState<ViewType>('unified');

  // Comment navigation state
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [reviewCommentsSectionExpanded, setReviewCommentsSectionExpanded] = useState(true);

  // Persist file navigator panel layout (shared with ReviewDetailPage)
  const fileNavLayout = useDefaultLayout({
    id: FILE_NAV_GROUP_ID,
    storage: localStorage,
  });

  // Persist split view layout (shared with ReviewDetailPage)
  const splitLayout = useDefaultLayout({
    id: SPLIT_GROUP_ID,
    storage: localStorage,
  });

  const activeQuery = reviewQueries.active(fetchFn, selectedProjectId, trackId);
  const { data: activeReview, isLoading: reviewLoading } = useQuery({
    ...activeQuery,
    enabled: !paused,
  });

  // Subscribe to real-time review updates via WebSocket
  useReviewSubscription(activeReview?.id ?? null, selectedProjectId);

  // Fetch working tree data
  const {
    data: workingTreeData,
    isLoading: workingTreeLoading,
    isError: workingTreeError,
    error: workingTreeFailure,
    refetch: refetchWorkingTree,
  } = useQuery({
    ...reviewQueries.workingTree(fetchFn, selectedProjectId, trackId, filter),
    enabled: !paused && mode === 'working-tree',
    refetchInterval: 5000, // Auto-refresh every 5 seconds
  });

  // Fetch commit diff when in commit mode
  const {
    data: commitData,
    isLoading: commitLoading,
    isError: commitError,
  } = useQuery({
    queryKey: ['commit-diff', selectedProjectId, selectedCommit?.sha],
    queryFn: () => fetchCommitDiff(fetchFn, selectedProjectId, selectedCommit!.sha),
    enabled: !paused && mode === 'commit' && !!selectedCommit,
  });

  // Fetch commits for commit selector
  const { data: commits = [] } = useQuery({
    ...reviewQueries.commits(fetchFn, selectedProjectId, track),
    enabled: !paused,
  });

  // Restore UI state when a review becomes active. A refetch of the same review
  // (new version or comment count) must not undo what the user selected since.
  const activeReviewId = activeReview?.id;
  const activeReviewMode = activeReview?.mode;
  const activeReviewBaseRef = activeReview?.baseRef;
  const activeReviewHeadRef = activeReview?.headRef;
  useEffect(() => {
    if (activeReviewId && activeReviewBaseRef !== undefined) {
      // Convert mode from API format (underscore) to UI format (hyphen)
      setMode(activeReviewMode === 'working_tree' ? 'working-tree' : 'commit');
      setBaseRef(activeReviewBaseRef);

      // For commit mode, find and set the selected commit from the commits list
      if (activeReviewMode === 'commit' && commits.length > 0) {
        const commit = commits.find((c) => c.sha === activeReviewHeadRef);
        if (commit) {
          setSelectedCommit(commit);
        }
      }
    }
  }, [activeReviewId, activeReviewMode, activeReviewBaseRef, activeReviewHeadRef, commits]);

  // Fetch branches for base selector
  const { data: branches = [] } = useQuery({
    enabled: !paused,
    queryKey: ['branches', selectedProjectId],
    queryFn: () => fetchBranches(fetchFn, selectedProjectId),
  });

  // Fetch comments for the active review
  const { data: commentsData } = useQuery({
    queryKey: ['review-comments', activeReview?.id],
    queryFn: () => fetchReviewComments(fetchFn, activeReview!.id),
    enabled: !paused && !!activeReview?.id,
  });

  // Disabling polling alone still lets a late result replace the mounted file or dialog.
  useLayoutEffect(() => {
    if (!paused) return;
    const cancel = (queryKey: readonly unknown[]) =>
      void queryClient.cancelQueries({ queryKey, exact: true });
    cancel(reviewQueryKeys.active(selectedProjectId, trackId));
    cancel(reviewQueryKeys.workingTree(selectedProjectId, trackId, filter));
    cancel(reviewQueryKeys.commits(selectedProjectId, trackId));
    if (selectedCommit) cancel(['commit-diff', selectedProjectId, selectedCommit.sha]);
    if (activeReview) cancel(['review-comments', activeReview.id]);
  }, [paused, queryClient, selectedProjectId, trackId, filter, selectedCommit, activeReview]);

  // Fetch agent presence for terminal integration
  const { data: agentPresence = {} as AgentPresenceMap } = useQuery({
    enabled: !paused,
    queryKey: ['agent-presence', selectedProjectId],
    queryFn: () => fetchAgentPresence(selectedProjectId, fetchFn),
    refetchInterval: 10000, // Refresh every 10 seconds
  });

  // Fetch active sessions for terminal integration
  const { data: activeSessions = [] } = useQuery({
    enabled: !paused,
    queryKey: ['active-sessions', selectedProjectId],
    queryFn: () => fetchActiveSessions(selectedProjectId, fetchFn),
    refetchInterval: 10000, // Refresh every 10 seconds
  });

  // Helper to get ActiveSession for an agent (used by comment components for terminal integration)
  const getSessionForAgent = useCallback(
    (agentId: string): ActiveSession | null => {
      const presence = agentPresence[agentId];
      if (!presence?.sessionId) return null;
      return activeSessions.find((s) => s.id === presence.sessionId) ?? null;
    },
    [agentPresence, activeSessions],
  );

  // Terminal window manager for opening agent terminals
  const openSessionWindow = useTerminalWindowManager();
  const openTerminalWindow = useCallback(
    (session: ActiveSession) => openSessionWindow(session, selectedProjectId),
    [openSessionWindow, selectedProjectId],
  );

  // Close review mutation
  const closeReviewMutation = useMutation({
    mutationFn: () => closeReview(fetchFn, activeReview!.id, activeReview!.version),
    onSuccess: async (closedReview) => {
      const { queryKey } = activeQuery;
      await queryClient.cancelQueries({ queryKey });
      // An inactive scope has no observer to refetch the closed review on invalidation.
      queryClient.setQueryData(queryKey, (current) =>
        current?.id === closedReview.id ? null : current,
      );
      queryClient.invalidateQueries({ queryKey });
      queryClient.invalidateQueries({ queryKey: ['review-comments', closedReview.id] });
    },
  });
  const handleCloseReview = () => {
    if (paused) return;
    closeReviewMutation.mutate(undefined, {
      onSuccess: () =>
        toast({ title: 'Review closed', description: 'The review has been closed successfully.' }),
    });
  };

  // A pause or keyed unmount retires pending submissions, even if the same scope resumes.
  const editorSignal = useRef<AbortSignal>();
  useLayoutEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    editorSignal.current = controller.signal;
    return () => controller.abort();
  }, [paused]);

  // Create review mutation (for auto-create on first comment)
  const createReviewMutation = useMutation({
    mutationFn: async (signal: AbortSignal) => {
      if (signal.aborted) return null;
      // Generate auto-title based on mode
      const title =
        mode === 'commit' && selectedCommit
          ? `Review: ${selectedCommit.sha.slice(0, 7)}`
          : 'Pre-commit review';

      // Generate refs based on mode
      const resolvedBaseRef =
        mode === 'commit' && selectedCommit ? `${selectedCommit.sha}^` : baseRef;
      const resolvedHeadRef = mode === 'commit' && selectedCommit ? selectedCommit.sha : 'HEAD';

      // Convert UI mode (hyphenated) to API mode (underscored)
      const apiMode = mode === 'working-tree' ? 'working_tree' : 'commit';

      try {
        return await createReview(fetchFn, {
          projectId: selectedProjectId,
          trackId,
          title,
          mode: apiMode,
          baseRef: resolvedBaseRef,
          headRef: resolvedHeadRef,
          status: 'draft',
        });
      } catch (error) {
        if (signal.aborted) return null;
        // Another commenter may have created this scope's review first.
        const existing = await fetchActiveReview(fetchFn, selectedProjectId, trackId);
        if (!existing) throw error;
        return existing;
      }
    },
    onSuccess: async (review) => {
      if (!review) return;
      await queryClient.cancelQueries({ queryKey: activeQuery.queryKey });
      queryClient.setQueryData(activeQuery.queryKey, review);
    },
  });

  // Comment mutations
  const createCommentMutation = useCreateComment();
  const replyMutation = useReplyToComment();
  const resolveMutation = useResolveComment();
  const deleteMutation = useDeleteComment();
  const editMutation = useEditComment();

  // Handler for adding comments with auto-create review
  const handleAddComment = useCallback(
    async (
      lineStart: number,
      lineEnd: number,
      side: 'old' | 'new',
      content: string,
      commentType: CommentType,
      targetAgentIds?: string[],
    ) => {
      const signal = editorSignal.current;
      if (!signal || signal.aborted) return 'interrupted' as const;
      const reviewId = activeReview?.id ?? (await createReviewMutation.mutateAsync(signal))?.id;
      if (!reviewId || signal.aborted) return 'interrupted' as const;

      await createCommentMutation.mutateAsync({
        reviewId,
        content,
        commentType,
        filePath: selectedFile!,
        lineStart,
        lineEnd,
        side,
        targetAgentIds,
      });
    },
    [activeReview?.id, createReviewMutation, createCommentMutation, selectedFile],
  );

  // A reply's parent belongs to an existing review and cannot move to a new one.
  const handleReplyToComment = useCallback(
    async (parentId: string, content: string) => {
      if (paused || !activeReview?.id) return;
      await replyMutation.mutateAsync({
        reviewId: activeReview.id,
        parentId,
        content,
      });
    },
    [paused, activeReview?.id, replyMutation],
  );

  // Handler for navigating to a comment (from sidebar click)
  const handleNavigateToComment = useCallback(
    (target: CommentNavigationTarget) => {
      if (paused) return;
      // Handle commit mode sync if needed
      if (activeReview?.mode === 'commit' && selectedCommit?.sha !== activeReview.headRef) {
        const reviewCommit = commits.find((c) => c.sha === activeReview.headRef);
        if (reviewCommit) {
          setSelectedCommit(reviewCommit);
        }
      }

      if (target.filePath) {
        // File comment: select file, then set selectedCommentId
        setSelectedFile(target.filePath);
        setSelectedCommentId(target.commentId);
      } else {
        // Review-level comment: expand section, set selectedCommentId
        setReviewCommentsSectionExpanded(true);
        setSelectedCommentId(target.commentId);
      }
    },
    [paused, activeReview?.mode, activeReview?.headRef, selectedCommit?.sha, commits],
  );

  // Handler to clear selected comment (after scroll/highlight completes)
  const handleClearSelectedComment = useCallback(() => {
    setSelectedCommentId(null);
  }, []);

  // Handler for resolving comments (with version - used by DiffViewer)
  const handleResolveComment = useCallback(
    async (commentId: string, status: 'resolved' | 'wont_fix', version: number) => {
      if (paused || !activeReview?.id) return;
      await resolveMutation.mutateAsync({
        reviewId: activeReview.id,
        commentId,
        status,
        version,
      });
    },
    [paused, activeReview?.id, resolveMutation],
  );

  // Handler for resolving comments (without version - used by ReviewCommentsSection)
  // Looks up the version from commentsData
  const handleResolveCommentSimple = useCallback(
    async (commentId: string, status: 'resolved' | 'wont_fix') => {
      if (paused || !activeReview?.id || !commentsData?.items) return;
      const comment = commentsData.items.find((c) => c.id === commentId);
      if (!comment) return;
      await resolveMutation.mutateAsync({
        reviewId: activeReview.id,
        commentId,
        status,
        version: comment.version,
      });
    },
    [paused, activeReview?.id, commentsData?.items, resolveMutation],
  );

  // Handler for deleting comments
  const handleDeleteComment = useCallback(
    async (commentId: string) => {
      if (paused || !activeReview?.id) return;
      await deleteMutation.mutateAsync({
        reviewId: activeReview.id,
        commentId,
      });
    },
    [paused, activeReview?.id, deleteMutation],
  );

  // Handler for editing comments
  const handleEditComment = useCallback(
    async (commentId: string, content: string, version: number) => {
      if (paused || !activeReview?.id) return;
      await editMutation.mutateAsync({
        reviewId: activeReview.id,
        commentId,
        content,
        version,
      });
    },
    [paused, activeReview?.id, editMutation],
  );

  // Combined loading state for comment submission
  const isSubmittingComment =
    createReviewMutation.isPending || createCommentMutation.isPending || replyMutation.isPending;

  // Compute changed files based on mode
  const changedFiles: ChangedFile[] = useMemo(() => {
    if (mode === 'working-tree' && workingTreeData) {
      const { staged, unstaged, untracked } = workingTreeData.changes;
      // Combine and dedupe files (staged, unstaged, then untracked)
      const fileMap = new Map<string, ChangedFile>();
      staged.forEach((f) => fileMap.set(f.path, f));
      unstaged.forEach((f) => {
        if (!fileMap.has(f.path)) {
          fileMap.set(f.path, f);
        }
      });
      // Convert untracked paths to ChangedFile objects with 'added' status
      (untracked || []).forEach((path) => {
        if (!fileMap.has(path)) {
          fileMap.set(path, {
            path,
            status: 'added',
            additions: 0,
            deletions: 0,
          });
        }
      });
      return Array.from(fileMap.values());
    }
    if (mode === 'commit' && commitData) {
      return commitData.changedFiles;
    }
    return [];
  }, [mode, workingTreeData, commitData]);

  // Get diff based on mode
  const diff = mode === 'working-tree' ? (workingTreeData?.diff ?? '') : (commitData?.diff ?? '');

  // Filter comments for selected file
  const fileComments: ReviewComment[] =
    commentsData?.items?.filter((c) => c.filePath === selectedFile) ?? [];

  const selectedFileInfo = selectedFile
    ? changedFiles.find((f) => f.path === selectedFile)
    : undefined;

  const filesLoaded = mode === 'working-tree' ? !!workingTreeData : !!commitData;
  useEffect(() => {
    if (!paused && filesLoaded && selectedFile && !selectedFileInfo) {
      setSelectedFile(null);
      setSelectedCommentId(null);
    }
  }, [paused, filesLoaded, selectedFile, selectedFileInfo]);

  // Handle mode change
  const handleModeChange = (newMode: ReviewMode) => {
    if (paused) return;
    setMode(newMode);
    setSelectedFile(null);
    if (newMode === 'commit') {
      setSelectedCommit(null);
    }
  };

  // Handle commit selection
  const handleCommitSelect = (sha: string) => {
    if (paused) return;
    const commit = commits.find((c) => c.sha === sha);
    setSelectedCommit(commit ?? null);
    setSelectedFile(null);
  };

  // Handle file selection
  const handleSelectFile = (path: string) => {
    if (!paused) setSelectedFile(path);
  };

  // Keyboard shortcut handlers
  const handleNextFile = useCallback(() => {
    if (changedFiles.length === 0) return;
    const currentIndex = selectedFile ? changedFiles.findIndex((f) => f.path === selectedFile) : -1;
    const nextIndex = (currentIndex + 1) % changedFiles.length;
    setSelectedFile(changedFiles[nextIndex].path);
  }, [changedFiles, selectedFile]);

  const handlePreviousFile = useCallback(() => {
    if (changedFiles.length === 0) return;
    const currentIndex = selectedFile ? changedFiles.findIndex((f) => f.path === selectedFile) : 0;
    const prevIndex = currentIndex <= 0 ? changedFiles.length - 1 : currentIndex - 1;
    setSelectedFile(changedFiles[prevIndex].path);
  }, [changedFiles, selectedFile]);

  // Ref for comment panel to allow keyboard navigation
  const commentPanelRef = useRef<{
    focusNextComment: () => void;
    focusPreviousComment: () => void;
  }>(null);

  const handleNextComment = useCallback(() => {
    commentPanelRef.current?.focusNextComment();
  }, []);

  const handlePreviousComment = useCallback(() => {
    commentPanelRef.current?.focusPreviousComment();
  }, []);

  // Keyboard shortcuts
  const { isHelpOpen, closeHelp, openHelp } = useKeyboardShortcuts({
    enabled: !paused,
    handlers: {
      onNextFile: handleNextFile,
      onPreviousFile: handlePreviousFile,
      onNextComment: handleNextComment,
      onPreviousComment: handlePreviousComment,
    },
  });

  // Loading state
  if (reviewLoading) {
    return <ReviewsPageSkeleton />;
  }

  const isLoading = mode === 'working-tree' ? workingTreeLoading : commitLoading;
  const isError = mode === 'working-tree' ? workingTreeError : commitError;
  const hasChanges = changedFiles.length > 0;

  return (
    <div className="flex flex-col h-full" aria-busy={paused} onKeyDown={keepDraftKeysLocal}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {/* Mode selector */}
        <ToggleGroup
          type="single"
          disabled={paused}
          value={mode}
          onValueChange={(v) => v && handleModeChange(v as ReviewMode)}
          className="border rounded-md"
        >
          <ToggleGroupItem value="working-tree" className="text-xs px-3">
            Working Changes
          </ToggleGroupItem>
          <ToggleGroupItem value="commit" className="text-xs px-3">
            <GitCommitHorizontal className="h-3.5 w-3.5 mr-1" />
            Commit
          </ToggleGroupItem>
        </ToggleGroup>

        {/* Mode-specific controls */}
        {mode === 'working-tree' ? (
          <>
            {/* Base selector */}
            <Select
              disabled={paused}
              value={baseRef}
              onValueChange={(value) => !paused && setBaseRef(value)}
            >
              <SelectTrigger className="w-36" aria-label="Select base reference">
                <SelectValue placeholder="Base" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="HEAD">HEAD</SelectItem>
                {branches
                  .filter((b) => ['main', 'master'].includes(b.name))
                  .map((b) => (
                    <SelectItem key={b.name} value={b.name}>
                      {b.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>

            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                type="single"
                disabled={paused}
                value={filter}
                onValueChange={(v) => !paused && v && setFilter(v as WorkingTreeFilter)}
                className="border rounded-md"
              >
                <ToggleGroupItem value="all" className="text-xs px-3">
                  All
                </ToggleGroupItem>
                <ToggleGroupItem value="staged" className="text-xs px-3">
                  Staged
                </ToggleGroupItem>
                <ToggleGroupItem value="unstaged" className="text-xs px-3">
                  Unstaged
                </ToggleGroupItem>
              </ToggleGroup>

              {/* Refresh button */}
              <Button
                variant="ghost"
                size="icon"
                disabled={paused}
                onClick={() => refetchWorkingTree()}
                title="Refresh"
              >
                <RefreshCw className={cn('h-4 w-4', workingTreeLoading && 'animate-spin')} />
              </Button>
            </div>
          </>
        ) : (
          /* Commit selector */
          <Select
            disabled={paused}
            value={selectedCommit?.sha ?? ''}
            onValueChange={handleCommitSelect}
          >
            <SelectTrigger className="w-80 max-w-full" aria-label="Select commit to review">
              <SelectValue placeholder="Select a commit to review" />
            </SelectTrigger>
            <SelectContent>
              {commits.map((commit) => (
                <SelectItem key={commit.sha} value={commit.sha}>
                  <span className="font-mono text-xs">{commit.sha.slice(0, 7)}</span>
                  <span className="ml-2 truncate">{commit.message}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {/* File count */}
          {hasChanges && (
            <span className="text-sm text-muted-foreground">
              {changedFiles.length} files
              {workingTreeData?.untrackedDiffsCapped && (
                <span
                  className="ml-1 text-status-warn"
                  title={`Showing diffs for ${workingTreeData.untrackedProcessed} of ${workingTreeData.untrackedTotal} untracked files`}
                >
                  (diffs capped)
                </span>
              )}
            </span>
          )}

          {/* Active review indicator */}
          {activeReview && (
            <Badge variant="outline" className={TONE_CLASSES.info}>
              Active Review
            </Badge>
          )}

          <HelpButton featureId="reviews" className="h-9 w-9" />
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9"
                  onClick={openHelp}
                  title="Keyboard shortcuts"
                >
                  <Keyboard className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>Keyboard shortcuts (?)</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>

      {/* Error state */}
      {isError && (
        <div className="flex flex-col items-center justify-center h-full">
          <AlertCircle className="h-12 w-12 text-destructive mb-4" />
          <h2 className="text-lg font-medium mb-2">Failed to load changes</h2>
          <p className="text-muted-foreground mb-4">
            {mode === 'working-tree' && isTrackCheckoutRefusal(workingTreeFailure)
              ? workingTreeFailure.message
              : 'There was an error loading the changes. Please try again.'}
          </p>
          <Button disabled={paused} onClick={() => refetchWorkingTree()}>
            Retry
          </Button>
        </div>
      )}

      {/* No changes state */}
      {!isError && !isLoading && !hasChanges && mode === 'working-tree' && <NoChangesEmptyState />}

      {/* Commit mode: no commit selected */}
      {!isError && mode === 'commit' && !selectedCommit && (
        <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
          <GitCommitHorizontal className="h-12 w-12 mb-4" />
          <p className="text-lg font-medium">Select a commit to review</p>
          <p className="text-sm">Choose a commit from the dropdown above</p>
        </div>
      )}

      {/* Two-panel resizable layout: FileNavigator | Diff+Comments */}
      {!isError && hasChanges && (
        <ResizablePanelGroup
          orientation="horizontal"
          className="flex-1 min-h-0"
          id={FILE_NAV_GROUP_ID}
          defaultLayout={fileNavLayout.defaultLayout}
          onLayoutChanged={fileNavLayout.onLayoutChanged}
        >
          {/* Left panel: File Navigator */}
          <ResizablePanel id="file-nav" defaultSize="256px" minSize="150px" maxSize="40%">
            <div className="h-full border-r bg-card overflow-hidden flex flex-col">
              <div className="p-3 border-b shrink-0">
                <h2 className="text-sm font-medium flex items-center gap-2">
                  <FileCode className="h-4 w-4" />
                  Files
                  {changedFiles.length > 0 && (
                    <Badge variant="secondary" className="text-xs">
                      {changedFiles.length}
                    </Badge>
                  )}
                </h2>
              </div>
              <div className="flex-1 min-h-0">
                <FileNavigator
                  files={changedFiles}
                  selectedFile={selectedFile}
                  onSelectFile={handleSelectFile}
                  isLoading={isLoading}
                />
              </div>
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          {/* Right panel: Diff + Comments with adaptive layout */}
          <ResizablePanel id="diff-comments" defaultSize="80%">
            {diffViewType === 'split' ? (
              /* Split view: Vertical resizable panels */
              <ResizablePanelGroup
                orientation="vertical"
                className="h-full"
                id={SPLIT_GROUP_ID}
                defaultLayout={splitLayout.defaultLayout}
                onLayoutChanged={splitLayout.onLayoutChanged}
              >
                <ResizablePanel id="diff-panel" defaultSize="70%" minSize="30%">
                  <div className="h-full min-w-0 bg-background overflow-auto flex flex-col">
                    {/* Review-level comments section */}
                    {activeReview && commentsData?.items && (
                      <ReviewCommentsSection
                        comments={commentsData.items}
                        selectedCommentId={selectedCommentId}
                        isExpanded={reviewCommentsSectionExpanded}
                        onToggleExpand={() => setReviewCommentsSectionExpanded((prev) => !prev)}
                        onReply={handleReplyToComment}
                        onResolve={handleResolveCommentSimple}
                        onDelete={handleDeleteComment}
                        onEdit={handleEditComment}
                        isReplying={replyMutation.isPending}
                        isResolving={resolveMutation.isPending}
                        isDeleting={deleteMutation.isPending}
                        isEditing={editMutation.isPending}
                        getSessionForAgent={getSessionForAgent}
                        onOpenTerminal={openTerminalWindow}
                      />
                    )}
                    {/* Diff viewer */}
                    <div className="flex-1 min-h-0">
                      {selectedFile ? (
                        <DiffViewer
                          diff={diff}
                          filePath={selectedFile}
                          isLoading={isLoading}
                          error={isError ? 'Failed to load diff' : null}
                          viewType={diffViewType}
                          onViewTypeChange={setDiffViewType}
                          projectId={selectedProjectId}
                          trackId={trackId}
                          comments={fileComments}
                          onAddComment={handleAddComment}
                          onReplyToComment={handleReplyToComment}
                          onResolveComment={handleResolveComment}
                          onDeleteComment={handleDeleteComment}
                          onEditComment={handleEditComment}
                          isSubmittingComment={isSubmittingComment}
                          isResolvingComment={resolveMutation.isPending}
                          isDeletingComment={deleteMutation.isPending}
                          isEditingComment={editMutation.isPending}
                          getSessionForAgent={getSessionForAgent}
                          onOpenTerminal={openTerminalWindow}
                          fileInfo={selectedFileInfo}
                          selectedCommentId={selectedCommentId}
                          onClearSelectedComment={handleClearSelectedComment}
                        />
                      ) : (
                        <DiffViewerEmptyState />
                      )}
                    </div>
                  </div>
                </ResizablePanel>
                <ResizableHandle withHandle />
                <ResizablePanel id="comment-panel" defaultSize="30%" minSize="15%">
                  <div className="h-full bg-card overflow-hidden border-t">
                    {activeReview ? (
                      <CommentPanel
                        reviewId={activeReview.id}
                        review={activeReview}
                        projectId={selectedProjectId}
                        trackId={trackId}
                        selectedFile={selectedFile}
                        onNavigateToComment={handleNavigateToComment}
                        onSelectFile={handleSelectFile}
                        selectedCommentId={selectedCommentId}
                        onCloseReview={handleCloseReview}
                        isClosingReview={closeReviewMutation.isPending}
                      />
                    ) : (
                      <div className="p-4 text-center text-muted-foreground">
                        <p className="text-sm">Add a comment to start a review</p>
                      </div>
                    )}
                  </div>
                </ResizablePanel>
              </ResizablePanelGroup>
            ) : (
              /* Unified view: Horizontal grid */
              <div className="h-full grid grid-cols-[1fr_320px]">
                <div className="min-w-0 bg-background overflow-auto flex flex-col">
                  {/* Review-level comments section */}
                  {activeReview && commentsData?.items && (
                    <ReviewCommentsSection
                      comments={commentsData.items}
                      selectedCommentId={selectedCommentId}
                      isExpanded={reviewCommentsSectionExpanded}
                      onToggleExpand={() => setReviewCommentsSectionExpanded((prev) => !prev)}
                      onReply={handleReplyToComment}
                      onResolve={handleResolveCommentSimple}
                      onDelete={handleDeleteComment}
                      onEdit={handleEditComment}
                      isReplying={replyMutation.isPending}
                      isResolving={resolveMutation.isPending}
                      isDeleting={deleteMutation.isPending}
                      isEditing={editMutation.isPending}
                      getSessionForAgent={getSessionForAgent}
                      onOpenTerminal={openTerminalWindow}
                    />
                  )}
                  {/* Diff viewer */}
                  <div className="flex-1 min-h-0">
                    {selectedFile ? (
                      <DiffViewer
                        diff={diff}
                        filePath={selectedFile}
                        isLoading={isLoading}
                        error={isError ? 'Failed to load diff' : null}
                        viewType={diffViewType}
                        onViewTypeChange={setDiffViewType}
                        projectId={selectedProjectId}
                        trackId={trackId}
                        comments={fileComments}
                        onAddComment={handleAddComment}
                        onReplyToComment={handleReplyToComment}
                        onResolveComment={handleResolveComment}
                        onDeleteComment={handleDeleteComment}
                        onEditComment={handleEditComment}
                        isSubmittingComment={isSubmittingComment}
                        isResolvingComment={resolveMutation.isPending}
                        isDeletingComment={deleteMutation.isPending}
                        isEditingComment={editMutation.isPending}
                        getSessionForAgent={getSessionForAgent}
                        onOpenTerminal={openTerminalWindow}
                        fileInfo={selectedFileInfo}
                        selectedCommentId={selectedCommentId}
                        onClearSelectedComment={handleClearSelectedComment}
                      />
                    ) : (
                      <DiffViewerEmptyState />
                    )}
                  </div>
                </div>
                <div className="bg-card overflow-hidden border-l">
                  {activeReview ? (
                    <CommentPanel
                      reviewId={activeReview.id}
                      review={activeReview}
                      projectId={selectedProjectId}
                      trackId={trackId}
                      selectedFile={selectedFile}
                      onNavigateToComment={handleNavigateToComment}
                      onSelectFile={handleSelectFile}
                      selectedCommentId={selectedCommentId}
                      onCloseReview={handleCloseReview}
                      isClosingReview={closeReviewMutation.isPending}
                    />
                  ) : (
                    <div className="p-4 text-center text-muted-foreground">
                      <p className="text-sm">Add a comment to start a review</p>
                    </div>
                  )}
                </div>
              </div>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Keyboard shortcuts help modal */}
      <KeyboardShortcutsHelp open={isHelpOpen} onOpenChange={closeHelp} />
    </div>
  );
}
