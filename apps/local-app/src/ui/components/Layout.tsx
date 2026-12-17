import { ReactNode, useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, matchPath, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSelectedProject } from '../hooks/useProjectSelection';
import { useProjectActivityReporter } from '../hooks/useProjectActivityReporter';
import { preloadReviewsPage } from '../pages/ReviewsPage.lazy';
import { SettingsSwitcher } from '../pages/settings/SettingsLinks';
import { resolveSettings, settingsHref } from '../pages/settings/settingsNavigation';
import { OperatorHelperApprovalModal } from '../pages/settings/operator-mcp/OperatorHelperApprovalModal';
import { VaultRequestModal } from '../pages/vault/VaultRequestModal';
import { Button } from './ui/button';
import { HeaderTrackTarget } from './shared/HeaderTrackSwitcher';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { GithubStarPrompt } from './GithubStarPrompt';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Breadcrumbs, ToastHost, EpicSearchInput, type BreadcrumbItem } from './shared';
import {
  TerminalDock,
  OPEN_TERMINAL_DOCK_EVENT,
  TERMINAL_SESSIONS_QUERY_KEY,
} from './terminal-dock';
import {
  TerminalWindowsProvider,
  TerminalWindowsLayer,
  useTerminalWindowManager,
  useTerminalWindows,
} from '../terminal-windows';
import { useAppSocket } from '../hooks/useAppSocket';
import { isTerminalControl, terminalBlockedByDialog } from './terminal/terminal-controls';
import { TerminalDrafts } from './terminal/useFormImageDraft';
import { TerminalQuestionsProvider } from './terminal/questions/TerminalQuestionsProvider';
import { ProjectGate, RemoteBadge, unusableRemote } from './BackendBoundary';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { useToast } from '../hooks/use-toast';
import { AutoCompactEnableModal } from './shared/AutoCompactEnableModal';
import { BreadcrumbsProvider, useBreadcrumbs } from '../hooks/useBreadcrumbs';
import { useRuntime, useRuntimeSync } from '../hooks/useRuntime';
import { useEpicRelationsSync } from '../hooks/useEpicRelationsSync';
import { useEpicTimeScopeSync } from '../hooks/useEpicTimeScopeSync';
import { useUnsignedDeviceNotice } from '../hooks/useUnsignedDeviceNotice';
import { CloudStatusIndicator } from './cloud/CloudStatusIndicator';
import { RemoteMetricsStrip } from './remote-metrics/RemoteMetricsStrip';
import { RemoteSyncIndicator } from './remote-metrics/RemoteSyncIndicator';
import { useOptionalBackend } from '../lib/backend-context';
import { cn } from '../lib/utils';
import { TONE_CLASSES } from '../lib/status-tone';
import { fetchPreflightChecks } from '../lib/preflight';
import { HOME_BACKEND, apiFetch } from '../lib/api-transport';
import { healthQueries } from '../lib/health';
import { fetchActiveSessions, type ActiveSession } from '../lib/sessions';
import { isRollbackHeld, onRollbackHoldReleased } from '../lib/rollback-holds';
import type { WsEnvelope } from '../lib/socket';
import {
  Menu,
  X,
  ChevronDown,
  ChevronLeft,
  FolderOpen,
  FileText,
  Users,
  Server,
  Bot,
  LayoutGrid,
  Settings,
  Layers,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Loader2,
  AlertCircle,
  Keyboard,
  Activity,
  Inbox,
  MessageSquare,
  Moon,
  Waves,
  Zap,
  Package,
  Sparkles,
  GitCompareArrows,
  UsersRound,
  Cloud,
  Bell,
  KeyRound,
} from 'lucide-react';
import {
  ThemeSelect,
  type ThemeValue,
  getStoredTheme,
  DEFAULT_THEME,
} from '@/ui/components/ThemeSelect';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/components/ui/popover';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';

interface LayoutProps {
  children: ReactNode;
}

interface NavItem {
  label: string;
  path: string;
  icon: typeof FolderOpen;
  /** Temporarily hide this item from the sidebar without removing its route or shortcuts. */
  hidden?: boolean;
  /** Only show this item when gated Cloud UI features are enabled. */
  cloudUiOnly?: boolean;
  matchesSearch?: (search: string) => boolean;
  waitsForRuntime?: boolean;
  headingHint?: string;
}

interface NavSection {
  id: string;
  title?: string;
  collapsible: boolean;
  items: NavItem[];
}

interface RegistryUpdateStatusResult {
  hasUpdate: boolean;
}

interface RegistryUpdateStatusResponse {
  state: 'pending' | 'complete' | 'skipped';
  results?: RegistryUpdateStatusResult[];
}

interface KeyboardShortcut {
  keys: string;
  description: string;
  cloudUiOnly?: boolean;
}

function isNotificationsSection(search: string) {
  return new URLSearchParams(search).get('section') === 'notifications';
}

// Grouped navigation sections for collapsible sidebar
const navSections: NavSection[] = [
  {
    id: 'core',
    collapsible: false,
    items: [
      { label: 'Projects', path: '/projects', icon: FolderOpen },
      { label: 'Chat', path: '/chat', icon: MessageSquare, waitsForRuntime: true },
      { label: 'Board', path: '/board', icon: LayoutGrid },
      { label: 'Reviews', path: '/reviews', icon: GitCompareArrows, waitsForRuntime: true },
      { label: 'Registry', path: '/registry', icon: Package },
      { label: 'Skills', path: '/skills', icon: Sparkles },
      {
        label: 'Plugins',
        path: '/plugins',
        icon: Package,
        headingHint: 'Policy changes don’t install plugins.',
      },
      {
        label: 'Notifications',
        path: '/cloud?section=notifications',
        icon: Bell,
        cloudUiOnly: true,
        matchesSearch: isNotificationsSection,
      },
    ],
  },
  {
    id: 'project-config',
    title: 'Project Config',
    collapsible: true,
    items: [
      { label: 'Agents', path: '/agents', icon: Bot },
      { label: 'Teams', path: '/teams', icon: UsersRound },
      { label: 'Profiles', path: '/profiles', icon: Users },
      { label: 'Prompts', path: '/prompts', icon: FileText },
      { label: 'Statuses', path: '/statuses', icon: Layers },
    ],
  },
  {
    id: 'system',
    title: 'System',
    collapsible: true,
    items: [
      { label: 'Providers', path: '/providers', icon: Server },
      { label: 'Vault', path: '/vault', icon: KeyRound },
      { label: 'Events', path: '/events', icon: Activity },
      { label: 'Messages', path: '/messages', icon: Inbox },
      { label: 'Automation', path: '/automation', icon: Zap },
      {
        label: 'Cloud',
        path: '/cloud',
        icon: Cloud,
        cloudUiOnly: true,
        matchesSearch: (search) => !isNotificationsSection(search),
      },
      { label: 'Settings', path: '/settings', icon: Settings },
    ],
  },
];

