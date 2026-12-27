import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type {
  ExternalCommentDeleteOutcome,
  ExternalEditSessionView,
} from '@/modules/external-integrations/models/external-edit-session.models';
import type {
  ExternalTaskComment,
  ExternalTaskCommentPage,
} from '@/modules/external-integrations/models/external-provider.models';
import type { ExternalRichDocumentV1 } from '@/modules/external-integrations/models/external-rich-document';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import type { ExternalBoardProvider } from '@/ui/lib/external-board';
import { externalMyWorkQueryKeys } from '@/ui/lib/external-my-work';
import {
  createCommentDeleteSession,
  createCommentEditSession,
  executeCommentDelete,
  saveSession,
  verifySession,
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

/** `refresh_required` and `error`: the edit session could not be opened. */
export type CommentEditStatus = RichEditPhase | 'refresh_required' | 'error';

export interface OwnedCommentEditState {
  status: CommentEditStatus;
  /** The latest session view; kept after expiry so that the editor stays mounted. */
  session: ExternalEditSessionView | null;
  /** The remote content that the edit started from. The editor starts from it, not from the list. */
  baseline: ExternalRichDocumentV1 | null;
  /** The document of an unconfirmed save: the only one that a retry may send. */
  submitted: ExternalRichDocumentV1 | null;
  message: string | null;
}

const IDLE_EDIT_STATE: OwnedCommentEditState = {
  status: 'idle',
  session: null,
  baseline: null,
  submitted: null,
  message: null,
};

export type CommentDeleteStatus =
  | 'idle'
  | 'confirming'
  | 'opening'
  | 'deleting'
  | 'deleted'
  | 'unknown'
  | 'refresh_required'
  | 'error';

/**
 * Patch one comment in place inside every loaded page of the infinite
 * comments cache, preserving page boundaries and pagination state.
 */
function patchCommentInPages(
  data: InfiniteData<ExternalTaskCommentPage> | undefined,
  remoteId: string,
  patch: (comment: ExternalTaskComment) => ExternalTaskComment,
): InfiniteData<ExternalTaskCommentPage> | undefined {
  if (!data) {
    return undefined;
  }
  let touched = false;
  const pages = data.pages.map((page) => {
    if (!page.comments.some((comment) => comment.remoteId === remoteId)) {
      return page;
    }
    touched = true;
    return {
      ...page,
      comments: page.comments.map((comment) =>
        comment.remoteId === remoteId ? patch(comment) : comment,
      ),
    };
  });
  return touched ? { ...data, pages } : data;
}

function deleteRejectionStatus(
  reason: Extract<ExternalCommentDeleteOutcome, { outcome: 'rejected' }>['reason'],
): CommentDeleteStatus {
  return reason === 'session_not_found' || reason === 'session_expired'
    ? 'refresh_required'
    : 'error';
}

function deleteRejectionMessage(
  reason: Extract<ExternalCommentDeleteOutcome, { outcome: 'rejected' }>['reason'],
): string {
  return reason === 'not_owned'
    ? 'Only comments you authored can be deleted.'
    : 'The comment could not be deleted.';
}

function richDocumentOf(comment: ExternalTaskComment | undefined): ExternalRichDocumentV1 | null {
  return comment?.rich?.supported ? comment.rich.document : null;
}

/**
 * Per-comment owned-comment management: rich editing (RICH_EDIT_GO) and
 * deletion (OWNED_DELETE_GO) through the backend session routes. Each
 * comment gets independent state; nothing here disables the composer, task
 * actions, or other comments.
 */
export function useOwnedCommentActions(
  provider: ExternalBoardProvider,
  connectionEpoch: IntegrationConnectionEpoch | null,
  taskId: string | null,
  {
    projectId,
    richEditEnabled,
    ownedDeleteEnabled,
  }: {
    projectId: string | null;
    richEditEnabled: boolean;
    ownedDeleteEnabled: boolean;
  },
) {
  const apiFetch = useFetchFactory();
  const queryClient = useQueryClient();
  const scopedProjectId = validIntegrationProjectId(projectId);
  const presentationScope: IntegrationPresentationScope | null =
    scopedProjectId !== null && connectionEpoch !== null && taskId !== null
      ? { projectId: scopedProjectId, provider, connectionEpoch, taskId }
      : null;
  const presentationScopeRef = useRef(presentationScope);
  presentationScopeRef.current = presentationScope;

  const isCurrentScope = useCallback(
    (scope: IntegrationPresentationScope) =>
      isSameIntegrationPresentationScope(scope, presentationScopeRef.current),
    [],
  );

  const commentsKeyForScope = useCallback(
    (scope: IntegrationPresentationScope) =>
      externalMyWorkQueryKeys.taskComments(scope.provider, scope.connectionEpoch, scope.taskId),
    [],
  );

  // ---- Editing (one comment at a time) ----
  const [editTarget, setEditTarget] = useState<string | null>(null);
  const [editState, setEditState] = useState<OwnedCommentEditState>(IDLE_EDIT_STATE);
  const [editDraft, setEditDraft] = useState<RichDraft | null>(null);
  const editDraftRef = useRef(editDraft);
  editDraftRef.current = editDraft;

  const openEditSession = useMutation({
    mutationFn: async ({
      scope,
      comment,
    }: {
      scope: IntegrationPresentationScope;
      comment: ExternalTaskComment;
    }) => {
      const session = await createCommentEditSession(
        apiFetch,
        scope.projectId,
        scope.provider,
        scope.taskId,
        comment.remoteId,
        comment.lookupToken,
      );
      const baseline = await readBaseline(session, richDocumentOf(comment), async () => {
        const queryKey = commentsKeyForScope(scope);
        await queryClient.refetchQueries({ queryKey, exact: true }, { throwOnError: true });
        return richDocumentOf(
          queryClient
            .getQueryData<InfiniteData<ExternalTaskCommentPage>>(queryKey)
            ?.pages.flatMap((page) => page.comments)
            .find(({ remoteId }) => remoteId === comment.remoteId),
        );
      });
      return { session, baseline };
    },
    onMutate: (variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setEditState({ ...IDLE_EDIT_STATE, status: 'opening' });
    },
    onSuccess: ({ session, baseline }, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setEditState({ ...IDLE_EDIT_STATE, status: 'editing', session, baseline });
      setEditDraft(null);
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      // A lookup that misses (expired/evicted/shifted ClickUp proof) means
      // the page data is stale: the user must refresh; retry cannot fix it.
      const refreshRequired = /could not be found|not_owned|lookup/i.test(error.message);
      setEditState({
        ...IDLE_EDIT_STATE,
        status: refreshRequired ? 'refresh_required' : 'error',
        message: error.message,
      });
    },
  });

  const applyResolution = (
    { scope, commentId }: { scope: IntegrationPresentationScope; commentId: string },
    resolution: RichEditResolution,
    session: ExternalEditSessionView | null,
    submitted: ExternalRichDocumentV1 | null,
  ) => {
    const saved = resolution.phase === 'saved';
    const keepEditing = saved && hasNewerDraft(editDraftRef.current, submitted);
    if (saved && !keepEditing) {
      setEditDraft(null);
    }
    setEditState((previous) => ({
      status: keepEditing ? 'editing' : resolution.phase,
      message: keepEditing ? NEWER_DRAFT_MESSAGE : resolution.message,
      session: session ?? previous.session,
      baseline: saved ? submitted : previous.baseline,
      submitted: saved ? null : submitted,
    }));
    if (resolution.cache === 'patch' && submitted !== null) {
      // Only the matching remoteId changes; the loaded history position
      // (cursor stack) is untouched.
      queryClient.setQueryData<InfiniteData<ExternalTaskCommentPage>>(
        commentsKeyForScope(scope),
        (data) =>
          patchCommentInPages(data, commentId, (existing) => ({
            ...existing,
            rich: { document: submitted, supported: true },
          })),
      );
    } else if (resolution.cache === 'refetch') {
      void queryClient.invalidateQueries({ queryKey: commentsKeyForScope(scope), exact: true });
    }
  };

  const saveEdit = useMutation({
    mutationFn: ({
      scope,
      sessionId,
      document,
      revision,
    }: {
      scope: IntegrationPresentationScope;
      commentId: string;
      sessionId: string;
      document: ExternalRichDocumentV1;
      revision: number;
    }) => saveSession(apiFetch, scope.projectId, sessionId, document, revision),
    onMutate: (variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setEditState((previous) => ({ ...previous, status: 'saving', message: null }));
    },
    onSuccess: (outcome, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      applyResolution(
        variables,
        resolveRichEditResult('comment', outcome),
        outcome.session,
        outcome.outcome === 'pre_dispatch_rejected' ? editState.submitted : variables.document,
      );
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setEditState((previous) => ({
        ...previous,
        status: 'editing',
        submitted: variables.document,
        message: error.message,
      }));
    },
  });

  const verifyEdit = useMutation({
    mutationFn: ({
      scope,
      sessionId,
    }: {
      scope: IntegrationPresentationScope;
      commentId: string;
      sessionId: string;
    }) => {
      return verifySession(apiFetch, scope.projectId, sessionId);
    },
    onSuccess: (result, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      applyResolution(
        variables,
        resolveRichEditResult('comment', result),
        result.session,
        editState.submitted,
      );
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setEditState((previous) => ({ ...previous, message: error.message }));
    },
  });

  const changeDraft = useCallback((next: RichDraft) => {
    setEditDraft(next);
    // A message about the previous content does not describe the new one.
    setEditState((previous) =>
      previous.status === 'saved' || (previous.status === 'editing' && previous.message !== null)
        ? { ...previous, status: 'editing', message: null }
        : previous,
    );
  }, []);

  const closeEdit = useCallback(() => {
    setEditTarget(null);
    setEditDraft(null);
    setEditState(IDLE_EDIT_STATE);
  }, []);

  const startEdit = useCallback(
    (comment: ExternalTaskComment) => {
      const scope = presentationScopeRef.current;
      if (!richEditEnabled || scope === null) {
        return;
      }
      setEditTarget(comment.remoteId);
      setEditDraft(null);
      openEditSession.mutate({ scope, comment });
    },
    [richEditEnabled, openEditSession],
  );

  // ---- Deletion (per comment, one at a time) ----
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteStatus, setDeleteStatus] = useState<CommentDeleteStatus>('idle');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setEditTarget(null);
    setEditDraft(null);
    setEditState(IDLE_EDIT_STATE);
    setDeleteTarget(null);
    setDeleteStatus('idle');
    setDeleteError(null);
  }, [connectionEpoch, provider, scopedProjectId, taskId]);

  const requestDelete = useCallback(
    (comment: ExternalTaskComment) => {
      if (!ownedDeleteEnabled || presentationScopeRef.current === null) {
        return;
      }
      setDeleteTarget(comment.remoteId);
      setDeleteStatus('confirming');
      setDeleteError(null);
    },
    [ownedDeleteEnabled],
  );

  const cancelDelete = useCallback(() => {
    setDeleteTarget(null);
    setDeleteStatus('idle');
    setDeleteError(null);
  }, []);

  // One non-retried vendor delete. Unknown outcomes reset to page one too,
  // because the comment may or may not still exist; the reload is the only
  // honest state.
  const confirmDelete = useMutation({
    mutationFn: async ({
      scope,
      commentId,
      lookupToken,
    }: {
      scope: IntegrationPresentationScope;
      commentId: string;
      lookupToken: string | null;
    }) => {
      const session: ExternalEditSessionView = await createCommentDeleteSession(
        apiFetch,
        scope.projectId,
        scope.provider,
        scope.taskId,
        commentId,
        lookupToken,
      );
      if (!isCurrentScope(scope)) return null;
      const outcome: ExternalCommentDeleteOutcome = await executeCommentDelete(
        apiFetch,
        scope.projectId,
        session.sessionId,
      );
      return outcome;
    },
    onMutate: (variables) => {
      if (!isCurrentScope(variables.scope)) return;
      setDeleteStatus('opening');
      setDeleteError(null);
    },
    onSuccess: (outcome, variables) => {
      if (outcome === null || !isCurrentScope(variables.scope)) return;
      if (outcome.outcome === 'deleted' || outcome.outcome === 'already_deleted') {
        setDeleteStatus('deleted');
        // Reset to page one: later pages' cursors may have shifted.
        const commentsKey = commentsKeyForScope(variables.scope);
        void queryClient.cancelQueries({ queryKey: commentsKey, exact: true });
        queryClient.resetQueries({ queryKey: commentsKey, exact: true });
        return;
      }
      if (outcome.outcome === 'outcome_unknown') {
        setDeleteStatus('unknown');
        const commentsKey = commentsKeyForScope(variables.scope);
        void queryClient.cancelQueries({ queryKey: commentsKey, exact: true });
        queryClient.resetQueries({ queryKey: commentsKey, exact: true });
        return;
      }
      const reason = outcome.reason;
      setDeleteStatus(deleteRejectionStatus(reason));
      setDeleteError(deleteRejectionMessage(reason));
    },
    onError: (error: Error, variables) => {
      if (!isCurrentScope(variables.scope)) return;
      const refreshRequired = /could not be found|not_owned|lookup/i.test(error.message);
      setDeleteStatus(refreshRequired ? 'refresh_required' : 'error');
      setDeleteError(error.message);
    },
  });

  return {
    edit: {
      target: editTarget,
      state: editState,
      draft: editDraft,
      setDraft: changeDraft,
      start: startEdit,
      close: closeEdit,
      submit: () => {
        const scope = presentationScopeRef.current;
        if (
          scope === null ||
          editTarget === null ||
          editDraft === null ||
          editState.session === null ||
          editState.status !== 'editing'
        ) {
          return;
        }
        const { conversion } = editDraft;
        if (!conversion.ok) {
          setEditState((previous) => ({
            ...previous,
            message: draftRefusalMessage(conversion.refusal),
          }));
          return;
        }
        if (findBaseline(editState.session, [editState.baseline, editState.submitted]) === null) {
          applyResolution(
            { scope, commentId: editTarget },
            divergedResolution('comment'),
            null,
            editState.submitted,
          );
          return;
        }
        saveEdit.mutate({
          scope,
          commentId: editTarget,
          sessionId: editState.session.sessionId,
          document: conversion.document,
          revision: editState.session.revision,
        });
      },
      retrySamePayload: () => {
        const scope = presentationScopeRef.current;
        if (
          scope === null ||
          editTarget === null ||
          editState.submitted === null ||
          editState.session === null ||
          editState.status !== 'unknown'
        ) {
          return;
        }
        saveEdit.mutate({
          scope,
          commentId: editTarget,
          sessionId: editState.session.sessionId,
          document: editState.submitted,
          revision: editState.session.revision,
        });
      },
      verify: () => {
        const scope = presentationScopeRef.current;
        if (scope === null || editTarget === null || editState.session === null) return;
        verifyEdit.mutate({
          scope,
          commentId: editTarget,
          sessionId: editState.session.sessionId,
        });
      },
      pending:
        (openEditSession.isPending &&
          openEditSession.variables !== undefined &&
          isCurrentScope(openEditSession.variables.scope)) ||
        (saveEdit.isPending &&
          saveEdit.variables !== undefined &&
          isCurrentScope(saveEdit.variables.scope)) ||
        (verifyEdit.isPending &&
          verifyEdit.variables !== undefined &&
          isCurrentScope(verifyEdit.variables.scope)),
    },
    delete: {
      target: deleteTarget,
      status: deleteStatus,
      error: deleteError,
      unknown: deleteStatus === 'unknown',
      request: requestDelete,
      confirm: (comment: ExternalTaskComment) => {
        const scope = presentationScopeRef.current;
        if (scope === null) return;
        confirmDelete.mutate({
          scope,
          commentId: comment.remoteId,
          lookupToken: comment.lookupToken,
        });
      },
      cancel: cancelDelete,
      dismiss: () => {
        setDeleteTarget(null);
        setDeleteStatus('idle');
        setDeleteError(null);
      },
      pending:
        confirmDelete.isPending &&
        confirmDelete.variables !== undefined &&
        isCurrentScope(confirmDelete.variables.scope),
    },
  };
}
