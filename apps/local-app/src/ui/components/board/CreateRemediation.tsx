import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { isRemediationSourceKind } from '@/modules/storage/models/domain.models';
import {
  EpicFormDialog,
  epicCreateFields,
  type EpicFormData,
  type EpicFormDialogProps,
} from '@/ui/components/board/EpicFormDialog';
import { Button } from '@/ui/components/ui/button';
import { useBoardSync } from '@/ui/hooks/useBoardSync';
import { useCrudMutation } from '@/ui/hooks/useCrudMutations';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { epicRelationQueryKeys } from '@/ui/lib/epic-relations';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { trackQueries } from '@/ui/lib/tracks';
import { cn } from '@/ui/lib/utils';
import type { FetchFn } from '@/ui/lib/api-transport';
import { createEpic } from '@/ui/pages/board/lib/board-api';
import type { Epic } from '@/ui/types';

/** The destination of one create: the draft's project and track (null for Main). */
export interface RemediationTarget {
  projectId: string;
  trackId: string | null;
  form: EpicFormData;
}

/** Sends one remediation create. */
export function postRemediation({ projectId, trackId, form }: RemediationTarget, fetchFn: FetchFn) {
  return createEpic(
    { projectId, trackId: trackId ?? undefined, ...epicCreateFields(form) },
    fetchFn,
  );
}

/** The cache refresh and the toast after a remediation create. */
export const remediationCreated = {
  invalidateKeys: ({ projectId }: RemediationTarget) => [
    boardCacheKeys.project(projectId),
    epicRelationQueryKeys.detailRoot(),
    epicRelationQueryKeys.batchRoot(),
  ],
  toast: {
    success: () => ({ title: 'Epic created', description: 'The new epic is on the Board.' }),
  },
};

interface RemediationCreate {
  mutate: (vars: RemediationTarget) => void;
  reset: () => void;
  isPending: boolean;
  error: unknown;
}

/** The create request of a remediation draft. Its owner reads `isPending` to guard the trigger. */
function useCreateRemediation(onCreated: () => void): RemediationCreate {
  const apiFetch = useFetchFactory();
  return useCrudMutation({
    ...remediationCreated,
    mutationFn: (vars: RemediationTarget) => postRemediation(vars, apiFetch),
    onSuccessSideEffects: onCreated,
  });
}

export function CreateRemediation({
  epic,
  projectName,
  className,
}: {
  epic: Epic;
  projectName?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const eligible = !epic.parentId && isRemediationSourceKind(epic.kind);
  const create = useCreateRemediation(() => setOpen(false));
  return (
    <>
      {eligible && (
        <Button
          size="sm"
          variant="outline"
          className={cn('gap-1.5', className)}
          onClick={() => {
            create.reset();
            setOpen(true);
          }}
          disabled={create.isPending}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Create remediation
        </Button>
      )}
      {open && (
        <RemediationDialog
          epic={epic}
          trackId={epic.trackId ?? null}
          onOpenChange={setOpen}
          activeProjectName={projectName}
          onSubmit={(form) =>
            create.mutate({ projectId: epic.projectId, trackId: epic.trackId ?? null, form })
          }
          isSubmitting={create.isPending}
          error={create.error ? getErrorMessage(create.error, 'Failed to create epic') : undefined}
        />
      )}
    </>
  );
}

/**
 * An open remediation draft for a caller that owns its open state, its values and its save
 * apart from the trigger. `sourceLost` rereads the phase list, which then clears the source
 * and keeps the text. Writes follow the caller's `BoardAccessContext`.
 */
export function RemediationEditor({
  epic,
  trackId,
  notice,
  projectName,
  sourceLost,
  onClose,
  ...props
}: {
  /** The source at open. */
  epic: Epic;
  /** The destination track; the source list, the validation and the create all use it. */
  trackId: string | null;
  notice?: string;
  projectName?: string;
  sourceLost: boolean;
  onClose: () => void;
} & Pick<
  EpicFormDialogProps,
  'initialDraft' | 'onDraftChange' | 'onSubmit' | 'isSubmitting' | 'error'
>) {
  const queryClient = useQueryClient();
  const backend = useAmbientBackend();
  const { projectId } = epic;
  useEffect(() => {
    if (!sourceLost) return;
    void queryClient.invalidateQueries({
      queryKey: boardCacheKeys.remediationSources(projectId, backend, trackId ?? undefined),
    });
  }, [backend, projectId, queryClient, sourceLost, trackId]);
  return (
    <RemediationDialog
      {...props}
      // Edits made while the submitted values are saved would be lost on success.
      lockFields={props.isSubmitting}
      epic={epic}
      trackId={trackId}
      notice={notice}
      onOpenChange={(open) => !open && onClose()}
      activeProjectName={projectName}
    />
  );
}

function RemediationDialog({
  epic,
  trackId,
  ...props
}: { epic: Epic; trackId: string | null } & Pick<
  EpicFormDialogProps,
  | 'onOpenChange'
  | 'activeProjectName'
  | 'onSubmit'
  | 'isSubmitting'
  | 'error'
  | 'notice'
  | 'initialDraft'
  | 'onDraftChange'
  | 'lockFields'
>) {
  // The detail subscription only follows the open epic. A draft can select another source.
  useBoardSync({ selectedProjectId: epic.projectId, parentFilter: undefined });
  const apiFetch = useFetchFactory();
  const tracks = useQuery({
    ...trackQueries.list(apiFetch, epic.projectId),
    enabled: !!trackId,
  });
  const trackName = trackId
    ? (tracks.data?.find((row) => row.id === trackId)?.name ?? trackId)
    : 'Main';
  return (
    <EpicFormDialog
      {...props}
      open
      onCancel={() => props.onOpenChange(false)}
      projectId={epic.projectId}
      trackId={trackId ?? undefined}
      trackName={trackName}
      initialSource={epic}
      parentId="none"
      parentCandidates={[]}
      onParentChange={() => undefined}
      hasParentFilter={false}
      activeParent={null}
    />
  );
}
