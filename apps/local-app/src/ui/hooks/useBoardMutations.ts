import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createEpic,
  deleteEpic,
  updateEpic,
  type CreateEpicInput,
} from '@/ui/pages/board/lib/board-api';
import type { Epic, EpicsQueryData } from '@/ui/types';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { recordBoardDeletion } from '@/ui/lib/board-membership';
import { stageBoardEdit } from './board/usePendingBoardEdits';
import { publishBoardWrite } from '@/ui/lib/board-snapshot';
import { boardListScope, refreshBoardCache, type BoardListKey } from '@/ui/lib/board-cache';

type ToastFn = (args: { title: string; description: string; variant?: 'destructive' }) => void;

type UpdateEpicMutationVars = {
  id: string;
  data: Partial<Epic>;
  skipSuccessToast?: boolean;
};

type DeleteEpicMutationVars = {
  target: Epic;
  canDelete: () => boolean;
  onDispatch: () => void;
};

export interface UseBoardMutationsArgs {
  canAct?: () => boolean;
  epicsKey: BoardListKey;
  toast: ToastFn;
}

type OptimisticContext = {
  epicsKey: BoardListKey;
  release: () => void;
  action: 'create' | 'update' | 'delete';
  canAct?: () => boolean;
  skipSuccessToast?: boolean;
  includeCounts?: boolean;
};

/**
 * A dialog write is sent when the user confirms it, or it fails then. A paused mutation
 * would be sent on reconnect, after its dialog closed or the Board changed scope.
 */
const DIALOG_WRITE = { networkMode: 'always' } as const;

export interface UseBoardMutationsResult {
  createMutation: ReturnType<
    typeof useMutation<unknown, unknown, CreateEpicInput, OptimisticContext>
  >;
  updateMutation: ReturnType<
    typeof useMutation<unknown, unknown, UpdateEpicMutationVars, OptimisticContext>
  >;
  deleteMutation: ReturnType<
    typeof useMutation<unknown, unknown, DeleteEpicMutationVars, OptimisticContext>
  >;
  mutateUpdateEpicStatus: (
    epic: Pick<Epic, 'id' | 'version'>,
    statusId: string,
    options?: { skipSuccessToast?: boolean },
  ) => void;
  mutateUpdateEpicStatusAsync: (
    epic: Pick<Epic, 'id' | 'version'>,
    statusId: string,
    options?: { skipSuccessToast?: boolean },
  ) => Promise<unknown>;
  mutateUpdateEpicAgentAsync: (
    epic: Pick<Epic, 'id' | 'version'>,
    agentId: string | null,
    options?: { skipSuccessToast?: boolean },
  ) => Promise<unknown>;
}

