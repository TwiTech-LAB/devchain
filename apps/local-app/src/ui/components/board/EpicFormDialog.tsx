import { useBoardAccess, BoardVerificationNotice } from './BoardVerification';
import { useQuery } from '@tanstack/react-query';
import { GitBranch } from 'lucide-react';
import { useAmbientBackend, useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { fetchRemediationSources, type CreateEpicInput } from '@/ui/pages/board/lib/board-api';
import { EpicKindSelect, type EpicKind } from './EpicKindSelect';
import { isRemediationSourceKind } from '@/modules/storage/models/domain.models';
import { boardCacheKeys } from '@/ui/lib/board-cache';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { Textarea } from '@/ui/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import type { Epic } from './types';

export interface EpicFormData {
  title: string;
  description: string;
  tags: string;
  kind?: EpicKind;
  relation?: CreateEpicInput['relation'];
}

/** The values of an open draft that a caller keeps outside the dialog. */
export interface EpicFormDraft
  extends Pick<EpicFormData, 'title' | 'description' | 'tags' | 'kind'> {
  sourceId: string;
}

export function epicCreateFields({
  title,
  description,
  tags,
  ...classification
}: EpicFormData): CreateEpicInput {
  return {
    title,
    description: description || null,
    tags: tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
    ...classification,
  };
}

/** A root Phase or General epic of the form's track. */
function isEligibleSource(epic: Epic | undefined, trackId: string | undefined): boolean {
  return (
    !!epic &&
    !epic.parentId &&
    (epic.trackId ?? undefined) === trackId &&
    isRemediationSourceKind(epic.kind)
  );
}

export interface EpicFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeProjectName?: string;
  projectId?: string;
  trackName?: string;
  trackId?: string;
  initialSource?: Epic;
  error?: string;
  parentId: string;
  onParentChange: (parentId: string) => void;
  parentCandidates: Epic[];
  hasParentFilter: boolean;
  activeParent: Epic | null;
  onSubmit: (data: EpicFormData) => void;
  onCancel: () => void;
  isSubmitting: boolean;
  isTrackLoading?: boolean;
  /** A short message about a change of the draft, above any error. */
  notice?: string;
  /** The values to start from; without them the form starts empty. */
  initialDraft?: EpicFormDraft;
  /** Receives the values after each change. */
  onDraftChange?: (draft: EpicFormDraft) => void;
  /** Makes the text fields read-only, for example while the submitted values are being saved. */
  lockFields?: boolean;
  parentNotice?: { title: string; message: string; pending?: boolean; retry?: () => void };
  destinationNotice?: {
    message: string;
    accept?: { label: string; onClick: () => void };
  };
}

