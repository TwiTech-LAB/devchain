import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ExternalEditSessionView,
  ExternalSessionReloadStatus,
} from '@/modules/external-integrations/models/external-edit-session.models';
import type { ExternalRichDocumentV1 } from '@/modules/external-integrations/models/external-rich-document';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import type { ExternalBoardProvider } from '@/ui/lib/external-board';
import { externalMyWorkQueryKeys } from '@/ui/lib/external-my-work';
import {
  createDescriptionSession,
  readRichDescription,
  reloadSession,
  saveSession,
  touchSession,
  verifySession,
  type ExternalRichDescriptionRead,
} from '@/ui/lib/external-rich-edit';
import type { IntegrationConnectionEpoch } from '@/ui/lib/integration-connections';
import {
  isSameIntegrationPresentationScope,
  validIntegrationProjectId,
  type IntegrationPresentationScope,
} from '@/ui/lib/integration-project-scope';
import { findBaseline, readBaseline } from '@/ui/lib/rich/rich-edit-baseline';
import {
  divergedResolution,
  draftRefusalMessage,
  hasNewerDraft,
  NEWER_DRAFT_MESSAGE,
  resolveRichEditResult,
  type RichEditPhase,
  type RichEditResolution,
} from '@/ui/lib/rich/rich-edit-outcome';
import type { RichDraft } from '@/ui/lib/rich/tiptap-json';

export interface RichEditState {
  phase: RichEditPhase;
  /** The latest session view; kept after expiry so that the editor stays mounted. */
  session: ExternalEditSessionView | null;
  /** The remote content that the edit started from. The editor starts from it, not from the query. */
  baseline: ExternalRichDocumentV1 | null;
  /** The document of an unconfirmed save: the only one that a retry may send. */
  submitted: ExternalRichDocumentV1 | null;
  /** Changes when the editor must start from `baseline` again. */
  editorInstance: number;
  message: string | null;
}

const IDLE_STATE: RichEditState = {
  phase: 'idle',
  session: null,
  baseline: null,
  submitted: null,
  editorInstance: 0,
  message: null,
};

interface RichEditSaveVariables {
  scope: IntegrationPresentationScope;
  sessionId: string;
  document: ExternalRichDocumentV1;
  revision: number;
}

interface RichEditOpenVariables {
  scope: IntegrationPresentationScope;
  /** Set for a renewal that keeps the draft: the contents that the draft may have started from. */
  draftOrigins: Array<ExternalRichDocumentV1 | null> | null;
}

interface RichEditSessionVariables {
  scope: IntegrationPresentationScope;
  sessionId: string;
}

function reloadFailure(
  status: ExternalSessionReloadStatus,
): Pick<RichEditState, 'phase' | 'message'> {
  return status === 'gone'
    ? {
        phase: 'gone',
        message: 'The remote task is no longer available. Copy your draft to keep it.',
      }
    : {
        phase: 'diverged',
        message:
          'The remote content is no longer supported for editing. Copy your draft to keep it.',
      };
}

function richDescriptionKey(
  provider: ExternalBoardProvider,
  connectionEpoch: IntegrationConnectionEpoch | null,
  taskId: string | null,
) {
  return [
    ...externalMyWorkQueryKeys.epoch(provider, connectionEpoch),
    'rich-description',
    taskId,
  ] as const;
}

/**
 * Description rich-edit orchestration for one task: stateless read for the
 * read-only render, session lifecycle (create → save → verify/reload), and
 * draft preservation across session expiry. Touches never call the provider
 * for content; the browser draft lives in component state and survives
 * session refreshes by design.
 */