const SHORTCUTS: KeyboardShortcut[] = [
  { keys: 'g p', description: 'Go to Projects' },
  { keys: 'g c', description: 'Go to Chat' },
  { keys: 'g b', description: 'Go to Board' },
  { keys: 'g r', description: 'Go to Reviews' },
  { keys: 'g l', description: 'Go to Cloud', cloudUiOnly: true },
  { keys: 'g n', description: 'Go to Notifications', cloudUiOnly: true },
  { keys: 'g t', description: 'Go to Teams' },
  { keys: 't', description: 'Toggle terminal dock' },
  { keys: 'Alt+Shift+X', description: 'Toggle all terminal windows' },
  { keys: 'Alt + `', description: 'Cycle terminal windows' },
  { keys: 'Enter', description: 'Focus active terminal input' },
  { keys: 'Alt+Shift+P', description: 'Open inline terminal custom prompts' },
  { keys: '/', description: 'Focus page search' },
  { keys: 'Cmd/Ctrl + ?', description: 'Open shortcuts help' },
];

// Derive routeLabelMap from navSections for breadcrumbs
const routeLabelMap = navSections
  .flatMap((section) => section.items)
  .reduce<Record<string, string>>((acc, item) => {
    const key = item.path.replace(/^\//, '');
    acc[key] = item.label;
    return acc;
  }, {});

// Map routes that don't have nav items to their parent/related pages
const routeRedirectMap: Record<string, { label: string; href: string }> = {
  epics: { label: 'Board', href: '/board' },
};

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'devchain:sidebarCollapsed';
const DOCK_EXPANDED_STORAGE_KEY = 'devchain:dockExpanded';
const OPEN_SESSIONS_STORAGE_KEY = 'devchain:terminalOpenSessionIds';

const preflightStatusStyles = {
  pass: `${TONE_CLASSES.ok} hover:bg-status-ok/20`,
  warn: `${TONE_CLASSES.warn} hover:bg-status-warn/20`,
  fail: `${TONE_CLASSES.error} hover:bg-destructive/20`,
} as const;

const preflightDotStyles = {
  pass: 'bg-status-ok',
  warn: 'bg-status-warn',
  fail: 'bg-destructive',
} as const;

const preflightIcons = {
  pass: CheckCircle2,
  warn: AlertTriangle,
  fail: XCircle,
} as const;

/**
 * Home-owned replacement for the terminal dock while its remote is unusable: the reason
 * on the left, the dock's remote slot (metrics strip, compact Cloud icon) on the right. Renders
 * no TerminalDock and starts no session queries — those belong to the gated dock.
 */
function RemoteGateStatusRow({ reason, children }: { reason: string; children: ReactNode }) {
  return (
    <div
      role="alert"
      data-testid="remote-status-row"
      className="flex h-12 items-center justify-between gap-3 border-t border-border bg-shell px-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0 text-status-warn" aria-hidden="true" />
        <span className="truncate text-sm text-muted-foreground">{reason}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

export function Layout(props: LayoutProps) {
  const { selectedProjectId } = useSelectedProject();
  const backend = useOptionalBackend();
  const ready =
    !backend || (backend.ready && !(backend.activeRemote && unusableRemote(backend.activeRemote)));
  return (
    <BreadcrumbsProvider>
      <TerminalWindowsProvider key={selectedProjectId}>
        <TerminalQuestionsProvider projectId={ready ? (selectedProjectId ?? null) : null}>
          <LayoutShell {...props} />
          <TerminalWindowsLayer />
        </TerminalQuestionsProvider>
      </TerminalWindowsProvider>
    </BreadcrumbsProvider>
  );
}

function LayoutShell({ children }: LayoutProps) {
  const [trackTarget, setTrackTarget] = useState<HTMLDivElement | null>(null);
  const { cloudUiEnabled, runtimeInfo, runtimeLoading } = useRuntime();
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const activeRemote = useOptionalBackend()?.activeRemote ?? null;
  const {
    workspaces = [],
    selectedWorkspaceId,
    setSelectedWorkspaceId,
    projects,
    projectsLoading,
    projectsError,
    refetchProjects,
    selectedProjectId,
    selectedProject,
    setSelectedProjectId,
  } = useSelectedProject();
  // A remote project's dock shows the VM metrics, the file sync status and a compact Cloud
  // icon instead of the email.
  const remoteDockSlot = activeRemote && (
    <>
      <RemoteMetricsStrip remoteId={activeRemote.id} remoteName={activeRemote.name} />
      {selectedProjectId && (
        <RemoteSyncIndicator projectId={selectedProjectId} cloudUiEnabled={cloudUiEnabled} />
      )}
      {cloudUiEnabled && <CloudStatusIndicator compact />}
    </>
  );
  useEpicRelationsSync(selectedWorkspaceId);
  useEpicTimeScopeSync(selectedWorkspaceId);
  useRuntimeSync();
  useUnsignedDeviceNotice();
  useProjectActivityReporter(selectedProjectId);
  const { toast } = useToast();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (window.innerWidth < 1024) return false;
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showThemeTerminalNotice, setShowThemeTerminalNotice] = useState(false);
  const [theme, setTheme] = useState<ThemeValue>(() => {
    if (typeof window === 'undefined') return DEFAULT_THEME;
    return getStoredTheme() ?? DEFAULT_THEME;
  });
  const [dockExpanded, setDockExpanded] = useState<boolean>(() => {
    if (typeof window === 'undefined') {
      return false;
    }
    const stored = window.localStorage.getItem(DOCK_EXPANDED_STORAGE_KEY);
    return stored === 'true';
  });
  const [dockSessions, setDockSessions] = useState<ActiveSession[]>([]);

  // Section collapse state - collapsible sections start collapsed
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({
    'project-config': true,
    system: true,
  });

  // Registry update indicator state
  const [hasRegistryUpdates, setHasRegistryUpdates] = useState(false);
  const [autoCompactRec, setAutoCompactRec] = useState<{
    providerId: string;
    providerName: string;
    bootId: string;
  } | null>(null);
  const themeWarnedBootIdsRef = useRef<Set<string>>(new Set());

  const handleThemeChange = useCallback(
    (nextTheme: ThemeValue) => {
      setTheme(nextTheme);

      const bootId = runtimeInfo?.bootId;
      if (!bootId) return;

      if (themeWarnedBootIdsRef.current.has(bootId)) return;

      const storageKey = `devchain:theme-warning-shown:${bootId}`;
      try {
        if (localStorage.getItem(storageKey) === 'true') {
          themeWarnedBootIdsRef.current.add(bootId);
          return;
        }
      } catch {
        // localStorage unavailable — continue to async check
      }

      // Mark immediately to prevent duplicate notices from concurrent fetches
      themeWarnedBootIdsRef.current.add(bootId);

      fetchActiveSessions(selectedProjectId ?? undefined, fetchFn)
        .then((sessions) => {
          const hasRunning = sessions.some((s) => s.status === 'running');
          if (!hasRunning) {
            themeWarnedBootIdsRef.current.delete(bootId);
            return;
          }

          try {
            localStorage.setItem(storageKey, 'true');
          } catch {
            // in-memory set already holds the bootId
          }

          setShowThemeTerminalNotice(true);
        })
        .catch(() => {
          themeWarnedBootIdsRef.current.delete(bootId);
        });
    },
    [runtimeInfo?.bootId, selectedProjectId, fetchFn],
  );

  const savedDrafts = useContext(TerminalDrafts);
  useAppSocket({
    message: (envelope: WsEnvelope) => {
      if (
        envelope.topic === 'sessions' &&
        (envelope.type === 'stopped' || envelope.type === 'started')
      ) {
        const id = (envelope.payload as { sessionId?: string })?.sessionId;
        if (id && savedDrafts) {
          savedDrafts.get(id)?.form.dispose();
          savedDrafts.delete(id);
        }
      }
      if (envelope.topic !== 'system' || envelope.type !== 'session_recommendation') {
        return;
      }

      const payload =
        envelope.payload && typeof envelope.payload === 'object'
          ? (envelope.payload as Record<string, unknown>)
          : null;
      if (!payload || payload.reason !== 'claude_auto_compact_disabled') {
        return;
      }
      if (payload.silent === true) {
        return;
      }

      const providerId = typeof payload.providerId === 'string' ? payload.providerId : '';
      if (!providerId) return;

      const providerName =
        typeof payload.providerName === 'string' ? payload.providerName : 'Claude';
      const bootId = typeof payload.bootId === 'string' ? payload.bootId : '';

      // Show-once: check localStorage to avoid repeat recommendations.
      // When bootId is present, suppress only if stored value matches current bootId
      // (server restart generates a new bootId → modal re-appears).
      // When bootId is absent (backward compat), fall back to any-truthy check.
      const storageKey = `devchain:autoCompact:recommended:${providerId}`;
      if (bootId && localStorage.getItem(storageKey) === bootId) return;
      if (!bootId && localStorage.getItem(storageKey)) return;

      setAutoCompactRec({ providerId, providerName, bootId });
    },
  });

  // Fetch backend-computed registry update status.
  const { data: registryUpdateStatus } = useQuery({
    queryKey: ['registry-update-status'],
    queryFn: async (): Promise<RegistryUpdateStatusResponse> => {
      const response = await apiFetch('/api/registry/update-status', undefined, {
        backend: HOME_BACKEND,
      });
      if (!response.ok) {
        return { state: 'skipped', results: [] };
      }

      const data = (await response.json()) as Partial<RegistryUpdateStatusResponse>;
      if (data.state !== 'pending' && data.state !== 'complete' && data.state !== 'skipped') {
        return { state: 'skipped', results: [] };
      }

      return {
        state: data.state,
        results: Array.isArray(data.results)
          ? data.results.filter(
              (result): result is RegistryUpdateStatusResult =>
                !!result && typeof result === 'object' && typeof result.hasUpdate === 'boolean',
            )
          : [],
      };
    },
    refetchInterval: (query) => {
      const data = query.state.data as RegistryUpdateStatusResponse | undefined;
      return data?.state === 'pending' ? 5000 : false;
    },
  });

  // Apply backend result to nav badge state.
  useEffect(() => {
    if (!registryUpdateStatus || registryUpdateStatus.state !== 'complete') {
      return;
    }

    setHasRegistryUpdates(
      registryUpdateStatus.results?.some((result) => result.hasUpdate) ?? false,
    );
  }, [registryUpdateStatus]);

  // Clear update indicator when navigating to Registry page
  useEffect(() => {
    if (location.pathname === '/registry' || location.pathname.startsWith('/registry/')) {
      setHasRegistryUpdates(false);
    }
  }, [location.pathname]);

  const availableShortcuts = useMemo(
    () =>
      SHORTCUTS.filter((shortcut) => {
        if (shortcut.cloudUiOnly && !cloudUiEnabled) return false;
        return true;
      }),
    [cloudUiEnabled],
  );
  const visibleNavSections = useMemo(() => {
    return navSections.map((section) => {
      const filtered = section.items.filter((item) => {
        if (item.hidden) return false;
        if (item.cloudUiOnly && !cloudUiEnabled) return false;
        return true;
      });
      return filtered.length === section.items.length ? section : { ...section, items: filtered };
    });
  }, [cloudUiEnabled]);

  // Toggle section collapse state
  const toggleSection = useCallback((sectionId: string) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [sectionId]: !prev[sectionId],
    }));
  }, []);

  const openTerminalWindow = useTerminalWindowManager();
  const {
    windows: terminalWindows,
    closeWindow,
    focusedWindowId,
    focusWindow,
    minimizeWindow,
    restoreWindow,
  } = useTerminalWindows();
  const restoredWindowsRef = useRef(false);
  const lastKeyRef = useRef<{ key: string; timestamp: number } | null>(null);
  const usedShortcutsRef = useRef<Set<string>>(new Set());

  const announceShortcut = useCallback(
    (id: string, description: string) => {
      if (usedShortcutsRef.current.has(id)) {
        return;
      }
      usedShortcutsRef.current.add(id);
      toast({
        title: 'Shortcut activated',
        description,
      });
    },
    [toast],
  );

  const toggleTerminalDock = useCallback(() => {
    setDockExpanded((prev) => !prev);
  }, []);

  const focusPrimarySearch = useCallback(() => {
    const searchElement = document.querySelector<HTMLElement>('[data-shortcut="primary-search"]');
    if (searchElement) {
      searchElement.focus();
      announceShortcut('slash-search', 'Focused page search (shortcut /)');
    } else {
      toast({
        title: 'Search unavailable',
        description: 'This page does not expose a primary search input.',
      });
    }
  }, [announceShortcut, toast]);

  const handleAutoCompactEnabled = useCallback(() => {
    if (autoCompactRec) {
      localStorage.setItem(
        `devchain:autoCompact:recommended:${autoCompactRec.providerId}`,
        autoCompactRec.bootId || 'true',
      );
    }
    toast({
      title: 'Auto-compact enabled',
      description: 'Future Claude sessions will use auto-compact for better context management.',
    });
    setAutoCompactRec(null);
  }, [autoCompactRec, toast]);

  const handleAutoCompactSkipped = useCallback(() => {
    if (autoCompactRec) {
      localStorage.setItem(
        `devchain:autoCompact:recommended:${autoCompactRec.providerId}`,
        autoCompactRec.bootId || 'true',
      );
    }
    setAutoCompactRec(null);
  }, [autoCompactRec]);

  // Persist sidebar collapsed state
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? 'true' : 'false');
  }, [sidebarCollapsed]);

  // Force-expand sidebar on small screens to prevent mobile UX trap
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia('(min-width: 1024px)');
    const handler = (e: MediaQueryListEvent) => {
      if (!e.matches) setSidebarCollapsed(false);
    };
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    window.localStorage.setItem(DOCK_EXPANDED_STORAGE_KEY, dockExpanded ? 'true' : 'false');
  }, [dockExpanded]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleOpenDock = () => setDockExpanded(true);
    window.addEventListener(OPEN_TERMINAL_DOCK_EVENT, handleOpenDock);
    return () => {
      window.removeEventListener(OPEN_TERMINAL_DOCK_EVENT, handleOpenDock);
    };
  }, [setDockExpanded]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTerminalControl(event.target) || terminalBlockedByDialog())
        return;
      const target = event.target as HTMLElement | null;
      if (
        event.key === 'Enter' &&
        target?.closest('button, a, [role="button"], [data-terminal-status]')
      )
        return;
      const tagName = target?.tagName ?? '';
      const isEditable =
        target?.isContentEditable ||
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT';

      const visibleWindows = terminalWindows.filter((window) => !window.minimized);
      const focusedWindow = focusedWindowId
        ? terminalWindows.find((window) => window.id === focusedWindowId)
        : null;

      // Alt+Shift+X: Toggle all terminal windows (minimize if any visible, restore if all minimized)
      if (
        !isEditable &&
        event.altKey &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        event.code === 'KeyX'
      ) {
        if (terminalWindows.length === 0) {
          return;
        }

        event.preventDefault();
        const allMinimized = visibleWindows.length === 0;

        if (allMinimized) {
          // All minimized: restore all
          terminalWindows.forEach((w) => restoreWindow(w.id));
        } else {
          // Some visible: minimize all
          visibleWindows.forEach((w) => minimizeWindow(w.id));
        }
        return;
      }

      if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === '`') {
        if (visibleWindows.length > 0) {
          event.preventDefault();
          const sortedWindows = [...visibleWindows].sort((a, b) => a.zIndex - b.zIndex);
          if (!focusedWindow) {
            const nextWindow = sortedWindows[sortedWindows.length - 1];
            focusWindow(nextWindow.id);
            toast({
              title: 'Window focused',
              description: nextWindow.title,
            });
          } else {
            const currentIndex = sortedWindows.findIndex(
              (window) => window.id === focusedWindow.id,
            );
            const nextWindow =
              currentIndex === -1 || currentIndex === sortedWindows.length - 1
                ? sortedWindows[0]
                : sortedWindows[currentIndex + 1];
            focusWindow(nextWindow.id);
            toast({
              title: 'Window focused',
              description: nextWindow.title,
            });
          }
        }
        return;
      }

      const now = Date.now();
      if (lastKeyRef.current && now - lastKeyRef.current.timestamp > 1000) {
        lastKeyRef.current = null;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === '?') {
        event.preventDefault();
        setShowShortcuts(true);
        announceShortcut('open-help', 'Opened keyboard shortcuts (Cmd/Ctrl + ?)');
        return;
      }

      if (isEditable) {
        if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === 'Enter') {
          if (focusedWindow?.handle?.focus) {
            event.preventDefault();
            focusedWindow.handle.focus();
            toast({
              title: 'Terminal focused',
              description: focusedWindow.title,
            });
          }
        }
        return;
      }

      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === 'Enter') {
        if (focusedWindow?.handle?.focus) {
          event.preventDefault();
          focusedWindow.handle.focus();
          toast({
            title: 'Terminal focused',
            description: focusedWindow.title,
          });
          return;
        }
      }

      if (event.key === 'g' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        lastKeyRef.current = { key: 'g', timestamp: now };
        return;
      }

      if (
        (event.key === 'p' ||
          event.key === 'b' ||
          event.key === 'c' ||
          event.key === 'r' ||
          event.key === 'l' ||
          event.key === 'n') &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        if (lastKeyRef.current?.key === 'g' && now - lastKeyRef.current.timestamp < 1000) {
          event.preventDefault();
          if (event.key === 'p') {
            navigate('/projects');
            announceShortcut('nav-projects', 'Navigated to Projects (shortcut g p)');
          } else if (event.key === 'b') {
            navigate('/board');
            announceShortcut('nav-board', 'Navigated to Board (shortcut g b)');
          } else if (event.key === 'c') {
            navigate('/chat');
            announceShortcut('nav-chat', 'Navigated to Chat (shortcut g c)');
          } else if (event.key === 'r') {
            navigate('/reviews');
            announceShortcut('nav-reviews', 'Navigated to Reviews (shortcut g r)');
          } else if (event.key === 'l' && cloudUiEnabled) {
            navigate('/cloud');
            announceShortcut('nav-cloud', 'Navigated to Cloud (shortcut g l)');
          } else if (event.key === 'n' && cloudUiEnabled) {
            navigate('/cloud?section=notifications');
            announceShortcut('nav-notifications', 'Navigated to Notifications (shortcut g n)');
          }
        }
        lastKeyRef.current = null;
        return;
      }

      if (
        event.key === 't' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        lastKeyRef.current?.key === 'g' &&
        now - lastKeyRef.current.timestamp < 1000
      ) {
        event.preventDefault();
        navigate('/teams');
        announceShortcut('nav-teams', 'Navigated to Teams (shortcut g t)');
        lastKeyRef.current = null;
        return;
      }

      if (event.key === 't' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        toggleTerminalDock();
        return;
      }

      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        focusPrimarySearch();
        lastKeyRef.current = null;
        return;
      }

      lastKeyRef.current = null;
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    announceShortcut,
    focusPrimarySearch,
    focusWindow,
    focusedWindowId,
    minimizeWindow,
    navigate,
    cloudUiEnabled,
    restoreWindow,
    terminalWindows,
    toast,
    toggleTerminalDock,
  ]);

  const matchedItem = visibleNavSections
    .flatMap((section) => section.items)
    .find(
      (item) =>
        matchPath(item.path.split('?')[0], location.pathname) &&
        (!item.matchesSearch || item.matchesSearch(location.search)),
    );

  const isActive = (item: NavItem) => {
    if (matchedItem) return item === matchedItem;
    if (item.matchesSearch) return false;
    // Epic detail pages are reached from the board, so they keep it active.
    if (item.path === '/board' && matchPath('/epics/:id', location.pathname)) return true;
    return !!matchPath({ path: item.path, end: false }, location.pathname);
  };

  const toggleSidebar = () => setSidebarOpen(!sidebarOpen);
  const toggleCollapse = () => setSidebarCollapsed(!sidebarCollapsed);
  const hasProjects = projects.length > 0;
  const projectPath = selectedProject?.rootPath;
  const { items: breadcrumbItems } = useBreadcrumbs();
  const waitingForRuntime = runtimeLoading && matchedItem?.waitsForRuntime;
  const primaryItem = breadcrumbItems.length || waitingForRuntime ? undefined : matchedItem;
  const inSettings = primaryItem?.path === '/settings';
  const currentSetting = inSettings ? resolveSettings(location).item : null;
  const settingsIndex = inSettings ? settingsHref(location, null) : '/settings';
  const checksHref =
    currentSetting?.key === 'checks'
      ? location
      : inSettings
        ? settingsHref(location, 'checks')
        : '/settings?section=system';
  const breadcrumbs = useMemo(() => {
    if (currentSetting)
      return [{ label: 'Settings', href: settingsIndex }, { label: currentSetting.label }];
    if (breadcrumbItems.length) return breadcrumbItems;
    if (primaryItem) return [{ label: primaryItem.label }];
    return buildFallbackBreadcrumbs(location.pathname);
  }, [breadcrumbItems, primaryItem, location.pathname, currentSetting, settingsIndex]);

  const {
    data: preflightResult,
    isFetching: preflightFetching,
    isError: preflightError,
  } = useQuery({
    queryKey: ['preflight', projectPath ?? 'global'],
    queryFn: () => fetchPreflightChecks(projectPath),
    staleTime: 60000,
  });

  // Fetch app version from health endpoint
  const { data: healthData } = useQuery(healthQueries.check());
  const appVersion = healthData?.version;

  const preflightStatus = preflightResult?.overall;
  const PreflightIcon = preflightStatus ? preflightIcons[preflightStatus] : AlertCircle;
  const preflightBadgeClass = preflightStatus
    ? preflightStatusStyles[preflightStatus]
    : preflightError
      ? preflightStatusStyles.fail
      : 'border-border text-muted-foreground hover:bg-muted';
  const preflightBadgeLabel = preflightStatus
    ? `Preflight ${preflightStatus.toUpperCase()}`
    : preflightError
      ? 'Preflight ERROR'
      : 'Preflight CHECKING';
  const preflightTooltipTarget = selectedProject?.name ?? 'system';
  const preflightTooltip = preflightResult
    ? `Preflight status for ${preflightTooltipTarget} • Checked ${new Date(preflightResult.timestamp).toLocaleTimeString()}`
    : preflightError
      ? `Failed to fetch preflight status for ${preflightTooltipTarget}`
      : `Fetching preflight status for ${preflightTooltipTarget}`;
  const preflightDotClass = preflightStatus
    ? preflightDotStyles[preflightStatus]
    : preflightError
      ? 'bg-destructive'
      : 'bg-muted-foreground';
  const preflightFooterTextClass = preflightStatus
    ? preflightStatus === 'pass'
      ? 'text-status-ok'
      : preflightStatus === 'warn'
        ? 'text-status-warn'
        : 'text-destructive'
    : preflightError
      ? 'text-destructive'
      : 'text-muted-foreground';

  const handleProjectChange = (projectId: string) => {
    setSelectedProjectId(projectId);
  };

  /** Sessions whose rollback hold ended and whose fresh list is not applied yet, with counts. */
  const reconcilingSessionIdsRef = useRef(new Map<string, number>());
  const handleDockSessionsChange = useCallback(
    (sessionsList: ActiveSession[]) => {
      setDockSessions(sessionsList);
      const sessionIds = new Set(sessionsList.map((session) => session.id));
      terminalWindows.forEach((window) => {
        if (
          window.sessionId &&
          !sessionIds.has(window.sessionId) &&
          !isRollbackHeld(window.sessionId) &&
          !reconcilingSessionIdsRef.current.has(window.sessionId)
        ) {
          closeWindow(window.id);
        }
      });
    },
    [closeWindow, terminalWindows],
  );

  // A rollback hold hides only the lists that arrived during it, so its end gets a fresh list.
  // Until that list is applied, a cached list from the stopped state must not close the window.
  // `fetchQuery` also runs while the dock query is disabled (collapsed dock).
  const handleDockSessionsChangeRef = useRef(handleDockSessionsChange);
  handleDockSessionsChangeRef.current = handleDockSessionsChange;
  useEffect(() => {
    let active = true;
    const unsubscribe = onRollbackHoldReleased((sessionId) => {
      const reconciling = reconcilingSessionIdsRef.current;
      reconciling.set(sessionId, (reconciling.get(sessionId) ?? 0) + 1);
      const endReconcile = () => {
        const count = (reconciling.get(sessionId) ?? 1) - 1;
        if (count > 0) reconciling.set(sessionId, count);
        else reconciling.delete(sessionId);
      };
      const queryKey = [...TERMINAL_SESSIONS_QUERY_KEY, selectedProjectId ?? 'all'] as const;
      void (async () => {
        let sessions: ActiveSession[];
        try {
          // A poll sent while the row was stopped must not land after this list.
          await queryClient.cancelQueries({ queryKey });
          sessions = await queryClient.fetchQuery({
            queryKey,
            queryFn: () => fetchActiveSessions(selectedProjectId ?? undefined, fetchFn),
            staleTime: 0,
          });
        } finally {
          endReconcile();
        }
        // A list of the project or backend that the user left must not close current windows.
        if (!active) return;
        handleDockSessionsChangeRef.current(sessions);
      })().catch(() => undefined);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [fetchFn, queryClient, selectedProjectId]);

  const handleDockSessionTerminated = useCallback(
    (sessionId: string) => {
      closeWindow(sessionId);
    },
    [closeWindow],
  );

  const openSessionIds = useMemo(
    () =>
      terminalWindows
        .filter((window) => window.sessionId)
        .map((window) => window.sessionId!)
        .sort(),
    [terminalWindows],
  );

  const activeWindowSessionId = useMemo(() => {
    if (!focusedWindowId) {
      return null;
    }
    const focusedWindow = terminalWindows.find((window) => window.id === focusedWindowId);
    return focusedWindow?.sessionId ?? null;
  }, [focusedWindowId, terminalWindows]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    window.localStorage.setItem(OPEN_SESSIONS_STORAGE_KEY, JSON.stringify(openSessionIds));
  }, [openSessionIds]);

  useEffect(() => {
    if (restoredWindowsRef.current) {
      return;
    }
    if (!dockSessions.length) {
      return;
    }
    if (typeof window === 'undefined') {
      return;
    }

    const persisted = window.localStorage.getItem(OPEN_SESSIONS_STORAGE_KEY);
    if (!persisted) {
      restoredWindowsRef.current = true;
      return;
    }

    try {
      const storedSessionIds = JSON.parse(persisted) as string[];
      storedSessionIds.forEach((sessionId) => {
        const session = dockSessions.find((item) => item.id === sessionId);
        if (session && !terminalWindows.some((window) => window.id === sessionId)) {
          openTerminalWindow(session);
        }
      });
    } catch {
      // ignore malformed persistence payloads
    } finally {
      restoredWindowsRef.current = true;
    }
  }, [dockSessions, openTerminalWindow, terminalWindows]);

  return (
    <ToastHost>
      <VaultRequestModal />
      <OperatorHelperApprovalModal />
      <GithubStarPrompt />
      <div
        className={cn(
          'flex h-screen overflow-hidden bg-canvas',
          sidebarCollapsed && 'sidebar-collapsed',
        )}
      >
        {/* Mobile Sidebar Overlay */}
        {sidebarOpen && (
          <div
            className="fixed inset-0 z-40 bg-black/50 lg:hidden"
            onClick={toggleSidebar}
            aria-hidden="true"
          />
        )}

        {/* Sidebar */}
        <aside
          className={cn(
            'fixed inset-y-0 left-0 z-50 flex flex-col border-r border-border bg-shell transition-all duration-300 lg:relative lg:z-30 lg:translate-x-0',
            sidebarOpen ? 'translate-x-0' : '-translate-x-full',
            sidebarCollapsed ? 'w-20' : 'w-64',
          )}
          aria-label="Sidebar navigation"
        >
          {/* Sidebar Header */}
          <div
            className={cn(
              'flex h-16 items-center border-b border-border',
              sidebarCollapsed ? 'justify-center px-1' : 'justify-between px-4',
            )}
          >
            {sidebarCollapsed ? (
              <button
                onClick={toggleCollapse}
                className={cn(
                  'relative flex h-8 w-8 items-center justify-center rounded-md border transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  preflightBadgeClass,
                )}
                title={`Expand sidebar\n${preflightTooltip}`}
                aria-label="Expand sidebar"
              >
                <span className="text-xs font-bold">DC</span>
                {preflightFetching && (
                  <Loader2
                    className="absolute top-0 right-0 h-2.5 w-2.5 animate-spin"
                    aria-hidden="true"
                  />
                )}
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <span className="text-xl font-bold">Devchain</span>
                <Link
                  to={checksHref}
                  onClick={() => setSidebarOpen(false)}
                  className={cn(
                    'relative flex h-7 w-7 items-center justify-center rounded-md border transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                    preflightBadgeClass,
                  )}
                  title={preflightTooltip}
                  aria-label={preflightBadgeLabel}
                >
                  <PreflightIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  {preflightFetching && (
                    <Loader2
                      className="absolute top-0 right-0 h-2.5 w-2.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span className="sr-only">View preflight details</span>
                </Link>
              </div>
            )}
            {!sidebarCollapsed && (
              <Button
                variant="ghost"
                size="sm"
                className="hidden lg:flex"
                onClick={toggleCollapse}
                aria-label="Collapse sidebar"
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="lg:hidden"
              onClick={toggleSidebar}
              aria-label="Close sidebar"
            >
              <X className="h-5 w-5" />
            </Button>
          </div>

          {/* Navigation */}
          <nav className="flex-1 overflow-y-auto p-2" aria-label="Main navigation">
            {visibleNavSections.map((section, sectionIndex) => {
              const isCollapsed = collapsedSections[section.id] ?? false;
              const showItems = !isCollapsed || !section.collapsible;
              // Show an active dot on a collapsed section header when the current
              // page lives inside it — preserves the "you are here" cue without
              // auto-expanding the section.
              const showActiveDot =
                section.collapsible && isCollapsed && section.items.some((item) => isActive(item));

              return (
                <div key={section.id}>
                  {/* Visual separator between sections (not before first) */}
                  {sectionIndex > 0 && !sidebarCollapsed && (
                    <div className="my-2 border-t border-border" aria-hidden="true" />
                  )}

                  {/* Compact section toggle (sidebar collapsed + collapsible section) */}
                  {sidebarCollapsed && section.collapsible && (
                    <button
                      type="button"
                      onClick={() => toggleSection(section.id)}
                      className="my-1 flex w-full items-center justify-center gap-1 py-1 text-muted-foreground hover:text-foreground transition-colors rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-expanded={!isCollapsed}
                      aria-controls={`${section.id}-items`}
                      title={isCollapsed ? `Show ${section.title}` : `Hide ${section.title}`}
                    >
                      <div className="h-px flex-1 bg-border" />
                      <ChevronDown
                        className={cn(
                          'h-3 w-3 shrink-0 transition-transform',
                          isCollapsed && '-rotate-90',
                        )}
                        aria-hidden="true"
                      />
                      <div className="h-px flex-1 bg-border" />
                    </button>
                  )}

                  {/* Expanded section header (sidebar open + collapsible section) */}
                  {!sidebarCollapsed && section.collapsible && section.title && (
                    <button
                      type="button"
                      onClick={() => toggleSection(section.id)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground transition-colors rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                      aria-expanded={!isCollapsed}
                      aria-controls={`${section.id}-items`}
                    >
                      <ChevronDown
                        className={cn('h-3 w-3 transition-transform', isCollapsed && '-rotate-90')}
                        aria-hidden="true"
                      />
                      {section.title}
                      {showActiveDot && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                          aria-label="contains current page"
                        />
                      )}
                    </button>
                  )}

                  {/* Items */}
                  {showItems && (
                    <ul id={`${section.id}-items`} className="space-y-1">
                      {section.items.map((item) => {
                        const Icon = item.icon;
                        const active = isActive(item);
                        const hasUpdates = item.label === 'Registry' && hasRegistryUpdates;

                        // Preload lazy-loaded pages on hover for faster navigation
                        const preloadHandlers =
                          item.path === '/reviews'
                            ? {
                                onMouseEnter: preloadReviewsPage,
                                onFocus: preloadReviewsPage,
                              }
                            : {};

                        return (
                          <li key={item.path}>
                            <Link
                              to={item.path === '/settings' ? settingsIndex : item.path}
                              onClick={() => setSidebarOpen(false)}
                              {...preloadHandlers}
                              className={cn(
                                'relative flex items-center rounded-md text-sm font-medium transition-colors',
                                active
                                  ? 'bg-selected text-selected-foreground before:absolute before:inset-y-1 before:left-0 before:w-[3px] before:rounded-full before:bg-primary'
                                  : 'text-muted-foreground hover:bg-muted',
                                sidebarCollapsed
                                  ? 'flex-col gap-0.5 px-1 py-1.5 text-center'
                                  : 'gap-3 px-3 py-2',
                              )}
                              aria-current={active ? 'page' : undefined}
                              title={item.label}
                            >
                              <Icon
                                className={cn('h-5 w-5', hasUpdates && 'text-status-info')}
                                aria-hidden="true"
                              />
                              <span
                                className={cn(
                                  sidebarCollapsed &&
                                    'w-full truncate text-[10px] leading-tight font-normal',
                                )}
                              >
                                {item.label}
                              </span>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </nav>

          {/* Sidebar Footer - Preflight Status & Version (aligned with dock h-12) */}
          <div
            className={cn(
              'flex h-12 items-center border-t border-border',
              sidebarCollapsed ? 'justify-center px-1' : 'justify-between px-4',
            )}
          >
            <Link
              to={checksHref}
              onClick={() => setSidebarOpen(false)}
              className={cn(
                'flex items-center text-sm',
                sidebarCollapsed ? 'flex-col gap-0.5' : 'gap-2',
              )}
            >
              <div className={cn('h-2 w-2 rounded-full', preflightDotClass)} aria-hidden="true" />
              {sidebarCollapsed ? (
                <span
                  className={cn('truncate text-[10px] leading-tight', preflightFooterTextClass)}
                >
                  {preflightStatus?.toUpperCase() ?? '...'}
                </span>
              ) : (
                <span className={preflightFooterTextClass}>{preflightBadgeLabel}</span>
              )}
            </Link>
            {!sidebarCollapsed && appVersion && (
              <span className="text-xs text-muted-foreground">v{appVersion}</span>
            )}
          </div>
        </aside>

        {/* Main Content Area */}
        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Header */}
          <header className="flex min-h-16 shrink-0 flex-wrap-reverse items-center gap-2 border-b border-border bg-shell px-4 py-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <Breadcrumbs
                items={breadcrumbs}
                currentAsHeading={!!primaryItem}
                currentHeading={currentSetting && <SettingsSwitcher current={currentSetting} />}
                className="min-w-0 text-muted-foreground [overflow-wrap:anywhere] [&_ol]:flex-wrap"
              />
              {primaryItem?.headingHint && (
                <span className="text-sm text-muted-foreground">{primaryItem.headingHint}</span>
              )}
            </div>

            <div className="flex min-w-0 grow basis-full flex-wrap items-center justify-end gap-2 lg:basis-auto">
              <Button
                variant="ghost"
                size="sm"
                className="mr-auto lg:hidden"
                onClick={toggleSidebar}
                aria-label="Open sidebar"
              >
                <Menu className="h-5 w-5" />
              </Button>
              <RemoteBadge />
              <WorkspaceSwitcher
                workspaces={workspaces}
                selectedWorkspaceId={selectedWorkspaceId}
                onSelect={setSelectedWorkspaceId}
              />
              {projectsError ? (
                <div className="flex items-center gap-2">
                  <span className="text-sm text-destructive">Failed to load projects</span>
                  <Button variant="ghost" size="sm" onClick={() => refetchProjects()}>
                    Retry
                  </Button>
                </div>
              ) : projectsLoading ? (
                <span className="text-sm text-muted-foreground">Loading projects...</span>
              ) : hasProjects ? (
                <Select value={selectedProjectId} onValueChange={handleProjectChange}>
                  <SelectTrigger
                    data-testid="project-selector-select"
                    className="w-40 min-w-0 max-w-64 grow [&>svg]:shrink-0"
                    aria-label={selectedProjectId ? 'Selected project' : 'Select a project'}
                  >
                    <SelectValue placeholder="Select a project" />
                  </SelectTrigger>
                  <SelectContent>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Link to="/projects" className="text-sm text-muted-foreground hover:underline">
                  No projects yet? Create one
                </Link>
              )}
              <div ref={setTrackTarget} className="contents" />
              {selectedProjectId && (
                <EpicSearchInput
                  projectId={selectedProjectId}
                  className="w-40 min-w-0 max-w-64 grow"
                />
              )}
              {/* Cloud connection indicator moved to TerminalDock right slot */}
              {/* Theme toggle: inline on >=sm, popover on small screens */}
              <div className="hidden sm:block">
                <ThemeSelect value={theme} onChange={handleThemeChange} />
              </div>
              <div className="sm:hidden">
                <Popover>
                  <PopoverTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label="Change theme">
                      {theme === 'dark' ? (
                        <Moon className="h-4 w-4" />
                      ) : (
                        <Waves className="h-4 w-4" />
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end">
                    <ThemeSelect value={theme} onChange={handleThemeChange} />
                  </PopoverContent>
                </Popover>
              </div>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setShowShortcuts(true)}
                aria-label="Open keyboard shortcuts"
              >
                <Keyboard className="h-4 w-4" />
              </Button>
            </div>
          </header>

          {/* Main Content */}
          <main className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex h-full min-h-0 flex-col px-4 py-3">
              <ProjectGate scope="page">
                <HeaderTrackTarget.Provider
                  value={selectedProject && !projectsLoading && !projectsError ? trackTarget : null}
                >
                  {children}
                </HeaderTrackTarget.Provider>
              </ProjectGate>
            </div>
          </main>

          <ProjectGate
            scope="terminal"
            fallback={(reason) => (
              <RemoteGateStatusRow reason={reason}>{remoteDockSlot}</RemoteGateStatusRow>
            )}
          >
            <TerminalDock
              expanded={dockExpanded}
              sessions={dockSessions}
              activeSessionId={activeWindowSessionId}
              openSessionIds={openSessionIds}
              onToggle={toggleTerminalDock}
              onOpenSession={(session) => {
                setDockExpanded(true);
                openTerminalWindow(session);
              }}
              onSessionsChange={handleDockSessionsChange}
              onSessionTerminated={handleDockSessionTerminated}
              rightSlot={remoteDockSlot || (cloudUiEnabled ? <CloudStatusIndicator /> : null)}
            />
          </ProjectGate>
        </div>
      </div>
      <Dialog open={showShortcuts} onOpenChange={setShowShortcuts}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Keyboard Shortcuts</DialogTitle>
            <DialogDescription>
              Use these shortcuts to navigate quickly and control the terminal dock.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {availableShortcuts.map((shortcut) => (
              <div
                key={shortcut.keys}
                className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-sm"
              >
                <span className="font-mono text-xs uppercase tracking-wide text-muted-foreground">
                  {shortcut.keys}
                </span>
                <span className="text-sm text-foreground">{shortcut.description}</span>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={showThemeTerminalNotice}>
        <DialogContent
          className="max-w-md"
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Restart agent terminals</DialogTitle>
            <DialogDescription>
              DevChain changed themes, but active agent terminals may keep their previous colors
              until they are restarted or reloaded separately.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>Restart or reload active agent terminals to apply the DevChain theme fully.</p>
            <p>
              Agents like Codex and Claude also support a{' '}
              <span className="font-mono text-foreground">/theme</span> option inside the terminal,
              which can be used to adjust their own theme to match DevChain.
            </p>
          </div>
          <DialogFooter>
            <Button onClick={() => setShowThemeTerminalNotice(false)}>I understand</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AutoCompactEnableModal
        open={autoCompactRec !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setAutoCompactRec(null);
        }}
        providerId={autoCompactRec?.providerId ?? ''}
        providerName={autoCompactRec?.providerName ?? ''}
        onEnabled={handleAutoCompactEnabled}
        onSkipped={handleAutoCompactSkipped}
      />
    </ToastHost>
  );
}

function buildFallbackBreadcrumbs(pathname: string): BreadcrumbItem[] {
  const segments = pathname.split('/').filter(Boolean);

  if (!segments.length) {
    return [{ label: 'Projects', href: '/projects' }];
  }

  const items: BreadcrumbItem[] = [];

  segments.forEach((segment, index) => {
    const normalized = segment.toLowerCase();
    const defaultHref = `/${segments.slice(0, index + 1).join('/')}`;
    const isLast = index === segments.length - 1;

    // Check for redirect mapping (e.g., /epics → /board)
    const redirect = routeRedirectMap[normalized];
    if (redirect) {
      items.push({
        label: redirect.label,
        href: isLast ? undefined : redirect.href,
      });
      return;
    }

    let label = routeLabelMap[normalized];

    if (!label) {
      if (/^[0-9a-fA-F-]{8,}$/.test(segment) || /^[0-9]+$/.test(segment)) {
        label = 'Details';
      } else {
        label = humanizeSegment(segment);
      }
    }

    items.push({
      label,
      href: isLast ? undefined : defaultHref,
    });
  });

  return items;
}

function humanizeSegment(segment: string) {
  return segment
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