export function EpicFormDialog({
  open,
  onOpenChange,
  activeProjectName,
  projectId,
  trackName,
  trackId,
  initialSource,
  error,
  parentId,
  onParentChange,
  parentCandidates,
  hasParentFilter,
  activeParent,
  onSubmit,
  onCancel,
  isSubmitting,
  isTrackLoading,
  destinationNotice,
  parentNotice,
  notice,
  lockFields = false,
  initialDraft,
  onDraftChange,
}: EpicFormDialogProps) {
  const { verification } = useBoardAccess();
  const apiFetch = useFetchFactory();
  const backend = useAmbientBackend();
  const [kind, setKind] = useState<EpicKind | undefined>(
    initialDraft ? initialDraft.kind : initialSource ? 'remediation' : undefined,
  );
  // The source ID changes only on five events: a user selection, the mount, a track
  // change, the page's epic losing eligibility while open, and a list fetched after the
  // mount that lacks the ID. A list cached before the mount never clears it.
  const initialEligible = isEligibleSource(initialSource, trackId);
  const [source, setSource] = useState({
    trackId,
    id: initialDraft?.sourceId ?? (initialEligible ? initialSource!.id : ''),
  });
  const [sourcePropsEligible, setSourcePropsEligible] = useState(initialEligible);
  const root = parentId === 'none';
  const remediation = root && kind === 'remediation';
  const sources = useQuery({
    queryKey: boardCacheKeys.remediationSources(projectId, backend, trackId),
    queryFn: ({ signal }) => fetchRemediationSources(projectId!, trackId, apiFetch, signal),
    enabled: Boolean(
      open && remediation && projectId && !verification && !destinationNotice && !isTrackLoading,
    ),
  });
  // Detail and picker queries refresh independently: for the page's own epic, the
  // newer of the list row and the props decides.
  const candidates = (sources.data ?? []).flatMap((row) => {
    if (!initialSource || row.id !== initialSource.id || row.version > initialSource.version)
      return [row];
    return initialEligible ? [initialSource] : [];
  });
  const selected = candidates.find(
    (row) => row.id === source.id && isRemediationSourceKind(row.kind),
  );
  const listConfirmed = sources.isFetchedAfterMount && sources.isSuccess && !sources.isFetching;
  if (source.trackId !== trackId) {
    setSource({ trackId, id: '' });
  } else if (sourcePropsEligible !== initialEligible) {
    setSourcePropsEligible(initialEligible);
    if (!initialEligible && source.id === initialSource?.id) setSource({ trackId, id: '' });
  } else if (source.id && !selected && listConfirmed) {
    setSource({ trackId, id: '' });
  }
  const pendingSource =
    source.id &&
    !selected &&
    source.id === initialSource?.id &&
    !candidates.some((row) => row.id === source.id)
      ? initialSource
      : undefined;
  const submitDisabled =
    (remediation && (!selected || sources.isError)) ||
    isSubmitting ||
    isTrackLoading ||
    Boolean(verification || destinationNotice || parentNotice);
  const opener = useRef<HTMLElement | null>(null);
  const [formData, setFormData] = useState<EpicFormData>({
    title: initialDraft?.title ?? '',
    description: initialDraft?.description ?? '',
    tags: initialDraft?.tags ?? '',
  });
  const reportDraft = useRef(onDraftChange);
  useLayoutEffect(() => {
    reportDraft.current = onDraftChange;
  });
  const { title, description, tags } = formData;
  useEffect(() => {
    reportDraft.current?.({ title, description, tags, kind, sourceId: source.id });
  }, [description, kind, source.id, tags, title]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={() => {
          opener.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={() => {
          // The Board opens this dialog from several buttons outside the Radix trigger.
          if (document.activeElement === document.body) opener.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Create Epic</DialogTitle>
          <DialogDescription>
            Create a new epic for {activeProjectName ?? 'this project'}
          </DialogDescription>
        </DialogHeader>
        <BoardVerificationNotice />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!submitDisabled)
              onSubmit({
                ...formData,
                ...(root && kind && { kind }),
                ...(remediation &&
                  selected && { relation: { relatedEpicId: selected.id, relation: 'related' } }),
              });
          }}
          className="space-y-4"
        >
          <div>
            <Label htmlFor="epic-title">Title *</Label>
            <Input
              id="epic-title"
              type="text"
              value={formData.title}
              onChange={(e) => setFormData({ ...formData, title: e.target.value })}
              readOnly={lockFields}
              required
              placeholder="Enter epic title"
            />
          </div>

          {root && (
            <div className="space-y-1">
              <Label htmlFor="epic-type">Type</Label>
              <EpicKindSelect
                creating
                value={kind}
                onChange={setKind}
                disabled={isSubmitting || !!verification}
              />
            </div>
          )}
          {remediation && (
            <div className="space-y-1">
              <Label htmlFor="epic-source">Original phase (required)</Label>
              <Select
                value={selected?.id ?? pendingSource?.id ?? ''}
                required
                onValueChange={(id) => setSource({ trackId, id })}
                disabled={isSubmitting || !!verification || !!destinationNotice || isTrackLoading}
              >
                <SelectTrigger
                  id="epic-source"
                  aria-describedby="epic-source-hint"
                  aria-required="true"
                >
                  <SelectValue
                    placeholder={
                      sources.isLoading ? 'Loading phases…' : 'Choose a phase or general epic'
                    }
                  />
                </SelectTrigger>
                <SelectContent className="max-w-[var(--radix-select-trigger-width)]">
                  {pendingSource && (
                    // Shows the requested source until a list fetched after the mount confirms it.
                    <SelectItem value={pendingSource.id} disabled>
                      {pendingSource.title}
                    </SelectItem>
                  )}
                  {candidates.map((row) => (
                    <SelectItem key={row.id} value={row.id} disabled={!row.kind}>
                      {row.title}
                      {!row.kind && ' · Set its type first'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id="epic-source-hint" className="text-xs text-muted-foreground">
                Links this work to the original phase and counts its time there.
              </p>
              {sources.isError ? (
                <div role="alert" className="text-sm">
                  Could not load original phases.{' '}
                  <Button type="button" variant="link" onClick={() => void sources.refetch()}>
                    Retry
                  </Button>
                </div>
              ) : (
                sources.isSuccess &&
                !candidates.length && (
                  <p role="status" className="text-sm">
                    Create a Phase or General epic in this track first.
                  </p>
                )
              )}
            </div>
          )}

          <div>
            <Label htmlFor="create-epic-description">Description</Label>
            <Textarea
              id="create-epic-description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              readOnly={lockFields}
              placeholder="Optional description"
              rows={3}
            />
          </div>

          <div>
            <Label htmlFor="epic-tags">Tags</Label>
            <Input
              id="epic-tags"
              type="text"
              value={formData.tags}
              onChange={(e) => setFormData({ ...formData, tags: e.target.value })}
              readOnly={lockFields}
              placeholder="tag1, tag2, tag3"
            />
            <p className="text-xs text-muted-foreground mt-1">Separate tags with commas</p>
          </div>

          {(hasParentFilter || (parentCandidates.length > 0 && parentId !== 'none')) && (
            <div>
              <Label htmlFor="epic-parent">Parent</Label>
              <Select
                value={parentId}
                onValueChange={onParentChange}
                disabled={isSubmitting || !!verification}
              >
                <SelectTrigger
                  id="epic-parent"
                  aria-describedby={parentNotice ? 'epic-parent-notice' : undefined}
                  aria-invalid={parentNotice && !parentNotice.pending ? true : undefined}
                >
                  <SelectValue placeholder="Select parent epic" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No parent</SelectItem>
                  {parentNotice &&
                    !parentCandidates.some((candidate) => candidate.id === parentId) && (
                      <SelectItem value={parentId} disabled>
                        {parentNotice.title}
                      </SelectItem>
                    )}
                  {parentCandidates.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {parentNotice && (
                <div className="mt-1 space-y-1">
                  <p
                    id="epic-parent-notice"
                    className="text-sm"
                    role={parentNotice.pending ? 'status' : 'alert'}
                  >
                    {parentNotice.message}
                  </p>
                  {parentNotice.retry && (
                    <Button type="button" size="sm" variant="outline" onClick={parentNotice.retry}>
                      Retry parent lookup
                    </Button>
                  )}
                </div>
              )}
              {activeParent && (
                <p className="text-xs text-muted-foreground mt-1">
                  Prefilled with{' '}
                  <span className="font-medium text-foreground">{activeParent.title}</span>
                  {' from the current filter.'}
                </p>
              )}
            </div>
          )}

          {destinationNotice && (
            <Alert variant="warn">
              <AlertDescription>{destinationNotice.message}</AlertDescription>
              {destinationNotice.accept && (
                <Button
                  className="mt-2"
                  type="button"
                  variant="outline"
                  disabled={!!verification}
                  onClick={destinationNotice.accept.onClick}
                >
                  {destinationNotice.accept.label}
                </Button>
              )}
            </Alert>
          )}
          {notice && (
            <Alert variant="info">
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter className="items-center">
            {root && (
              <span className="mr-auto flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="sr-only">Destination track</span>
                <span className="truncate">{trackName ?? 'Main'}</span>
              </span>
            )}
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitDisabled}>
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
