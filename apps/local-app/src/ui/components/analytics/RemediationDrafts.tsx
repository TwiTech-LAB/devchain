import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { onlineManager } from '@tanstack/react-query';
import { remoteUsable } from '@/ui/components/BackendBoundary';
import {
  postRemediation,
  remediationCreated,
  type RemediationTarget,
} from '@/ui/components/board/CreateRemediation';
import type { EpicFormData, EpicFormDraft } from '@/ui/components/board/EpicFormDialog';
import { useCrudMutation } from '@/ui/hooks/useCrudMutations';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { useOptionalBackend } from '@/ui/lib/backend-context';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import type { Epic } from '@/ui/types';

/**
 * The save of a draft. `unknown`: the request was sent and no answer arrived, so the epic may
 * exist; nothing is sent again without the user.
 */
export type RemediationSave =
  | { state: 'idle' }
  | { state: 'pending'; requestId: string }
  | { state: 'refused'; error: string }
  | { state: 'unknown' };

/** The editor's message for a save: the owner's refusal, or a warning that the result is unknown. */
export function saveError(save: RemediationSave): string | undefined {
  if (save.state === 'refused') return save.error;
  if (save.state === 'unknown')
    return 'The result of the last save is unknown. Check the Board before you save again.';
  return undefined;
}

/** The open remediation draft of the Analytics page. It is kept in memory only. */
export interface RemediationDraft {
  /** Tells two drafts of the same source apart. */
  draftId: string;
  /** The source at open. */
  source: Epic;
  /** The destination track; null for Main. */
  trackId: string | null;
  /** The destination track was removed, so the draft now targets the page's scope. */
  moved: boolean;
  /** The form values, once the form has reported them. */
  form?: EpicFormDraft;
  save: RemediationSave;
}

type Slot = { projectId: string; draft: RemediationDraft } | null;

/** The draft of the slot when the slot is this project's and its save is pending with this request. */
function pendingDraft(slot: Slot, projectId: string, requestId: string) {
  if (slot?.projectId !== projectId) return undefined;
  const { save } = slot.draft;
  if (save.state !== 'pending' || save.requestId !== requestId) return undefined;
  return slot.draft;
}

/** What a create needs when it is sent: the selected project, confirmed, on an available backend. */
interface SendScope {
  projectId?: string;
  confirmed: boolean;
  remoteAvailable: boolean;
}

function createDraftStore() {
  let slot: Slot = null;
  let scope: SendScope | undefined;
  const listeners = new Set<() => void>();
  const update = (apply: (current: Slot) => Slot) => {
    const next = apply(slot);
    if (next === slot) return;
    slot = next;
    listeners.forEach((listener) => listener());
  };
  return {
    get: () => slot,
    scope: () => scope,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    update,
    setScope: (next: SendScope) => {
      scope = next;
      if (slot && slot.projectId !== next.projectId) update(() => null);
    },
  };
}
type DraftStore = ReturnType<typeof createDraftStore>;

const RemediationDraftContext = createContext<DraftStore | undefined>(undefined);

/**
 * Keeps the draft of the selected project, and its save, above the remote gate and the pages,
 * so a remote outage, a project check or a remount does not remove its text or let it save
 * twice. A change of the selected project removes it, also when a projects read confirms that
 * the project is gone.
 */
export function RemediationDraftProvider({ children }: { children: ReactNode }) {
  const { selectedProjectId, selectedProject, projectsLoading, projectsRefreshing, projectsError } =
    useSelectedProject();
  const backend = useOptionalBackend();
  const [store] = useState(createDraftStore);
  const confirmed =
    !!selectedProjectId &&
    selectedProject?.id === selectedProjectId &&
    !projectsLoading &&
    !projectsRefreshing &&
    !projectsError;
  const remoteAvailable = remoteUsable(backend);
  useLayoutEffect(() => {
    store.setScope({ projectId: selectedProjectId, confirmed, remoteAvailable });
  }, [confirmed, remoteAvailable, selectedProjectId, store]);
  return (
    <RemediationDraftContext.Provider value={store}>{children}</RemediationDraftContext.Provider>
  );
}

const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

