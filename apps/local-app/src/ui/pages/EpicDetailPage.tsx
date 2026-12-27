import type { SessionsController } from '@/modules/sessions/controllers/sessions.controller';
import type { EpicsController } from '@/modules/epics/controllers/epics.controller';
import type { EpicCommentsController } from '@/modules/epics/controllers/epic-comments.controller';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { statusQueries } from '@/ui/lib/statuses';
import { agentQueries } from '@/ui/lib/agents';
import { EpicKindSelect } from '@/ui/components/board/EpicKindSelect';
import { CreateRemediation } from '@/ui/components/board/CreateRemediation';
import { useToast } from '../hooks/use-toast';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { SessionApiError } from '@/ui/lib/http-json';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useIntegrationAvailability } from '@/ui/hooks/useIntegrationAvailability';
import { useEpicExternalSources } from '@/ui/hooks/useEpicExternalSources';
import { epicExternalSourceQueryKeys } from '@/ui/lib/external-my-work';
import type { ExternalTaskSourceSummary } from '@/modules/external-integrations/models/external-provider.models';
import { useEpicDetailSync } from '@/ui/hooks/useEpicDetailSync';
import {
  epicQueries,
  epicQueryKeys,
  refreshSubEpics,
  updateEpic,
  type EpicDetail as Epic,
} from '@/ui/lib/epics';
import { externalBoardProviderLabel } from '@/ui/lib/external-board';
import { resolveSkillSlugs } from '@/ui/lib/skills';
import { useBoardReturn } from '@/ui/hooks/board/useBoardReturn';
import { useTerminalWindowManager } from '@/ui/terminal-windows';
import { useEpicTimeDetail } from '@/ui/hooks/useEpicTimeDetail';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { Button } from '@/ui/components/ui/button';
import { Badge } from '@/ui/components/ui/badge';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { Textarea } from '@/ui/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CardFooter,
} from '@/ui/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { Alert, AlertDescription, AlertTitle } from '@/ui/components/ui/alert';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/components/ui/popover';
import { SubEpicsBoard } from '@/ui/components/shared/SubEpicsBoard';
import { Breadcrumbs } from '@/ui/components/shared/Breadcrumbs';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { CategoryBadge } from '@/ui/components/skills/CategoryBadge';
import { SkillDetailDrawer } from '@/ui/components/skills/SkillDetailDrawer';
import { EpicTaskViewNav } from '@/ui/components/epics/EpicTaskViewNav';
import { EpicTimeCard } from '@/ui/components/epics/EpicTimeCard';
import { EpicRelationsCard } from '@/ui/components/epics/EpicRelationsCard';
import {
  Play,
  Square,
  Monitor,
  AlertCircle,
  XCircle,
  Bot,
  Loader2,
  MessageSquare,
  Trash2,
  FileText,
  Layers,
  Plus,
  Sparkles,
  Unlink,
  User,
} from 'lucide-react';

// SessionFreeze: flip to true to re-enable the Launch Session UI on epic detail.
const EPIC_LAUNCH_ENABLED = false;