export function useExternalRichDescriptionEdit(
  provider: ExternalBoardProvider,
  connectionEpoch: IntegrationConnectionEpoch | null,
  taskId: string | null,
  { enabled, projectId }: { enabled: boolean; projectId: string | null },
) {
  const apiFetch = useFetchFactory();
  const queryClient = useQueryClient();
  const scopedProjectId = validIntegrationProjectId(projectId);
  const admitted = enabled && scopedProjectId !== null;
  const presentationScope: IntegrationPresentationScope | null =
    admitted && connectionEpoch !== null && taskId !== null
      ? { projectId: scopedProjectId, provider, connectionEpoch, taskId }
      : null;
  const presentationScopeRef = useRef(presentationScope);
  presentationScopeRef.current = presentationScope;

  const isCurrentScope = useCallback(
    (scope: IntegrationPresentationScope) =>
      isSameIntegrationPresentationScope(scope, presentationScopeRef.current),
    [],
  );

  const descriptionQuery = useQuery({
    queryKey: richDescriptionKey(provider, connectionEpoch, taskId),
    queryFn: ({ signal }) =>
      readRichDescription(apiFetch, scopedProjectId!, provider, taskId!, signal),
    enabled: admitted && connectionEpoch !== null && taskId !== null,
  });

  const [state, setState] = useState<RichEditState>(IDLE_STATE);
  /** The current browser draft; survives session expiry and refreshes. */
  const [draft, setDraft] = useState<RichDraft | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const phaseRef = useRef(state.phase);
  phaseRef.current = state.phase;
  const touchTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTouch = useCallback(() => {
    if (touchTimer.current !== null) {
      clearInterval(touchTimer.current);
      touchTimer.current = null;
    }
  }, []);

  // Reset the editing state whenever the task or connection changes.
  useEffect(() => {
    setState(IDLE_STATE);
    setDraft(null);
    clearTouch();
  }, [provider, connectionEpoch, scopedProjectId, taskId, clearTouch]);

  useEffect(() => clearTouch, [clearTouch]);

  // A dirty editor keeps its session alive without provider content calls.
  useEffect(() => {
    const dirty =
      state.phase === 'editing' || state.phase === 'unknown' || state.phase === 'unverified';
    if (!admitted || !dirty || state.session === null) {
      clearTouch();
      return;
    }
    if (touchTimer.current === null) {
      touchTimer.current = setInterval(() => {
        if (state.session === null) {
          return;
        }
        void touchSession(apiFetch, scopedProjectId!, state.session.sessionId).catch(
          () => undefined,
        );
      }, 4 * 60_000);
    }
    return clearTouch;
  }, [admitted, state.phase, state.session, apiFetch, clearTouch, scopedProjectId]);

  const invalidateDetailCaches = useCallback(
    (scope: IntegrationPresentationScope) => {
      if (!isCurrentScope(scope)) return;
      void queryClient.invalidateQueries({
        queryKey: externalMyWorkQueryKeys.taskDetail(
          scope.provider,
          scope.connectionEpoch,
          scope.taskId,
        ),
      });
      void queryClient.invalidateQueries({
        queryKey: richDescriptionKey(scope.provider, scope.connectionEpoch, scope.taskId),
      });
    },
    [isCurrentScope, queryClient],
  );

  const applyResolution = useCallback(
    (
      scope: IntegrationPresentationScope,
      resolution: RichEditResolution,
      session: ExternalEditSessionView | null,
      submitted: ExternalRichDocumentV1 | null,
    ) => {
      const saved = resolution.phase === 'saved';
      const keepEditing = saved && hasNewerDraft(draftRef.current, submitted);
      if (saved && !keepEditing) {
        setDraft(null);
      }
      setState((previous) => ({
        ...previous,
        phase: keepEditing ? 'editing' : resolution.phase,
        message: keepEditing ? NEWER_DRAFT_MESSAGE : resolution.message,
        session: session ?? previous.session,
        baseline: saved ? submitted : previous.baseline,
        submitted: saved ? null : submitted,
      }));
      if (resolution.cache !== 'none') {
        invalidateDetailCaches(scope);
      }
    },
    [invalidateDetailCaches],
  );

  const readCurrentDescription = async (scope: IntegrationPresentationScope) => {
    const queryKey = richDescriptionKey(scope.provider, scope.connectionEpoch, scope.taskId);
    await queryClient.refetchQueries({ queryKey, exact: true }, { throwOnError: true });
    return queryClient.getQueryData<ExternalRichDescriptionRead>(queryKey)?.document ?? null;
  };

  const openSession = useMutation({
    mutationFn: async ({ scope, draftOrigins }: RichEditOpenVariables) => {
      const session = await createDescriptionSession(
        apiFetch,
        scope.projectId,
        scope.provider,
        scope.taskId,
      );
      const baseline =
        draftOrigins !== null
          ? findBaseline(session, draftOrigins)
          : await readBaseline(session, descriptionQuery.data?.document ?? null, () =>
              readCurrentDescription(scope),
            );
      return { session, baseline };
    },
    onSuccess: ({ session, baseline }, { scope }) => {
      if (!isCurrentScope(scope)) return;
      if (phaseRef.current !== 'opening') return;
      if (baseline === null) {
        applyResolution(scope, divergedResolution('description'), session, null);
        return;
      }
      setState((previous) => ({
        phase: 'editing',
        session,
        baseline,
        submitted: null,
        editorInstance: previous.editorInstance + 1,
        message: null,
      }));
    },
    onError: (error: Error, { scope }) => {
      if (!isCurrentScope(scope) || phaseRef.current !== 'opening') return;
      // A failed refresh must not close the editor that still holds a draft.
      setState((previous) => ({
        ...previous,
        phase: draftRef.current === null ? 'idle' : 'expired',
        message: error.message,
      }));
    },
  });

  const save = useMutation({
    mutationFn: ({ scope, sessionId, document, revision }: RichEditSaveVariables) =>
      saveSession(apiFetch, scope.projectId, sessionId, document, revision),
    onMutate: (variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setState((previous) => ({ ...previous, phase: 'saving', message: null }));
    },
    onSuccess: (outcome, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      applyResolution(
        variables.scope,
        resolveRichEditResult('description', outcome),
        outcome.session,
        outcome.outcome === 'pre_dispatch_rejected' ? state.submitted : variables.document,
      );
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setState((previous) => ({
        ...previous,
        phase: 'editing',
        submitted: variables.document,
        message: error.message,
      }));
    },
  });

  const verify = useMutation({
    mutationFn: ({ scope, sessionId }: RichEditSessionVariables) => {
      return verifySession(apiFetch, scope.projectId, sessionId);
    },
    onSuccess: (result, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      applyResolution(
        variables.scope,
        resolveRichEditResult('description', result),
        result.session,
        state.submitted,
      );
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setState((previous) => ({ ...previous, message: error.message }));
    },
  });

  const reload = useMutation({
    mutationFn: async ({ scope, sessionId }: RichEditSessionVariables) => {
      const result = await reloadSession(apiFetch, scope.projectId, sessionId);
      if (result.status !== 'reloaded' || result.session === null) {
        return { ...result, baseline: null };
      }
      const baseline = await readBaseline(result.session, null, () =>
        readCurrentDescription(scope),
      );
      return { ...result, baseline };
    },
    onSuccess: ({ status, session, baseline }, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      if (session !== null && baseline !== null) {
        setDraft(null);
        setState((previous) => ({
          phase: 'editing',
          session,
          baseline,
          submitted: null,
          editorInstance: previous.editorInstance + 1,
          message: null,
        }));
        invalidateDetailCaches(variables.scope);
        return;
      }
      setState((previous) => ({
        ...previous,
        ...reloadFailure(status),
        session: session ?? previous.session,
      }));
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setState((previous) => ({ ...previous, message: error.message }));
    },
  });

  const startEdit = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (scope === null) return;
    setDraft(null);
    setState((previous) => ({ ...previous, phase: 'opening', message: null }));
    openSession.mutate({ scope, draftOrigins: null });
  }, [openSession]);

  const cancelEdit = useCallback(() => {
    clearTouch();
    setDraft(null);
    setState(IDLE_STATE);
  }, [clearTouch]);

  const saveDraft = useCallback((next: RichDraft) => {
    setDraft(next);
    // A message about the previous content does not describe the new one.
    setState((previous) =>
      previous.phase === 'editing' && previous.message !== null
        ? { ...previous, message: null }
        : previous,
    );
  }, []);

  const submitSave = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (scope === null || draft === null || state.session === null || state.phase !== 'editing') {
      return;
    }
    const { conversion } = draft;
    if (!conversion.ok) {
      setState((previous) => ({ ...previous, message: draftRefusalMessage(conversion.refusal) }));
      return;
    }
    if (findBaseline(state.session, [state.baseline, state.submitted]) === null) {
      applyResolution(scope, divergedResolution('description'), null, state.submitted);
      return;
    }
    save.mutate({
      scope,
      sessionId: state.session.sessionId,
      document: conversion.document,
      revision: state.session.revision,
    });
  }, [draft, state.session, state.phase, state.baseline, state.submitted, save, applyResolution]);

  const retrySamePayload = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (
      scope === null ||
      state.submitted === null ||
      state.session === null ||
      state.phase !== 'unknown'
    ) {
      return;
    }
    save.mutate({
      scope,
      sessionId: state.session.sessionId,
      document: state.submitted,
      revision: state.session.revision,
    });
  }, [state.submitted, state.session, state.phase, save]);

  const refreshSession = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (scope === null) return;
    // Keeps the browser draft; opens a fresh session from a new baseline.
    setState((previous) => ({ ...previous, phase: 'opening', message: null }));
    openSession.mutate({ scope, draftOrigins: [state.baseline, state.submitted] });
  }, [openSession, state.baseline, state.submitted]);

  const verifyCurrentSession = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (scope === null || state.session === null) return;
    verify.mutate({ scope, sessionId: state.session.sessionId });
  }, [state.session, verify]);

  const reloadCurrentSession = useCallback(() => {
    const scope = presentationScopeRef.current;
    if (scope === null || state.session === null) return;
    reload.mutate({ scope, sessionId: state.session.sessionId });
  }, [state.session, reload]);

  return useMemo(
    () => ({
      description: descriptionQuery.data,
      descriptionLoading: descriptionQuery.isLoading,
      descriptionError: descriptionQuery.error,
      state,
      draft,
      startEdit,
      cancelEdit,
      saveDraft,
      submitSave,
      retrySamePayload,
      refreshSession,
      verify: { ...verify, mutate: verifyCurrentSession },
      reload: { ...reload, mutate: reloadCurrentSession },
      savePending:
        save.isPending && save.variables !== undefined && isCurrentScope(save.variables.scope),
      verifyPending:
        verify.isPending &&
        verify.variables !== undefined &&
        isCurrentScope(verify.variables.scope),
      reloadPending:
        reload.isPending &&
        reload.variables !== undefined &&
        isCurrentScope(reload.variables.scope),
      openPending:
        openSession.isPending &&
        openSession.variables !== undefined &&
        isCurrentScope(openSession.variables.scope),
    }),
    [
      descriptionQuery.data,
      descriptionQuery.isLoading,
      descriptionQuery.error,
      state,
      draft,
      startEdit,
      cancelEdit,
      saveDraft,
      submitSave,
      retrySamePayload,
      refreshSession,
      verify,
      verifyCurrentSession,
      reload,
      reloadCurrentSession,
      save.isPending,
      save.variables,
      isCurrentScope,
      openSession.isPending,
      openSession.variables,
    ],
  );
}
