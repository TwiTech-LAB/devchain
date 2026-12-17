import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  onlineManager,
  useMutation,
  type UseMutationOptions,
  useQuery,
  useQueryClient,
  useInfiniteQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import type {
  ExternalTaskActionResult,
  ExternalTaskComment,
  ExternalTaskCommentInput,
  ExternalTaskCommentPage,
  ExternalTaskDetail,
  ExternalTaskStatusInput,
} from '@/modules/external-integrations/models/external-provider.models';
import type { LinkedTaskComment } from './useLinkedTaskComment';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import type { ExternalBoardProvider } from '@/ui/lib/external-board';
import { externalMyWorkQueryKeys } from '@/ui/lib/external-my-work';
import { externalTaskDetailQueryOptions } from '@/ui/lib/external-task-detail-query';
import type { IntegrationConnectionEpoch } from '@/ui/lib/integration-connections';
import {
  isSameIntegrationPresentationScope,
  validIntegrationProjectId,
  withIntegrationProjectId,
  type IntegrationPresentationScope,
} from '@/ui/lib/integration-project-scope';
import { fetchJsonOrThrow, type FetchFn } from '@/ui/lib/sessions';

export type ExternalTaskMutation =
  | { action: 'change_status'; input: ExternalTaskStatusInput }
  | { action: 'add_comment'; input: ExternalTaskCommentInput };

export interface ExternalTaskMutationVariables {
  operationId: number;
  checkComment?: () => Error | null;
  settleComment?: (error: Error | null) => void;
  scope: IntegrationPresentationScope;
  request: ExternalTaskMutation;
  identityAccepted: boolean;
  cacheKeys: {
    comments: ReturnType<typeof externalMyWorkQueryKeys.taskComments>;
    detail: ReturnType<typeof externalMyWorkQueryKeys.taskDetail>;
    landing: ReturnType<typeof externalMyWorkQueryKeys.landing>;
  };
  apiFetch: FetchFn;
}

interface ExternalTaskMutationCallbacks {
  onSuccess?: (result: ExternalTaskActionResult) => void;
  onError?: (error: Error) => void;
  onSettled?: (result: ExternalTaskActionResult | undefined, error: Error | null) => void;
}

export const MAX_DUPLICATE_ONLY_CHASE_PAGES = 3;
export const COMMENTS_CHANGED_WHILE_LOADING_MESSAGE =
  'Comments changed while loading. Continue to load earlier.';

/**
 * Live-region text for one chase attempt. Each fetch inside a Load earlier
 * action emits its own attempt number so screen readers announce progress
 * while duplicate-only pages are being traversed.
 */
export function chaseAttemptMessage(attempt: number): string {
  return `Loading earlier comments (attempt ${attempt} of ${MAX_DUPLICATE_ONLY_CHASE_PAGES})…`;
}

function mutationRequest(mutation: ExternalTaskMutation): { path: string; method: string } {
  if (mutation.action === 'change_status') return { path: 'status', method: 'PUT' };
  return { path: 'comments', method: 'POST' };
}

function copyMutationRequest(request: ExternalTaskMutation): ExternalTaskMutation {
  if (request.action === 'change_status') {
    return { action: 'change_status', input: { ...request.input } };
  }
  return { action: 'add_comment', input: { ...request.input } };
}

/**
 * Resolves the next page cursor. Stops on a missing (adapter-terminal) cursor
 * or a cursor that already produced a page — a repeated offset would loop the
 * same history forever.
 */
export function nextCommentPageParam(
  lastPage: ExternalTaskCommentPage,
  allPageParams: Array<string | null>,
): string | undefined {
  const cursor = lastPage.nextCursor;
  if (cursor === null || allPageParams.includes(cursor)) return undefined;
  return cursor;
}

/**
 * Merges newest-first pages into a unique newest-first list. Pages arrive
 * newest page first, so the first copy of a duplicated remote ID is the
 * newest copy.
 */