export function useBoardMutations({
  canAct,
  epicsKey,
  toast,
}: UseBoardMutationsArgs): UseBoardMutationsResult {
  const queryClient = useQueryClient();
  const fetchFn = useFetchFactory();
  const apiFetch: typeof fetchFn = (input, init) => {
    if (canAct && !canAct()) throw new Error('The Board is no longer available for this change.');
    return fetchFn(input, init);
  };

  function settle(
    result: Epic | void,
    error: unknown,
    variables: Partial<Epic> | UpdateEpicMutationVars | DeleteEpicMutationVars,
    context?: OptimisticContext,
  ) {
    if (!context) return;
    const { epicsKey: key, action, includeCounts, skipSuccessToast } = context;
    // A write from a previous view may settle during verification. Its result
    // still belongs to that view, but it must not cancel a recovery read.
    const refetch =
      (!context.canAct || context.canAct()) &&
      !(error && 'canDelete' in variables && !variables.canDelete());
    let rootsChanged = false;
    if (!error) {
      if (action === 'delete' && 'target' in variables) {
        rootsChanged = publishBoardWrite(
          queryClient,
          key,
          { kind: 'delete', id: variables.target.id },
          refetch,
        );
        recordBoardDeletion(queryClient, variables.target, key[2]);
      } else if (action !== 'delete' && result) {
        rootsChanged = publishBoardWrite(queryClient, key, { kind: action, row: result }, refetch);
      }
    }
    context.release();
    void refreshBoardCache(queryClient, {
      ...boardListScope(key),
      refetch,
      includeCounts: rootsChanged ? false : includeCounts,
    });

    if (!queryClient.getQueryCache().find({ queryKey: key, exact: true })?.isActive()) return;
    if (error) {
      toast({
        title: 'Error',
        description: error instanceof Error ? error.message : `Failed to ${action} epic`,
        variant: 'destructive',
      });
    } else if (!skipSuccessToast) {
      toast({ title: 'Success', description: `Epic ${action}d successfully` });
    }
  }

  const createMutation = useMutation({
    ...DIALOG_WRITE,
    mutationFn: (data: CreateEpicInput) => createEpic(data, apiFetch),
    onMutate: (data): OptimisticContext => ({
      epicsKey,
      canAct,
      action: 'create',
      release: stageBoardEdit(queryClient, epicsKey, { kind: 'create', data }),
    }),
    onSettled: settle,
  });

  const updateMutation = useMutation({
    ...DIALOG_WRITE,
    mutationFn: ({ id, data }: UpdateEpicMutationVars) => updateEpic(id, data, apiFetch),
    onMutate: ({ id, data, skipSuccessToast }): OptimisticContext => {
      const rootTitleOnly =
        data.title !== undefined &&
        Object.keys(data).every((field) => field === 'version' || field === 'title') &&
        queryClient
          .getQueryData<EpicsQueryData>(epicsKey)
          ?.items.some((row) => row.id === id && !row.parentId);
      return {
        epicsKey,
        canAct,
        action: 'update',
        skipSuccessToast,
        includeCounts: !rootTitleOnly,
        release: stageBoardEdit(queryClient, epicsKey, { kind: 'update', id, data }),
      };
    },
    onSettled: settle,
  });

  const deleteMutation = useMutation({
    ...DIALOG_WRITE,
    retry: false,
    mutationFn: ({ target, canDelete, onDispatch }: DeleteEpicMutationVars) =>
      deleteEpic(
        target.id,
        (input, init) => {
          if (!canDelete()) throw new Error('The Board selection has changed.');
          onDispatch();
          return apiFetch(input, init);
        },
        target.parentId,
      ),
    onMutate: ({ target, canDelete }): OptimisticContext => {
      if (!canDelete()) throw new Error('The Board selection has changed.');
      return {
        epicsKey,
        canAct,
        action: 'delete',
        skipSuccessToast: true,
        release: stageBoardEdit(queryClient, epicsKey, { kind: 'delete', id: target.id }),
      };
    },
    onSettled: settle,
  });

  const { mutate, mutateAsync } = updateMutation;
  const mutateUpdateEpicStatus = useCallback(
    (
      epic: Pick<Epic, 'id' | 'version'>,
      statusId: string,
      options?: { skipSuccessToast?: boolean },
    ) => {
      if (canAct && !canAct()) return;
      mutate({
        id: epic.id,
        data: { statusId, version: epic.version },
        skipSuccessToast: options?.skipSuccessToast,
      });
    },
    [canAct, mutate],
  );

  const mutateUpdateEpicStatusAsync = useCallback(
    (
      epic: Pick<Epic, 'id' | 'version'>,
      statusId: string,
      options?: { skipSuccessToast?: boolean },
    ) => {
      if (canAct && !canAct()) return Promise.resolve();
      return mutateAsync({
        id: epic.id,
        data: { statusId, version: epic.version },
        skipSuccessToast: options?.skipSuccessToast,
      });
    },
    [canAct, mutateAsync],
  );

  const mutateUpdateEpicAgentAsync = useCallback(
    (
      epic: Pick<Epic, 'id' | 'version'>,
      agentId: string | null,
      options?: { skipSuccessToast?: boolean },
    ) => {
      if (canAct && !canAct()) return Promise.resolve();
      return mutateAsync({
        id: epic.id,
        data: { agentId, version: epic.version },
        skipSuccessToast: options?.skipSuccessToast,
      });
    },
    [canAct, mutateAsync],
  );

  return {
    createMutation,
    updateMutation,
    deleteMutation,
    mutateUpdateEpicStatus,
    mutateUpdateEpicStatusAsync,
    mutateUpdateEpicAgentAsync,
  };
}