interface EpicComment {
  id: string;
  epicId: string;
  authorName: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

interface Session {
  id: string;
  epicId: string | null;
  agentId: string | null;
  tmuxSessionId: string | null;
  status: 'running' | 'stopped' | 'failed';
  startedAt: string;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PreflightResult {
  success: boolean;
  errors?: Array<{
    code: string;
    message: string;
    remediation?: string;
  }>;
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type DeleteEpicDialogState = { type: 'sub-epic'; subEpicId: string } | { type: 'epic' };

async function fetchEpicComments(
  epicId: string,
  fetchFn: FetchFn,
): Promise<{ items: EpicComment[] }> {
  const res = await fetchFn(`/api/epics/${epicId}/comments`);
  if (!res.ok) throw new Error('Failed to fetch comments');
  return res.json() as Promise<{ items: EpicComment[] }>;
}

async function fetchActiveSessionsForProject(
  projectId: string | undefined,
  fetchFn: FetchFn,
): Promise<Session[]> {
  const params = new URLSearchParams();
  if (projectId) {
    params.set('projectId', projectId);
  }
  const res = await fetchFn(`/api/sessions${params.size ? `?${params.toString()}` : ''}`);
  if (!res.ok) throw new Error('Failed to fetch sessions');
  return res.json() as Promise<Session[]>;
}

async function checkPreflight(
  projectId: string,
  projectRootPath: string | undefined,
  fetchFn: FetchFn,
): Promise<PreflightResult> {
  try {
    let rootPath = projectRootPath;
    if (!rootPath) {
      const projectRes = await fetchFn(`/api/projects/${projectId}`);
      if (!projectRes.ok) {
        return {
          success: false,
          errors: [
            {
              code: 'project_lookup_failed',
              message: 'Unable to resolve project information for preflight.',
            },
          ],
        };
      }
      const project = await projectRes.json();
      rootPath = project.rootPath;
    }

    if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
      return {
        success: false,
        errors: [
          {
            code: 'missing_project_path',
            message: 'Project root path is not configured. Please set it before running preflight.',
          },
        ],
      };
    }

    const res = await fetchFn(`/api/preflight?projectPath=${encodeURIComponent(rootPath)}`);
    if (!res.ok) {
      throw new Error('Preflight endpoint returned an error');
    }

    const data = await res.json();
    const errors: Array<{ code: string; message: string; remediation?: string }> = [];

    if (Array.isArray(data.checks)) {
      for (const check of data.checks) {
        if (check.status === 'fail') {
          errors.push({ code: check.name, message: check.message, remediation: check.details });
        }
      }
    }

    if (Array.isArray(data.providers)) {
      for (const provider of data.providers) {
        if (provider.status === 'fail') {
          errors.push({
            code: `provider:${provider.name}`,
            message: provider.message,
            remediation: provider.details,
          });
        }
        if (provider.binaryStatus === 'fail') {
          errors.push({
            code: `provider:${provider.name}:binary`,
            message: provider.binaryMessage,
            remediation: provider.binaryDetails,
          });
        }
        if (provider.mcpStatus === 'fail') {
          errors.push({
            code: `provider:${provider.name}:mcp`,
            message: provider.mcpMessage ?? 'MCP configuration failed',
            remediation: provider.mcpDetails,
          });
        }
      }
    }

    return {
      success: data.overall !== 'fail',
      errors: errors.length ? errors : undefined,
    };
  } catch (error) {
    return {
      success: false,
      errors: [
        {
          code: 'preflight_failed',
          message: getErrorMessage(
            error,
            'Preflight check failed. Please review provider configuration.',
          ),
        },
      ],
    };
  }
}

async function launchSession(epicId: string, agentId: string, projectId: string, fetchFn: FetchFn) {
  const res = await fetchFn('/api/sessions/launch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ epicId, agentId, projectId }),
  });
  if (!res.ok) {
    const error = await res.json();
    throw new Error(error.message || 'Failed to launch session');
  }
  return res.json() as Promise<Awaited<ReturnType<SessionsController['launchSession']>>>;
}

async function terminateSession(sessionId: string, fetchFn: FetchFn) {
  const res = await fetchFn(`/api/sessions/${sessionId}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error('Failed to terminate session');
  return res.json() as Promise<Awaited<ReturnType<SessionsController['terminateSession']>>>;
}

function isVersionConflict(error: unknown): boolean {
  return (
    error instanceof SessionApiError &&
    error.status === 409 &&
    error.payload?.code === 'optimistic_lock_error'
  );
}

type DraftField = 'title' | 'description';

/**
 * What a field's draft was synced from: the stored value and the epic version
 * it was read at. A save sends this version, so the server refuses it when the
 * same field changed since. `theirs` holds a newer stored value, with the
 * version it was read at, that differs from both the baseline and the dirty
 * draft; while set, the field never saves. `explicitSave` is set when the user
 * chose to keep their draft over someone else's value: focus loss then no
 * longer saves it.
 */
interface DraftBaseline {
  value: string;
  version: number;
  theirs: { value: string; version: number } | null;
  explicitSave: boolean;
}

interface DraftBaselines {
  epicId: string;
  title: DraftBaseline;
  description: DraftBaseline;
}

function freshBaseline(value: string, version: number, explicitSave = false): DraftBaseline {
  return { value, version, theirs: null, explicitSave };
}

function reconcileDraft(
  draft: string,
  baseline: DraftBaseline | null,
  stored: string,
  version: number,
): { draft: string; baseline: DraftBaseline } {
  const synced = { draft: stored, baseline: freshBaseline(stored, version) };
  if (!baseline) return synced;
  const mine = draft.trim();
  if (mine === baseline.value.trim() || mine === stored.trim()) return synced;
  if (stored === baseline.value) return { draft, baseline: { ...baseline, version, theirs: null } };
  return { draft, baseline: { ...baseline, theirs: { value: stored, version } } };
}

const DRAFT_FIELD_LABEL: Record<DraftField, string> = {
  title: 'Title',
  description: 'Description',
};

function DraftConflictNotice({
  field,
  onUseTheirs,
  onKeepMine,
}: {
  field: DraftField;
  onUseTheirs: () => void;
  onKeepMine: () => void;
}) {
  return (
    <Alert variant="warn">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription className="flex flex-wrap items-center gap-2">
        <span>{DRAFT_FIELD_LABEL[field]} was changed by someone else.</span>
        <Button type="button" variant="outline" size="sm" onClick={onUseTheirs}>
          Use theirs
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onKeepMine}>
          Keep mine
        </Button>
      </AlertDescription>
    </Alert>
  );
}

async function createEpicComment(
  epicId: string,
  data: { authorName: string; content: string },
  fetchFn: FetchFn,
) {
  const res = await fetchFn(`/api/epics/${epicId}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to create comment' }));
    throw new Error(error.message || 'Failed to create comment');
  }
  return res.json() as Promise<Awaited<ReturnType<EpicCommentsController['createEpicComment']>>>;
}

async function deleteEpicComment(commentId: string, fetchFn: FetchFn) {
  const res = await fetchFn(`/api/comments/${commentId}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete comment' }));
    throw new Error(error.message || 'Failed to delete comment');
  }
}

async function createSubEpic(
  data: {
    projectId: string;
    statusId: string;
    title: string;
    parentId: string;
  },
  fetchFn: FetchFn,
) {
  const res = await fetchFn('/api/epics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to create sub-epic' }));
    throw new Error(error.message || 'Failed to create sub-epic');
  }
  return res.json() as Promise<Awaited<ReturnType<EpicsController['createEpic']>>>;
}

async function deleteEpic(epicId: string, fetchFn: FetchFn) {
  const res = await fetchFn(`/api/epics/${epicId}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to delete epic' }));
    throw new Error(error.message || 'Failed to delete epic');
  }
}

async function unlinkExternalSource(epicId: string, linkId: string, fetchFn: FetchFn) {
  const res = await fetchFn(
    `/api/epics/${encodeURIComponent(epicId)}/external-sources/${encodeURIComponent(linkId)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: 'Failed to unlink the task' }));
    throw new Error(error.message || 'Failed to unlink the task');
  }
}

interface UnlinkTarget {
  epicId: string;
  source: ExternalTaskSourceSummary;
}

interface EpicRouteWindowProps {
  /** Accessible window name; the visible identity stays in the body. */
  title: string;
  description: string;
  /** Shared with the page so its Escape guard can test event origins. */
  contentRef: React.RefObject<HTMLDivElement>;
  onEscapeKeyDown: (event: KeyboardEvent) => void;
  onDismiss: () => void;
  nav?: ReactNode;
  children: ReactNode;
}

/**
 * The one window shell for every `/epics/:id` state: mounted while the route
 * is, non-modal so body-level floating terminals stay usable, and never
 * dismissed by outside pointer or focus events. Only the title, the
 * description, and the body change between states — source loading must
 * never control whether this shell mounts.
 */
function EpicRouteWindow({
  title,
  description,
  contentRef,
  onEscapeKeyDown,
  onDismiss,
  nav,
  children,
}: EpicRouteWindowProps) {
  return (
    <Dialog open onOpenChange={(open) => !open && onDismiss()} modal={false}>
      <DialogContent
        ref={contentRef}
        className="flex h-[calc(100vh-2rem)] w-[calc(100vw-2rem)] max-w-none flex-col gap-0 overflow-hidden bg-background p-0 supports-[height:100dvh]:h-[calc(100dvh-2rem)] sm:rounded-lg"
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={onEscapeKeyDown}
        onCloseAutoFocus={(event) => {
          // The route unmounts this window on close; focus must not remain
          // on the removed subtree (jsdom would otherwise keep a detached
          // activeElement), and no opener element exists to return to.
          event.preventDefault();
          document.body.focus();
        }}
      >
        {nav ? (
          <div className="flex flex-none items-center border-b bg-muted/40 px-5 py-2">{nav}</div>
        ) : null}
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="space-y-8 px-6 py-6">{children}</div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const remediationStateSuffix = {
  linked: '',
  detached: ' · link removed',
  retargeted: ' · link changed',
  source_deleted: ' · deleted',
} satisfies Record<NonNullable<Epic['remediates']>['state'], string>;

function RemediationLabel({
  source,
  projectId,
}: {
  source: NonNullable<Epic['remediates']>;
  projectId: string;
}) {
  const apiFetch = useFetchFactory();
  const deleted = source.state === 'source_deleted';
  const original = useQuery({
    ...epicQueries.detail(apiFetch, source.epicId),
    enabled: !deleted,
  });
  useEpicDetailSync(projectId, deleted ? undefined : source.epicId);
  const shortId = source.epicId.slice(0, 8);
  return (
    <p className="text-sm text-muted-foreground">
      Remediates{' '}
      {deleted ? (
        shortId
      ) : (
        <Link
          className="font-medium text-primary underline-offset-4 hover:underline"
          to={`/epics/${source.epicId}`}
        >
          {original.data?.title ?? shortId}
        </Link>
      )}
      {remediationStateSuffix[source.state]}
    </p>
  );
}

export function EpicDetailPage() {
  const { id: routeId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();
  const selection = useSelectedProject();
  const { selectedProject } = selection;
  const { boardReturnState, boardUnavailable, close } = useBoardReturn(selection);
  const id = boardUnavailable ? undefined : routeId;
  const openTerminalWindow = useTerminalWindowManager();
  const queryClient = useQueryClient();
  const apiFetch = useFetchFactory();
  const integrationAvailability = useIntegrationAvailability();

  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [preflightResult, setPreflightResult] = useState<PreflightResult | null>(null);
  const [showPreflight, setShowPreflight] = useState(false);
  const [commentForm, setCommentForm] = useState({ authorName: 'User', content: '' });
  const [titleDraft, setTitleDraft] = useState('');
  const [titleEditing, setTitleEditing] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [addSubEpicOpen, setAddSubEpicOpen] = useState(false);
  const [addSubEpicForm, setAddSubEpicForm] = useState({ title: '', statusId: '' });
  const [deleteDialog, setDeleteDialog] = useState<DeleteEpicDialogState | null>(null);
  const [unlinkTarget, setUnlinkTarget] = useState<UnlinkTarget | null>(null);
  const [searchParams] = useSearchParams();
  const editMode = searchParams.get('edit') === '1';
  const titleInputRef = useRef<HTMLInputElement>(null);
  const descriptionTextareaRef = useRef<HTMLTextAreaElement>(null);

  const { data: epic, isLoading: epicLoading } = useQuery({
    ...epicQueries.detail(apiFetch, id),
    enabled: !!id,
  });
  useEpicDetailSync(epic?.projectId, id);
  const externalSources = useEpicExternalSources(id, {
    enabled: integrationAvailability.canUseIntegrations,
  });
  const epicTime = useEpicTimeDetail(id ?? null);

  // Fetch parent epic for breadcrumb navigation (only when epic has a parent)
  const { data: parentEpic, isLoading: parentEpicLoading } = useQuery({
    ...epicQueries.detail(apiFetch, epic?.parentId),
    enabled: !!epic?.parentId,
  });

  // Build breadcrumb items for sub-epics (Board > Parent > Current)
  const breadcrumbItems = useMemo(() => {
    if (!epic?.parentId) return null;

    const parentLabel = parentEpicLoading
      ? 'Loading…'
      : (parentEpic?.title ?? epic.parentId.slice(0, 8));

    return [
      { label: 'Board', href: '/board' },
      { label: parentLabel, href: `/epics/${epic.parentId}` },
      { label: epic.title },
    ];
  }, [epic?.parentId, epic?.title, parentEpic?.title, parentEpicLoading]);
  const visibleTags = useMemo(() => epic?.tags ?? [], [epic?.tags]);

  const { data: agentsData } = useQuery({
    ...agentQueries.list(apiFetch, epic?.projectId, epic?.trackId ?? 'main'),
    enabled: !!epic?.projectId,
  });

  const { data: sessions, refetch: refetchSessions } = useQuery({
    queryKey: ['sessions', selectedProject?.id ?? 'all'],
    queryFn: () => fetchActiveSessionsForProject(selectedProject?.id, apiFetch),
    refetchInterval: 5000,
  });

  const { data: statusesData } = useQuery({
    ...statusQueries.list(apiFetch, epic?.projectId),
    enabled: !!epic?.projectId,
  });

  // SubEpics data for SubEpicsBoard
  const { data: subEpicsData, isLoading: subEpicsLoading } = useQuery({
    ...epicQueries.children(apiFetch, epic?.id),
    enabled: !!epic?.id,
  });
  const subEpicsRaw = useMemo(() => subEpicsData?.items || [], [subEpicsData]);

  const requiredSkillSlugs = useMemo(() => {
    const input = epic?.skillsRequired ?? [];
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const slug of input) {
      const normalized = slug.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      ordered.push(normalized);
    }
    return ordered;
  }, [epic?.skillsRequired]);

  const skillResolveKeySlugs = useMemo(
    () => [...requiredSkillSlugs].sort((left, right) => left.localeCompare(right)),
    [requiredSkillSlugs],
  );

  const {
    data: resolvedSkillsData,
    isLoading: skillsResolveLoading,
    isError: skillsResolveError,
  } = useQuery({
    queryKey: ['skills-resolve', skillResolveKeySlugs],
    queryFn: () => resolveSkillSlugs(apiFetch, skillResolveKeySlugs),
    enabled: skillResolveKeySlugs.length > 0,
  });
  const requiredSkills = useMemo(
    () =>
      requiredSkillSlugs.map((slug) => ({
        slug,
        skill: resolvedSkillsData?.[slug] ?? null,
      })),
    [requiredSkillSlugs, resolvedSkillsData],
  );

  const { data: commentsData, isLoading: commentsLoading } = useQuery({
    queryKey: ['epic-comments', epic?.id],
    queryFn: () => fetchEpicComments(epic!.id, apiFetch),
    enabled: !!epic?.id,
    refetchInterval: 30000,
  });

  useEffect(() => {
    if (epic?.projectId) {
      const rootPath =
        selectedProject?.id === epic.projectId ? selectedProject.rootPath : undefined;
      checkPreflight(epic.projectId, rootPath, apiFetch).then(setPreflightResult);
    }
  }, [apiFetch, epic?.projectId, selectedProject?.id, selectedProject?.rootPath]);

  useEffect(() => {
    if (epic) {
      setSelectedAgentId(epic.agentId ?? '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Sync persisted assignee changes only; the unsaved launch selector is disabled by EPIC_LAUNCH_ENABLED.
  }, [epic?.agentId]);

  // A refetch replaces a clean draft, advances the baseline version of a dirty
  // draft whose field did not change, and marks a dirty draft whose field did
  // change as conflicted.
  const [baselines, setBaselines] = useState<DraftBaselines | null>(null);
  // Baselines of another epic (the route changed) are never used.
  const currentBaselines = baselines?.epicId === epic?.id ? baselines : null;
  useEffect(() => {
    if (!epic) return;
    const previous = currentBaselines;
    const title = reconcileDraft(titleDraft, previous?.title ?? null, epic.title, epic.version);
    const description = reconcileDraft(
      descriptionDraft,
      previous?.description ?? null,
      epic.description ?? '',
      epic.version,
    );
    setTitleDraft(title.draft);
    setDescriptionDraft(description.draft);
    setBaselines({ epicId: epic.id, title: title.baseline, description: description.baseline });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Reconcile on stored changes only; typing must not reconcile.
  }, [epic?.id, epic?.version, epic?.title, epic?.description]);
  const titleBaseline = currentBaselines?.title;
  const descriptionBaseline = currentBaselines?.description;

  const resolveDraftConflict = (field: DraftField, keep: 'mine' | 'theirs') => {
    if (!epic || !baselines) return;
    const theirs = baselines[field].theirs;
    if (theirs === null) return;
    if (keep === 'theirs') {
      (field === 'title' ? setTitleDraft : setDescriptionDraft)(theirs.value);
    } else if (field === 'title') {
      setTitleEditing(true);
      titleInputRef.current?.focus();
    }
    setBaselines({
      ...baselines,
      [field]: freshBaseline(theirs.value, theirs.version, keep === 'mine'),
    });
  };

  useEffect(() => {
    if (editMode) {
      setTitleEditing(true);
    }
  }, [editMode]);

  useEffect(() => {
    if (titleEditing && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [titleEditing]);

  // Auto-resize description textarea to fit content
  useEffect(() => {
    const textarea = descriptionTextareaRef.current;
    if (textarea) {
      // Reset height to auto to get the correct scrollHeight
      textarea.style.height = 'auto';
      // Set the height to match the content
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
  }, [descriptionDraft]);

  const launchMutation = useMutation({
    mutationFn: ({
      epicId,
      agentId,
      projectId,
    }: {
      epicId: string;
      agentId: string;
      projectId: string;
    }) => launchSession(epicId, agentId, projectId, apiFetch),
    onSuccess: (data, { projectId }) => {
      toast({
        title: 'Session launched',
        description: 'Session started successfully.',
      });
      const launchedSession: Session = {
        id: data.id,
        epicId: data.epicId ?? null,
        agentId: data.agentId,
        tmuxSessionId: data.tmuxSessionId,
        status: data.status,
        startedAt: data.startedAt,
        endedAt: data.endedAt ?? null,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
      };
      openTerminalWindow(launchedSession, projectId);
      refetchSessions();
      setShowPreflight(false);
    },
    onError: (error: Error) => {
      toast({
        title: 'Launch failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const terminateMutation = useMutation({
    mutationFn: (sessionId: string) => terminateSession(sessionId, apiFetch),
    onSuccess: () => {
      toast({
        title: 'Session terminated',
        description: 'Session stopped successfully.',
      });
      refetchSessions();
    },
    onError: (error: Error) => {
      toast({
        title: 'Termination failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const updateEpicMutation = useMutation({
    mutationFn: (data: Partial<Epic>) => updateEpic(id!, data, apiFetch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: epicQueryKeys.detail(id) });
      queryClient.invalidateQueries({ queryKey: boardCacheKeys.all });
      toast({
        title: 'Epic updated',
        description: 'Changes saved successfully.',
      });
    },
    onError: (error: Error) => {
      toast({
        title: 'Update failed',
        description: error.message,
        variant: 'destructive',
      });
      // The refetch keeps the draft and marks a same-field conflict.
      if (isVersionConflict(error)) {
        queryClient.invalidateQueries({ queryKey: epicQueryKeys.detail(id!) });
      }
    },
  });

  const commentMutation = useMutation({
    mutationFn: (data: { authorName: string; content: string }) =>
      createEpicComment(id!, data, apiFetch),
    onSuccess: () => {
      setCommentForm({ authorName: 'User', content: '' });
      queryClient.invalidateQueries({ queryKey: ['epic-comments', id] });
    },
    onError: (error: Error) => {
      toast({
        title: 'Comment failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const deleteCommentMutation = useMutation({
    mutationFn: (commentId: string) => deleteEpicComment(commentId, apiFetch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['epic-comments', id] });
    },
    onError: (error: Error) => {
      toast({
        title: 'Delete failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const createSubEpicMutation = useMutation({
    mutationFn: (data: { title: string; statusId: string }) =>
      createSubEpic(
        {
          projectId: epic!.projectId,
          parentId: epic!.id,
          ...data,
        },
        apiFetch,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: epicQueryKeys.children(epic?.id) });
      queryClient.invalidateQueries({ queryKey: boardCacheKeys.all });
      toast({
        title: 'Sub-epic created',
        description: 'The sub-epic was added successfully.',
      });
    },
    onError: (error: Error) => {
      toast({
        title: 'Creation failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const deleteSubEpicMutation = useMutation({
    mutationFn: (subEpicId: string) => deleteEpic(subEpicId, apiFetch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: epicQueryKeys.children(epic?.id) });
      queryClient.invalidateQueries({ queryKey: boardCacheKeys.all });
      toast({
        title: 'Sub-epic deleted',
        description: 'The sub-epic was removed.',
      });
    },
    onError: (error: Error) => {
      toast({
        title: 'Delete failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const updateSubEpicMutation = useMutation({
    mutationFn: ({ subEpicId, agentId }: { subEpicId: string; agentId: string | null }) => {
      const subEpic = subEpicsRaw.find((s) => s.id === subEpicId);
      if (!subEpic) throw new Error('Sub-epic not found');
      return updateEpic(subEpicId, { agentId, version: subEpic.version }, apiFetch);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: epicQueryKeys.children(epic?.id) });
      queryClient.invalidateQueries({ queryKey: boardCacheKeys.all });
    },
    onError: (error: Error) => {
      toast({
        title: 'Assignment failed',
        description: error.message,
        variant: 'destructive',
      });
      // The list holds a stale version. The user decides whether to assign again.
      if (epic && isVersionConflict(error)) refreshSubEpics(queryClient, epic.id);
    },
  });

  const deleteThisEpicMutation = useMutation({
    mutationFn: () => deleteEpic(id!, apiFetch),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: boardCacheKeys.all });
      toast({
        title: 'Epic deleted',
        description: 'The epic has been removed.',
      });
      navigate('/board');
    },
    onError: (error: Error) => {
      toast({
        title: 'Delete failed',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const unlinkSourceMutation = useMutation({
    mutationFn: ({ epicId, source }: UnlinkTarget) =>
      unlinkExternalSource(epicId, source.id, apiFetch),
    onSuccess: (_result, { source }) => {
      toast({
        title: 'Task unlinked',
        description: `${externalBoardProviderLabel(source.provider)} ${source.remoteKey} is no longer linked.`,
      });
    },
    onError: (error: Error) => {
      toast({
        title: 'Unlink failed',
        description: error.message,
        variant: 'destructive',
      });
    },
    // This epic's own views refresh at once; the link-change scope hint the
    // server publishes after commit refreshes every other link view.
    onSettled: (_result, _error, { epicId }) => {
      void queryClient.invalidateQueries({ queryKey: epicQueryKeys.detail(epicId) });
      void queryClient.invalidateQueries({ queryKey: epicExternalSourceQueryKeys.detail(epicId) });
    },
  });
  // The page instance survives a change of `/epics/:id`; a confirmation opened
  // for another epic must never act here.
  const openUnlinkTarget = unlinkTarget?.epicId === id ? unlinkTarget : null;
  useEffect(() => {
    setUnlinkTarget(null);
  }, [id]);

  const agents = useMemo(() => agentsData?.items || [], [agentsData]);

  // Map subEpics to include agentId and agentName for display and assignment
  const subEpics = useMemo(
    () =>
      subEpicsRaw.map((subEpic) => ({
        id: subEpic.id,
        title: subEpic.title,
        statusId: subEpic.statusId,
        description: subEpic.description,
        agentId: subEpic.agentId,
        agentName: subEpic.agentId
          ? (agents.find((a) => a.id === subEpic.agentId)?.name ?? null)
          : null,
      })),
    [subEpicsRaw, agents],
  );

  const sortedStatuses = useMemo(
    () => [...(statusesData?.items || [])].sort((a, b) => a.position - b.position),
    [statusesData],
  );
  const currentStatus = epic
    ? (sortedStatuses.find((status) => status.id === epic.statusId) ?? null)
    : null;
  const epicSessions =
    id && sessions
      ? sessions.filter((session) => session.epicId === id && session.status === 'running')
      : [];
  const comments = useMemo(() => {
    const items = commentsData?.items || [];
    return items
      .slice()
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }, [commentsData?.items]);
  const isCommentFormValid = commentForm.content.trim().length > 0;

  const routeWindowContentRef = useRef<HTMLDivElement>(null);
  // Escape dismisses the window only when the keypress targets its content
  // and no title draft is in flight; the title input's own handler cancels
  // editing, and Radix still routes nested dialogs (the highest layer)
  // ahead of this guard.
  const guardRouteWindowEscape = (event: KeyboardEvent) => {
    if (titleEditing) {
      event.preventDefault();
      return;
    }
    const content = routeWindowContentRef.current;
    if (content && event.target instanceof Node && content.contains(event.target)) return;
    event.preventDefault();
  };
  // Storage orders sources by creation time, so items[0] is the canonical
  // link; while unsourced, loading, failed, or integration-denied it is null
  // and no empty switcher renders.
  const firstSource = externalSources.data?.items?.[0] ?? null;
  const taskViewNav = firstSource ? (
    <EpicTaskViewNav
      epicId={id!}
      provider={firstSource.provider}
      activeView="devchain"
      boardReturnState={boardReturnState}
    />
  ) : null;
  const renderWindow = (title: string, description: string, body: ReactNode) => (
    <EpicRouteWindow
      title={title}
      description={description}
      contentRef={routeWindowContentRef}
      onEscapeKeyDown={guardRouteWindowEscape}
      onDismiss={close}
      nav={taskViewNav}
    >
      {body}
    </EpicRouteWindow>
  );

  if (boardUnavailable) {
    return renderWindow(
      'Epic unavailable',
      'The original Board project is unavailable.',
      <p>This epic is unavailable in the current project. Close it to return to the Board.</p>,
    );
  }

  if (!id) {
    return renderWindow(
      'Epic unavailable',
      'The Epic identifier is missing.',
      <div className="flex items-center justify-center py-16">
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>Epic ID not provided</AlertDescription>
        </Alert>
      </div>,
    );
  }

  if (epicLoading) {
    return renderWindow(
      'Loading epic',
      'Resolving this DevChain task.',
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        <span className="ml-2 text-muted-foreground">Loading epic…</span>
      </div>,
    );
  }

  if (!epic) {
    return renderWindow(
      'Epic not found',
      'This DevChain task does not exist or is unavailable.',
      <div className="flex items-center justify-center py-16">
        <Alert variant="destructive">
          <XCircle className="h-4 w-4" />
          <AlertTitle>Not Found</AlertTitle>
          <AlertDescription>Epic not found</AlertDescription>
        </Alert>
      </div>,
    );
  }

  const runPreflightCheck = async (): Promise<boolean> => {
    setShowPreflight(false);
    const rootPath = selectedProject?.id === epic.projectId ? selectedProject.rootPath : undefined;
    const result = await checkPreflight(epic.projectId, rootPath, apiFetch);
    setPreflightResult(result);
    if (!result.success) {
      setShowPreflight(true);
      return false;
    }
    return true;
  };

  const handleLaunchSession = async () => {
    if (!selectedAgentId) {
      toast({
        title: 'No agent selected',
        description: 'Please select an agent before launching',
        variant: 'destructive',
      });
      return;
    }

    if (!preflightResult || !preflightResult.success) {
      const ok = await runPreflightCheck();
      if (!ok) {
        return;
      }
    }

    launchMutation.mutate({ epicId: id, agentId: selectedAgentId, projectId: epic.projectId });
  };

  const handleStatusChange = (value: string) => {
    if (!epic || value === epic.statusId) {
      return;
    }
    updateEpicMutation.mutate({ statusId: value, version: epic.version });
  };

  const handleAgentChange = (value: string) => {
    if (!epic) {
      return;
    }
    const normalized = value === 'none' ? null : value;
    setSelectedAgentId(normalized ?? '');
    if (normalized === (epic.agentId ?? null)) {
      return;
    }
    updateEpicMutation.mutate({ agentId: normalized, version: epic.version });
  };

  const handleCommentChange = (field: 'authorName' | 'content', value: string) => {
    setCommentForm((form) => ({ ...form, [field]: value }));
  };

  const handleCommentSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const authorName = commentForm.authorName.trim() || 'User';
    const content = commentForm.content.trim();
    if (!content) {
      return;
    }
    commentMutation.mutate({ authorName, content });
  };

  const commitTitle = (trigger: 'blur' | 'explicit') => {
    if (
      !titleBaseline ||
      titleBaseline.theirs !== null ||
      (titleBaseline.explicitSave && trigger === 'blur')
    ) {
      setTitleEditing(true);
      return;
    }
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      toast({
        title: 'Title required',
        description: 'Epic title cannot be empty.',
        variant: 'destructive',
      });
      setTitleDraft(titleBaseline.value);
      setTitleEditing(false);
      return;
    }
    setTitleEditing(false);
    if (trimmed === titleBaseline.value) {
      return;
    }
    updateEpicMutation.mutate({ title: trimmed, version: titleBaseline.version });
  };

  const cancelTitleEdit = () => {
    setTitleDraft(epic.title);
    setBaselines((current) =>
      current
        ? {
            ...current,
            title: freshBaseline(epic.title, epic.version),
          }
        : current,
    );
    setTitleEditing(false);
  };

  const descriptionUnsaved =
    descriptionBaseline !== undefined && descriptionDraft.trim() !== descriptionBaseline.value;

  const handleSaveDescription = () => {
    if (!descriptionBaseline || descriptionBaseline.theirs !== null || !descriptionUnsaved) {
      return;
    }
    const trimmed = descriptionDraft.trim();
    updateEpicMutation.mutate({
      description: trimmed || null,
      version: descriptionBaseline.version,
    });
  };

  const handleAddSubEpicSubmit = () => {
    const title = addSubEpicForm.title.trim();
    const statusId = addSubEpicForm.statusId;
    if (!title || !statusId) return;
    createSubEpicMutation.mutate(
      { title, statusId },
      {
        onSuccess: () => {
          setAddSubEpicOpen(false);
          setAddSubEpicForm({ title: '', statusId: '' });
        },
      },
    );
  };

  const handleConfirmDelete = () => {
    if (deleteDialog?.type === 'sub-epic') {
      deleteSubEpicMutation.mutate(deleteDialog.subEpicId);
      return;
    }

    if (deleteDialog?.type === 'epic') {
      deleteThisEpicMutation.mutate();
    }
  };

  const formatDate = (value: string) => new Date(value).toLocaleString();

  return renderWindow(
    epic.title,
    'DevChain task',
    <>
      {/* Unified Header: Title above Controls */}
      <div className="space-y-2">
        {/* Breadcrumb navigation for sub-epics */}
        {breadcrumbItems && <Breadcrumbs items={breadcrumbItems} />}
        {/* Title Row - prominent, editable */}
        <div className="flex items-center gap-3">
          {titleEditing ? (
            <Input
              ref={titleInputRef}
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => commitTitle('blur')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitTitle('explicit');
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelTitleEdit();
                }
              }}
              className="text-3xl font-bold flex-1 min-w-0 border-2 border-primary bg-muted/50"
            />
          ) : (
            <button
              type="button"
              onClick={() => setTitleEditing(true)}
              className="text-left text-3xl font-bold focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 hover:text-muted-foreground transition-colors"
            >
              {epic.title}
            </button>
          )}
          {titleEditing && titleBaseline?.explicitSave && (
            <Button type="button" size="sm" onClick={() => commitTitle('explicit')}>
              Save title
            </Button>
          )}
          {updateEpicMutation.isPending && !titleEditing && (
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          )}
        </div>
        {titleBaseline?.theirs != null && (
          <DraftConflictNotice
            field="title"
            onUseTheirs={() => resolveDraftConflict('title', 'theirs')}
            onKeepMine={() => resolveDraftConflict('title', 'mine')}
          />
        )}

        {/* Controls Row - Status, Agent, Tags */}
        <div className="flex flex-wrap items-end gap-3">
          {/* Status Badge - clickable to open status dropdown */}
          {currentStatus && sortedStatuses.length > 0 ? (
            <Select value={epic.statusId} onValueChange={handleStatusChange}>
              <SelectTrigger className="h-auto w-auto border-0 p-0 shadow-none focus:ring-0 focus:ring-offset-0 [&>svg]:hidden">
                <Badge
                  style={{ backgroundColor: currentStatus.color }}
                  className="text-sm font-medium text-white cursor-pointer hover:opacity-80 transition-opacity"
                >
                  {currentStatus.label}
                </Badge>
              </SelectTrigger>
              <SelectContent>
                {sortedStatuses.map((status) => (
                  <SelectItem key={status.id} value={status.id}>
                    {status.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : currentStatus ? (
            <Badge
              style={{ backgroundColor: currentStatus.color }}
              className="text-sm font-medium text-white"
            >
              {currentStatus.label}
            </Badge>
          ) : null}

          {!epic.parentId &&
            (epic.kind === 'remediation' ? (
              <Badge variant="secondary">Remediation</Badge>
            ) : (
              <EpicKindSelect
                value={epic.kind}
                disabled={updateEpicMutation.isPending}
                onChange={(kind) => {
                  if (kind && kind !== epic.kind)
                    updateEpicMutation.mutate({ kind, version: epic.version });
                }}
              />
            ))}

          {/* Agent Assignment - inline dropdown */}
          {agents.length > 0 && (
            <Select value={epic.agentId ?? 'none'} onValueChange={handleAgentChange}>
              <SelectTrigger
                aria-label="Assignee"
                className="h-auto w-auto border-0 p-0 shadow-none focus:ring-0 focus:ring-offset-0 [&>svg:last-child]:hidden"
              >
                <span className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
                  <User className="h-4 w-4" />
                  <span>
                    {epic.agentId ? agents.find((a) => a.id === epic.agentId)?.name : 'Unassigned'}
                  </span>
                </span>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Unassigned</SelectItem>
                {agents.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* Tags */}
          {visibleTags.map((tag) => (
            <Badge key={tag} variant="outline" className="text-xs">
              {tag}
            </Badge>
          ))}
          <CreateRemediation
            key={epic.id}
            epic={epic}
            projectName={selectedProject?.name}
            className="ml-auto"
          />
        </div>
        {epic.remediates && (
          <RemediationLabel source={epic.remediates} projectId={epic.projectId} />
        )}
      </div>

      {EPIC_LAUNCH_ENABLED && showPreflight && preflightResult && !preflightResult.success && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Preflight Check Failed</AlertTitle>
          <AlertDescription>
            <div className="mt-2 space-y-2">
              {preflightResult.errors?.map((error, idx) => (
                <div key={idx} className="text-sm">
                  <strong>{error.code}:</strong> {error.message}
                  {error.remediation && (
                    <div className="mt-1 text-xs text-muted-foreground">→ {error.remediation}</div>
                  )}
                </div>
              ))}
              {!preflightResult.errors?.length && (
                <div className="text-sm text-muted-foreground">
                  All checks passed recently, but the session could not be launched. Try rerunning
                  preflight or review agent/provider settings.
                </div>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={() => navigate('/settings')}
            >
              Go to Settings
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,2fr)_minmax(260px,1fr)]">
        <div className="space-y-8">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <FileText className="h-5 w-5" />
                Description
              </CardTitle>
              <CardDescription>Describe what this epic is about.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Textarea
                  ref={descriptionTextareaRef}
                  id="epic-description"
                  value={descriptionDraft}
                  onChange={(event) => setDescriptionDraft(event.target.value)}
                  placeholder="Add a description"
                  className="min-h-[200px] resize-none overflow-hidden"
                />
                {descriptionBaseline?.theirs != null && (
                  <DraftConflictNotice
                    field="description"
                    onUseTheirs={() => resolveDraftConflict('description', 'theirs')}
                    onKeepMine={() => resolveDraftConflict('description', 'mine')}
                  />
                )}
                <div className="flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleSaveDescription}
                    disabled={
                      !descriptionUnsaved ||
                      descriptionBaseline?.theirs != null ||
                      updateEpicMutation.isPending
                    }
                  >
                    {updateEpicMutation.isPending && (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    )}
                    Save Description
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <MessageSquare className="h-5 w-5" />
                Comments
              </CardTitle>
              <CardDescription>Share updates and decisions about this epic.</CardDescription>
            </CardHeader>
            <CardContent>
              {commentsLoading ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : comments.length === 0 ? (
                <div className="text-center py-6">
                  <MessageSquare className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
                  <p className="text-sm text-muted-foreground">No comments yet.</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    Add a comment below to share progress or decisions.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {comments.map((comment) => (
                    <div key={comment.id} className="rounded-lg border bg-muted/30 p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <Badge variant="outline">{comment.authorName}</Badge>
                            <span className="text-xs text-muted-foreground">
                              {new Date(comment.createdAt).toLocaleString()}
                            </span>
                          </div>
                          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">
                            {comment.content}
                          </p>
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => deleteCommentMutation.mutate(comment.id)}
                          disabled={deleteCommentMutation.isPending}
                          aria-label="Delete comment"
                        >
                          <Trash2 className="h-4 w-4 text-muted-foreground" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
            <CardFooter>
              <form className="w-full space-y-4" onSubmit={handleCommentSubmit}>
                <Textarea
                  id="comment-content"
                  value={commentForm.content}
                  onChange={(event) => handleCommentChange('content', event.target.value)}
                  placeholder="Share progress, blockers, or decisions"
                  rows={3}
                />
                <div className="flex justify-end">
                  <Button type="submit" disabled={!isCommentFormValid || commentMutation.isPending}>
                    {commentMutation.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    Post Comment
                  </Button>
                </div>
              </form>
            </CardFooter>
          </Card>
        </div>

        <aside className="space-y-8">
          {epicSessions.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Monitor className="h-5 w-5" />
                  Active Sessions ({epicSessions.length})
                </CardTitle>
                <CardDescription>Currently running sessions for this epic.</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  {epicSessions.map((session) => {
                    const agent = agents.find((a) => a.id === session.agentId);
                    return (
                      <div key={session.id} className="rounded-lg border bg-muted/30 p-3 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge variant="default" className="font-mono">
                              {session.id.substring(0, 8)}
                            </Badge>
                            <Badge variant="outline">{session.status}</Badge>
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {new Date(session.startedAt).toLocaleString()}
                          </div>
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="text-xs text-muted-foreground">
                            Agent: {agent?.name ?? 'Unknown'}
                          </span>
                          <div className="flex gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => openTerminalWindow(session, selectedProject?.id)}
                            >
                              <Monitor className="h-4 w-4 mr-2" />
                              Open
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              onClick={() => terminateMutation.mutate(session.id)}
                              disabled={terminateMutation.isPending}
                            >
                              {terminateMutation.isPending ? (
                                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                              ) : (
                                <Square className="h-4 w-4 mr-2" />
                              )}
                              Stop
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          )}

          {EPIC_LAUNCH_ENABLED && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Play className="h-5 w-5" />
                  Launch Agent Session
                </CardTitle>
                <CardDescription>Select an agent to start a new terminal session.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {agents.length === 0 ? (
                  <Alert>
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>No Agents</AlertTitle>
                    <AlertDescription>
                      No agents configured for this project{' '}
                      <Button
                        variant="link"
                        className="p-0 h-auto"
                        onClick={() => navigate('/agents')}
                      >
                        Create an agent
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="space-y-2">
                      <Label htmlFor="session-agent">Select Agent</Label>
                      <Select
                        value={selectedAgentId || 'none'}
                        onValueChange={(value) => setSelectedAgentId(value === 'none' ? '' : value)}
                      >
                        <SelectTrigger id="session-agent">
                          <SelectValue placeholder="Choose an agent" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Select an agent</SelectItem>
                          {agents.map((agent) => (
                            <SelectItem key={agent.id} value={agent.id}>
                              <div className="flex items-center gap-2">
                                <Bot className="h-4 w-4" />
                                {agent.name}
                              </div>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      className="w-full"
                      onClick={handleLaunchSession}
                      disabled={!selectedAgentId || launchMutation.isPending}
                    >
                      {launchMutation.isPending && (
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      )}
                      <Play className="h-4 w-4 mr-2" />
                      Launch Session
                    </Button>
                  </>
                )}
              </CardContent>
              <CardFooter className="flex flex-col gap-2">
                <Button
                  className="w-full"
                  variant="outline"
                  onClick={() => setShowPreflight((current) => !current)}
                  disabled={preflightResult?.success}
                >
                  {showPreflight ? 'Hide Preflight' : 'Run Preflight'}
                </Button>
              </CardFooter>
            </Card>
          )}

          {/* Sub-Epics Board - only show for parent epics */}
          {!epic.parentId && (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    <Layers className="h-5 w-5" />
                    Sub-epics ({subEpics.length})
                  </CardTitle>
                  {sortedStatuses.length > 0 && (
                    <Popover open={addSubEpicOpen} onOpenChange={setAddSubEpicOpen}>
                      <PopoverTrigger asChild>
                        <Button variant="outline" size="sm" className="h-8">
                          <Plus className="h-4 w-4 mr-1" />
                          Add
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-80">
                        <div className="space-y-4">
                          <div className="space-y-2">
                            <h4 className="font-medium text-sm">Add Sub-epic</h4>
                            <p className="text-xs text-muted-foreground">
                              Create a new child work item for this epic.
                            </p>
                          </div>
                          <div className="space-y-3">
                            <div className="space-y-2">
                              <Label htmlFor="sub-epic-title">Title</Label>
                              <Input
                                id="sub-epic-title"
                                placeholder="Enter title..."
                                value={addSubEpicForm.title}
                                onChange={(e) =>
                                  setAddSubEpicForm((f) => ({ ...f, title: e.target.value }))
                                }
                                onKeyDown={(e) => {
                                  if (
                                    e.key === 'Enter' &&
                                    addSubEpicForm.title &&
                                    addSubEpicForm.statusId
                                  ) {
                                    e.preventDefault();
                                    handleAddSubEpicSubmit();
                                  }
                                }}
                              />
                            </div>
                            <div className="space-y-2">
                              <Label htmlFor="sub-epic-status">Status</Label>
                              <Select
                                value={addSubEpicForm.statusId}
                                onValueChange={(value) =>
                                  setAddSubEpicForm((f) => ({ ...f, statusId: value }))
                                }
                              >
                                <SelectTrigger id="sub-epic-status">
                                  <SelectValue placeholder="Select status..." />
                                </SelectTrigger>
                                <SelectContent>
                                  {sortedStatuses.map((status) => (
                                    <SelectItem key={status.id} value={status.id}>
                                      <span className="flex items-center gap-2">
                                        <span
                                          className="h-2 w-2 rounded-full"
                                          style={{ backgroundColor: status.color }}
                                        />
                                        {status.label}
                                      </span>
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setAddSubEpicOpen(false);
                                setAddSubEpicForm({ title: '', statusId: '' });
                              }}
                            >
                              Cancel
                            </Button>
                            <Button
                              size="sm"
                              onClick={handleAddSubEpicSubmit}
                              disabled={
                                !addSubEpicForm.title.trim() ||
                                !addSubEpicForm.statusId ||
                                createSubEpicMutation.isPending
                              }
                            >
                              {createSubEpicMutation.isPending && (
                                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                              )}
                              Add
                            </Button>
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>
                  )}
                </div>
                <CardDescription>Child work items for this epic.</CardDescription>
              </CardHeader>
              <CardContent>
                {subEpicsLoading ? (
                  <div className="flex items-center justify-center py-4">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                ) : sortedStatuses.length === 0 ? (
                  <div className="text-center py-6">
                    <Layers className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
                    <p className="text-sm text-muted-foreground">No statuses configured.</p>
                    <p className="text-xs text-muted-foreground mt-1">
                      Add statuses in Settings to create and track sub-epics.
                    </p>
                  </div>
                ) : (
                  <SubEpicsBoard
                    subEpics={subEpics}
                    statuses={sortedStatuses}
                    agents={agents}
                    onSubEpicClick={(subEpicId) => navigate(`/epics/${subEpicId}`)}
                    onDeleteSubEpic={(subEpicId) =>
                      setDeleteDialog({ type: 'sub-epic', subEpicId })
                    }
                    onAssignAgent={(subEpicId, agentId) => {
                      updateSubEpicMutation.mutate({ subEpicId, agentId });
                    }}
                  />
                )}
              </CardContent>
            </Card>
          )}

          <EpicRelationsCard
            epicId={epic.id}
            epicTitle={epic.title}
            focalProjectId={epic.projectId}
            focalIsRoot={epic.parentId === null}
          />

          {requiredSkillSlugs.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Sparkles className="h-5 w-5" />
                  Required Skills ({requiredSkillSlugs.length})
                </CardTitle>
                <CardDescription>Skills attached to this epic.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {skillsResolveLoading ? (
                  <div className="flex items-center justify-center py-4">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                ) : skillsResolveError ? (
                  <p className="text-sm text-destructive">
                    Failed to resolve skills. Showing slug references only.
                  </p>
                ) : null}

                <div className="space-y-2">
                  {requiredSkills.map(({ slug, skill }) => {
                    const resolvedSkill = skill;
                    const skillFound = Boolean(resolvedSkill && resolvedSkill.id);
                    const displayName =
                      resolvedSkill?.displayName?.trim() || resolvedSkill?.name?.trim() || slug;

                    return (
                      <button
                        key={slug}
                        type="button"
                        disabled={!skillFound}
                        onClick={() => {
                          if (resolvedSkill?.id) {
                            setSelectedSkillId(resolvedSkill.id);
                          }
                        }}
                        className={`w-full rounded-lg border p-3 text-left transition-colors ${
                          skillFound
                            ? 'hover:bg-muted/40 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2'
                            : 'cursor-not-allowed opacity-80'
                        }`}
                      >
                        <div className="space-y-2">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium">{displayName}</p>
                              <p className="truncate text-xs text-muted-foreground">{slug}</p>
                            </div>
                            <Badge variant="outline">
                              {resolvedSkill?.source ?? 'Unknown source'}
                            </Badge>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {skillFound ? (
                              <CategoryBadge category={resolvedSkill?.category ?? null} />
                            ) : (
                              <Badge variant="outline" className="text-muted-foreground">
                                Skill not found
                              </Badge>
                            )}
                            {skillFound ? null : (
                              <span className="text-xs text-muted-foreground">Skill not found</span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          )}

          {epicTime.admitted && (
            <EpicTimeCard
              isRoot={epic.parentId === null}
              summary={epicTime.summary}
              isLoading={epicTime.query.isLoading}
              isError={epicTime.query.isError}
            />
          )}

          <Card>
            <CardHeader>
              <CardTitle>Metadata</CardTitle>
              <CardDescription>Key timeline events.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <span>Created</span>
                <span className="font-medium text-foreground">{formatDate(epic.createdAt)}</span>
              </div>
              {epic.createdBy && (
                <div className="flex items-center justify-between gap-2">
                  <span>Created by</span>
                  <span className="font-medium text-foreground">{epic.createdBy}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span>Last Updated</span>
                <span className="font-medium text-foreground">{formatDate(epic.updatedAt)}</span>
              </div>
              {externalSources.data?.items?.map((source) => {
                const providerLabel = externalBoardProviderLabel(source.provider);
                return (
                  <div key={source.id} className="flex items-center justify-between gap-2">
                    <span>Linked {providerLabel} task</span>
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="truncate font-medium text-foreground">
                        {source.remoteKey}
                      </span>
                      {source.managed ? (
                        <Badge variant="outline" title="Managed subtask sync owns this link.">
                          Synced subtask
                        </Badge>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-muted-foreground hover:text-destructive"
                          aria-label={`Unlink ${providerLabel} ${source.remoteKey}`}
                          disabled={unlinkSourceMutation.isPending}
                          onClick={() => setUnlinkTarget({ epicId: id!, source })}
                        >
                          <Unlink className="mr-1 h-3.5 w-3.5" />
                          Unlink
                        </Button>
                      )}
                    </span>
                  </div>
                );
              })}
            </CardContent>
            <CardFooter>
              <Button
                variant="ghost"
                size="sm"
                className="w-full text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                onClick={() => setDeleteDialog({ type: 'epic' })}
                disabled={deleteThisEpicMutation.isPending}
              >
                {deleteThisEpicMutation.isPending ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 mr-2" />
                )}
                Delete Epic
              </Button>
            </CardFooter>
          </Card>
        </aside>
      </div>
      <SkillDetailDrawer skillId={selectedSkillId} onClose={() => setSelectedSkillId(null)} />
      <ConfirmDialog
        open={deleteDialog !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteDialog(null);
        }}
        title={deleteDialog?.type === 'sub-epic' ? 'Delete sub-epic?' : 'Delete epic?'}
        description={
          deleteDialog?.type === 'sub-epic'
            ? 'Are you sure you want to delete this sub-epic?'
            : 'Are you sure you want to delete this epic? This cannot be undone.'
        }
        confirmText="Delete"
        cancelText="Cancel"
        variant="destructive"
        loading={deleteSubEpicMutation.isPending || deleteThisEpicMutation.isPending}
        onConfirm={handleConfirmDelete}
      />
      <ConfirmDialog
        open={openUnlinkTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUnlinkTarget(null);
        }}
        title="Unlink task?"
        description={
          openUnlinkTarget
            ? `Unlink ${externalBoardProviderLabel(openUnlinkTarget.source.provider)} ${openUnlinkTarget.source.remoteKey}? Remote subtasks stay in ${externalBoardProviderLabel(openUnlinkTarget.source.provider)} and DevChain stops updating them.`
            : ''
        }
        confirmText="Unlink"
        cancelText="Cancel"
        variant="destructive"
        loading={unlinkSourceMutation.isPending}
        onConfirm={() => {
          if (openUnlinkTarget) unlinkSourceMutation.mutate(openUnlinkTarget);
        }}
      />
    </>,
  );
}