export function mergeExternalTaskCommentPages(
  pages: readonly ExternalTaskCommentPage[],
): ExternalTaskComment[] {
  const seen = new Set<string>();
  const merged: ExternalTaskComment[] = [];
  for (const page of pages) {
    for (const comment of page.comments) {
      if (seen.has(comment.remoteId)) continue;
      seen.add(comment.remoteId);
      merged.push(comment);
    }
  }
  return merged;
}

export function useExternalTaskController(
  provider: ExternalBoardProvider,
  taskId: string | null,
  {
    enabled,
    connectionEpoch,
    projectId,
    expectedLinkedEpicId,
    linkedComment,
  }: {
    enabled: boolean;
    connectionEpoch: IntegrationConnectionEpoch | null;
    projectId: string | null;
    expectedLinkedEpicId?: string | null;
    linkedComment?: LinkedTaskComment;
  },
) {
  const apiFetch = useFetchFactory();
  const queryClient = useQueryClient();
  const scopedProjectId = validIntegrationProjectId(projectId);
  const admitted = enabled && scopedProjectId !== null;
  const presentationScope = useMemo<IntegrationPresentationScope | null>(
    () =>
      admitted && connectionEpoch !== null && taskId !== null
        ? { projectId: scopedProjectId, provider, connectionEpoch, taskId }
        : null,
    [admitted, connectionEpoch, provider, scopedProjectId, taskId],
  );
  const presentationScopeRef = useRef(presentationScope);
  presentationScopeRef.current = presentationScope;
  const nextOperationIdRef = useRef(1);
  const currentOperationIdRef = useRef<number | null>(null);
  const encodedTaskId = taskId ? encodeURIComponent(taskId) : '';
  const [localText, setLocalText] = useState('');
  const [commentsMessage, setCommentsMessage] = useState<string | null>(null);

  useEffect(() => {
    currentOperationIdRef.current = null;
    setLocalText('');
    setCommentsMessage(null);
  }, [enabled, provider, taskId, connectionEpoch, scopedProjectId, expectedLinkedEpicId]);

  const detail = useQuery(
    externalTaskDetailQueryOptions(
      apiFetch,
      provider,
      connectionEpoch,
      scopedProjectId,
      taskId ?? '',
      { enabled: admitted },
    ),
  );

  const submissionRef = useRef<{
    scope: IntegrationPresentationScope;
    identityAccepted: boolean;
    apiFetch: FetchFn;
    linkedComment?: LinkedTaskComment;
    linkedOwner: {
      epicId: string;
      scope: IntegrationPresentationScope | null;
      identityAccepted: boolean;
    } | null;
  } | null>(null);

  // A connection can reuse a task ID with a different Epic. A newly opened or
  // re-enabled composer must wait for live detail. An uninterrupted editor can
  // stay focused during a background refetch of the same task.
  const sameOpenTask =
    submissionRef.current?.identityAccepted &&
    isSameIntegrationPresentationScope(submissionRef.current.scope, presentationScope);
  const verified =
    !linkedComment ||
    (admitted &&
      detail.isFetchedAfterMount &&
      detail.isSuccess &&
      (detail.fetchStatus === 'idle' || sameOpenTask === true));
  const identityAccepted =
    verified &&
    (expectedLinkedEpicId == null ||
      (detail.data !== undefined &&
        (!linkedComment || detail.data.remoteId === taskId) &&
        detail.data.linkState.linked &&
        detail.data.linkState.epicId === expectedLinkedEpicId));
  const identityMismatch =
    verified && expectedLinkedEpicId != null && detail.data !== undefined && !identityAccepted;
  // A stale event handler must never borrow a later editor's verified task.
  const linkedOwner = useMemo(
    () =>
      expectedLinkedEpicId == null
        ? null
        : { epicId: expectedLinkedEpicId, scope: presentationScope, identityAccepted },
    [expectedLinkedEpicId, presentationScope, identityAccepted],
  );

  // A brief outage can begin and end between capture and the mutation body.
  // Wait for a new successful detail read even if the cached data is identical.
  const disconnect = useRef<{ updates: number } | null>(null);
  useLayoutEffect(() => {
    disconnect.current = null;
    if (!linkedOwner?.scope) return;
    const { provider, connectionEpoch, taskId } = linkedOwner.scope;
    const key = externalMyWorkQueryKeys.taskDetail(provider, connectionEpoch, taskId);
    const markOffline = (online: boolean) => {
      if (!online)
        disconnect.current = { updates: queryClient.getQueryState(key)?.dataUpdateCount ?? 0 };
    };
    markOffline(onlineManager.isOnline());
    return onlineManager.subscribe(markOffline);
  }, [linkedOwner, queryClient]);
  const clearComment = linkedComment?.clear;
  useLayoutEffect(() => {
    if (identityMismatch) clearComment?.();
  }, [identityMismatch, clearComment]);
  useEffect(() => {
    if (!identityAccepted) currentOperationIdRef.current = null;
  }, [identityAccepted]);
  useLayoutEffect(() => {
    submissionRef.current =
      presentationScope === null
        ? null
        : { scope: presentationScope, identityAccepted, apiFetch, linkedComment, linkedOwner };
    return () => {
      submissionRef.current = null;
    };
  });

  const isCurrentOperation = useCallback(
    (variables: ExternalTaskMutationVariables) =>
      currentOperationIdRef.current === variables.operationId &&
      isSameIntegrationPresentationScope(variables.scope, presentationScopeRef.current),
    [],
  );

  // Memoized so `loadEarlier` below keeps a stable identity: the key is rebuilt
  // by value on every render and would otherwise defeat its own useCallback.
  const commentsKey = useMemo(
    () => externalMyWorkQueryKeys.taskComments(provider, connectionEpoch, taskId ?? ''),
    [provider, connectionEpoch, taskId],
  );
  const commentsQuery = useInfiniteQuery({
    queryKey: commentsKey,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) =>
      fetchJsonOrThrow<ExternalTaskCommentPage>(
        withIntegrationProjectId(
          `/api/integrations/my-work/${provider}/tasks/${encodedTaskId}/comments${
            pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`
          }`,
          scopedProjectId,
        ),
        { signal },
        'Task comments could not be loaded.',
        apiFetch,
      ),
    enabled: admitted && connectionEpoch !== null && taskId !== null && identityAccepted,
    getNextPageParam: (lastPage, _allPages, _lastPageParam, allPageParams) =>
      nextCommentPageParam(lastPage, allPageParams),
  });
  const { fetchNextPage } = commentsQuery;

  const loadEarlier = useCallback(async (): Promise<void> => {
    if (!identityAccepted || commentsQuery.isFetchingNextPage) return;
    const readState = (): { hasNext: boolean; uniqueCount: number } => {
      const data =
        queryClient.getQueryData<InfiniteData<ExternalTaskCommentPage, string | null>>(commentsKey);
      if (!data || data.pages.length === 0) return { hasNext: false, uniqueCount: 0 };
      const lastPage = data.pages[data.pages.length - 1]!;
      return {
        hasNext: nextCommentPageParam(lastPage, data.pageParams) !== undefined,
        uniqueCount: mergeExternalTaskCommentPages(data.pages).length,
      };
    };

    let state = readState();
    if (!state.hasNext) return;
    // A duplicate-only page does not end the chase: an advancing Jira cursor
    // can still reach older unique comments, but only three such pages per
    // action so a churn loop cannot fetch unbounded.
    for (let attempt = 1; attempt <= MAX_DUPLICATE_ONLY_CHASE_PAGES; attempt += 1) {
      setCommentsMessage(chaseAttemptMessage(attempt));
      const uniqueBefore = state.uniqueCount;
      // fetchNextPage swallows errors unless throwOnError is set; a swallowed
      // failure would look exactly like a duplicate-only page and retry the
      // same failed cursor. Stop on failure with the query error state left
      // intact so the Retry UI can render from it.
      try {
        await fetchNextPage({ throwOnError: true });
      } catch {
        setCommentsMessage(null);
        return;
      }
      state = readState();
      if (state.uniqueCount > uniqueBefore || !state.hasNext) {
        setCommentsMessage(null);
        return;
      }
    }
    setCommentsMessage(COMMENTS_CHANGED_WHILE_LOADING_MESSAGE);
  }, [identityAccepted, commentsQuery.isFetchingNextPage, fetchNextPage, commentsKey, queryClient]);

  const options: UseMutationOptions<
    ExternalTaskActionResult,
    Error,
    ExternalTaskMutationVariables
  > = {
    mutationFn: async (variables): Promise<ExternalTaskActionResult> => {
      const { scope, request, apiFetch: capturedFetch } = variables;
      if (!variables.identityAccepted) {
        throw new Error('Linked task unavailable for the current connection.');
      }
      const blocked = variables.checkComment?.();
      if (blocked) throw blocked;
      const target = mutationRequest(request);
      return fetchJsonOrThrow<ExternalTaskActionResult>(
        withIntegrationProjectId(
          `/api/integrations/my-work/${scope.provider}/tasks/${encodeURIComponent(scope.taskId)}/${target.path}`,
          scope.projectId,
        ),
        {
          method: target.method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.input),
        },
        'The remote action could not be completed.',
        capturedFetch,
      );
    },
    // Observer callbacks disappear with the dialog. This mutation still
    // settles the exact submission captured by its route.
    onSettled: (_result, error, variables) => variables.settleComment?.(error),
    onSuccess: async (_result, variables) => {
      const { request, cacheKeys } = variables;
      if (request.action === 'add_comment') {
        // Reset to the initial page only: a full infinite refetch would replay
        // every older cursor the user already paged through.
        if (!variables.settleComment && isCurrentOperation(variables)) setLocalText('');
        await queryClient.cancelQueries({ queryKey: cacheKeys.comments, exact: true });
        queryClient.resetQueries({ queryKey: cacheKeys.comments, exact: true });
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: cacheKeys.detail,
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: cacheKeys.landing,
        }),
      ]);
    },
  };
  const taskMutation = useMutation(options);
  // Online-mode mutations resume before queries revalidate. Only linked
  // comments must fail immediately instead of waiting for reconnect.
  const commentMutation = useMutation({ ...options, networkMode: 'always', retry: false });

  const captureMutation = useCallback(
    (request: ExternalTaskMutation): ExternalTaskMutationVariables | null => {
      const submission = submissionRef.current;
      if (submission === null) return null;
      if (request.action === 'add_comment' && submission.linkedOwner !== linkedOwner) return null;
      let settleComment: ExternalTaskMutationVariables['settleComment'];
      if (submission.linkedComment && request.action === 'add_comment') {
        if (!submission.identityAccepted) return null;
        const finish = submission.linkedComment.begin();
        if (!finish) return null;
        settleComment = finish;
      }
      const operationId = nextOperationIdRef.current;
      nextOperationIdRef.current += 1;
      currentOperationIdRef.current = operationId;
      const { scope } = submission;
      const detailKey = externalMyWorkQueryKeys.taskDetail(
        scope.provider,
        scope.connectionEpoch,
        scope.taskId,
      );
      let checkComment: ExternalTaskMutationVariables['checkComment'];
      if (linkedOwner && request.action === 'add_comment') {
        const interruption = disconnect.current;
        checkComment = () => {
          if (!onlineManager.isOnline()) {
            return new Error(
              'The browser was offline. Reconnect, wait for the task check, then submit again.',
            );
          }
          const current = queryClient.getQueryState<ExternalTaskDetail>(detailKey);
          if (
            submissionRef.current?.linkedOwner !== linkedOwner ||
            !linkedOwner.identityAccepted ||
            currentOperationIdRef.current !== operationId ||
            disconnect.current !== interruption ||
            current?.status !== 'success' ||
            current.fetchStatus !== 'idle' ||
            current.isInvalidated ||
            (interruption && current.dataUpdateCount <= interruption.updates) ||
            current.data?.remoteId !== scope.taskId ||
            !current.data.linkState.linked ||
            current.data.linkState.epicId !== linkedOwner.epicId
          )
            return new Error('Wait for the linked task to be verified, then submit again.');
          return null;
        };
        // A reconnect in TanStack's asynchronous onMutate gap must not
        // turn an offline click into a valid submission.
        const blocked = checkComment();
        if (blocked) checkComment = () => blocked;
      }
      return {
        operationId,
        checkComment,
        settleComment,
        scope,
        request: copyMutationRequest(request),
        identityAccepted: submission.identityAccepted,
        cacheKeys: {
          comments: externalMyWorkQueryKeys.taskComments(
            scope.provider,
            scope.connectionEpoch,
            scope.taskId,
          ),
          detail: detailKey,
          landing: externalMyWorkQueryKeys.landing(scope.provider, scope.connectionEpoch),
        },
        apiFetch: submission.apiFetch,
      };
    },
    [linkedOwner, queryClient],
  );

  const mutate = useCallback(
    (request: ExternalTaskMutation, callbacks?: ExternalTaskMutationCallbacks) => {
      const variables = captureMutation(request);
      if (variables === null) return;
      const target = variables.checkComment ? commentMutation : taskMutation;
      target.mutate(variables, {
        onSuccess: (result, settledVariables) => {
          if (isCurrentOperation(settledVariables)) callbacks?.onSuccess?.(result);
        },
        onError: (error, settledVariables) => {
          if (isCurrentOperation(settledVariables)) callbacks?.onError?.(error);
        },
        onSettled: (result, error, settledVariables) => {
          if (isCurrentOperation(settledVariables)) callbacks?.onSettled?.(result, error);
        },
      });
    },
    [captureMutation, isCurrentOperation, taskMutation, commentMutation],
  );

  const mutateAsync = useCallback(
    (request: ExternalTaskMutation) => {
      const variables = captureMutation(request);
      return variables === null
        ? Promise.reject(new Error('Integration requests are unavailable.'))
        : (variables.checkComment ? commentMutation : taskMutation).mutateAsync(variables);
    },
    [captureMutation, taskMutation, commentMutation],
  );

  const { reset: resetQueryMutation } = taskMutation;
  const { reset: resetCommentMutation } = commentMutation;
  const resetMutation = useCallback(() => {
    currentOperationIdRef.current = null;
    resetQueryMutation();
    resetCommentMutation();
  }, [resetQueryMutation, resetCommentMutation]);

  const mutation =
    commentMutation.variables && isCurrentOperation(commentMutation.variables)
      ? commentMutation
      : taskMutation;
  const mutationPresentationCurrent =
    mutation.variables === undefined || isCurrentOperation(mutation.variables);
  const presentedMutation = {
    ...mutation,
    mutate,
    mutateAsync,
    reset: resetMutation,
    data: mutationPresentationCurrent ? mutation.data : undefined,
    error: mutationPresentationCurrent ? mutation.error : null,
    variables: mutationPresentationCurrent ? mutation.variables?.request : undefined,
    capturedVariables: mutationPresentationCurrent ? mutation.variables : undefined,
    status: mutationPresentationCurrent ? mutation.status : ('idle' as const),
    isIdle: mutationPresentationCurrent ? mutation.isIdle : true,
    isPending: mutationPresentationCurrent ? mutation.isPending : false,
    isSuccess: mutationPresentationCurrent ? mutation.isSuccess : false,
    isError: mutationPresentationCurrent ? mutation.isError : false,
    failureCount: mutationPresentationCurrent ? mutation.failureCount : 0,
    failureReason: mutationPresentationCurrent ? mutation.failureReason : null,
    submittedAt: mutationPresentationCurrent ? mutation.submittedAt : 0,
  };

  // Avoid merging every history page on each keystroke. The merged array is private.
  const chronologicalComments = useMemo(
    () =>
      identityAccepted && commentsQuery.data
        ? mergeExternalTaskCommentPages(commentsQuery.data.pages).reverse()
        : [],
    [identityAccepted, commentsQuery.data],
  );

  const activeComment = identityAccepted ? linkedComment : undefined;
  return {
    detail: identityAccepted ? detail : { ...detail, data: undefined },
    comments: identityAccepted ? commentsQuery : { ...commentsQuery, data: undefined },
    chronologicalComments,
    loadEarlier,
    commentText: activeComment?.text ?? localText,
    setCommentText: activeComment?.setText ?? setLocalText,
    linkedComment: activeComment,
    commentsMessage,
    mutation: presentedMutation,
    identityAccepted,
    identityMismatch,
    connectionEpoch,
  };
}