interface SaveRequest extends RemediationTarget {
  draftId: string;
  requestId: string;
}
class NotSent extends Error {}
class AnswerLost extends Error {}

/** Why a create must not be sent now, read when it is sent. */
function sendRefusal(store: DraftStore, request: SaveRequest): string | undefined {
  const pending = pendingDraft(store.get(), request.projectId, request.requestId);
  if (pending?.draftId !== request.draftId) return 'This draft was closed.';
  // Outside the provider (a standalone panel) the caller's page decides.
  const scope = store.scope();
  if (scope && (scope.projectId !== request.projectId || !scope.confirmed))
    return 'DevChain is checking this project. Save again when it is confirmed.';
  if (scope && !scope.remoteAvailable)
    return 'The VM of this project is not available. Save again when it is available.';
  if (!onlineManager.isOnline()) return 'You are offline. Save again when you are online.';
}

/** Applies the answer of a request only to the draft and the request that sent it. */
function settle(request: SaveRequest, apply: (draft: RemediationDraft) => RemediationDraft | null) {
  return (slot: Slot): Slot => {
    const pending = pendingDraft(slot, request.projectId, request.requestId);
    if (!slot || pending?.draftId !== request.draftId) return slot;
    const next = apply(pending);
    return next && { ...slot, draft: next };
  };
}

type DraftChange = (draft: RemediationDraft | null) => RemediationDraft | null;

/** The draft of one project and its save. Outside the provider, the calling component keeps it. */
export function useRemediationDraft(projectId: string) {
  const [own] = useState(createDraftStore);
  const store = useContext(RemediationDraftContext) ?? own;
  const slot = useSyncExternalStore(store.subscribe, store.get);
  const draft = slot?.projectId === projectId ? slot.draft : null;
  // A change of another project's draft leaves the slot as is.
  const change = useCallback(
    (apply: DraftChange) =>
      store.update((current) => {
        const previous = current?.projectId === projectId ? current.draft : null;
        const next = apply(previous);
        if (next === previous) return current;
        return next ? { projectId, draft: next } : null;
      }),
    [projectId, store],
  );
  const open = useCallback(
    (source: Epic) =>
      change(() => ({
        draftId: newId(),
        source,
        trackId: source.trackId ?? null,
        moved: false,
        save: { state: 'idle' },
      })),
    [change],
  );

  const apiFetch = useFetchFactory();
  // A create is sent when the user confirms it, or it fails then: a paused write would be sent
  // on reconnect, after its draft closed or the project changed. Its answer reaches the store
  // also after the panel unmounted.
  const request = useCrudMutation({
    ...remediationCreated,
    networkMode: 'always',
    mutationFn: async (vars: SaveRequest) => {
      const refusal = sendRefusal(store, vars);
      if (refusal) throw new NotSent(refusal);
      // Only a 4xx answer proves that the owner refused the create. A 5xx answer can come from
      // the Home proxy after the VM committed and its reply was lost, so its result is unknown,
      // as for a transport error.
      let refused = false;
      try {
        return await postRemediation(vars, async (input, init) => {
          const response = await apiFetch(input, init);
          refused = response.status >= 400 && response.status < 500;
          return response;
        });
      } catch (error) {
        if (refused) throw error;
        throw new AnswerLost();
      }
    },
    onSuccessSideEffects: (_, vars) => store.update(settle(vars, () => null)),
    onErrorSideEffects: (error, vars) =>
      store.update(
        settle(vars, (current) => ({
          ...current,
          save:
            error instanceof AnswerLost
              ? { state: 'unknown' }
              : { state: 'refused', error: getErrorMessage(error, 'Failed to create epic') },
        })),
      ),
  });
  const mutate = request.mutate;
  const submit = useCallback(
    (trackId: string | null, form: EpicFormData) => {
      const requestId = newId();
      change((current) =>
        current && current.save.state !== 'pending'
          ? { ...current, save: { state: 'pending', requestId } }
          : current,
      );
      const pending = pendingDraft(store.get(), projectId, requestId);
      if (pending) mutate({ projectId, trackId, form, draftId: pending.draftId, requestId });
    },
    [change, mutate, projectId, store],
  );
  return { draft, change, open, submit, sending: request.isPending };
}
