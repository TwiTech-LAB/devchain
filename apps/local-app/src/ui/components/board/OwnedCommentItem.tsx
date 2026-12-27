import { lazy, Suspense, useState } from 'react';
import { MoreVertical, Pencil, Trash2 } from 'lucide-react';
import type { ExternalTaskComment } from '@/modules/external-integrations/models/external-provider.models';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { ExternalRichDocument } from '@/ui/components/board/rich/ExternalRichDocument';
import { canonicalToTipTapJson, editorPlainText } from '@/ui/lib/rich/tiptap-json';
import type {
  CommentEditStatus,
  useOwnedCommentActions,
} from '@/ui/hooks/board/useOwnedCommentActions';
import { getAgentInitials } from '@/ui/lib/multiavatar';
import { Avatar, AvatarFallback } from '@/ui/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/components/ui/dropdown-menu';

/**
 * The editor chunk is shared with the description editor and only imported
 * after an explicit per-comment Edit.
 */
const ExternalRichEditor = lazy(() =>
  import('@/ui/components/board/rich/ExternalRichEditor').then((module) => ({
    default: module.ExternalRichEditor,
  })),
);

const commentTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const commentTimestampTitleFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'full',
  timeStyle: 'long',
});

type OwnedActions = ReturnType<typeof useOwnedCommentActions>;

export interface OwnedCommentCapabilities {
  /** Server-confirmed RICH_EDIT_GO flag from the rich-description read. */
  richEdit: boolean;
  /** Server-confirmed OWNED_DELETE_GO flag. */
  ownedDelete: boolean;
}

export interface OwnedCommentActionProps {
  comment: ExternalTaskComment;
  actions: OwnedActions;
  capabilities: OwnedCommentCapabilities;
  isOwned: boolean;
}

/**
 * Per-comment owned management: rich render with Edit (RICH_EDIT_GO) and
 * Delete with irreversible confirmation (OWNED_DELETE_GO). Availability is
 * gated independently per capability; comments without server-confirmed
 * ownership render read-only with no actions.
 */
export function OwnedCommentActions({
  comment,
  actions,
  capabilities,
  isOwned,
}: OwnedCommentActionProps) {
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const editingThis = actions.edit.target === comment.remoteId;
  const deletingThis = actions.delete.target === comment.remoteId;

  if (editingThis) {
    return <CommentEditSurface actions={actions} />;
  }

  const canEdit = capabilities.richEdit && isOwned && comment.rich?.supported === true;
  const canDelete = capabilities.ownedDelete && isOwned;

  if (!canEdit && !canDelete) {
    return deletingThis ? <DeleteConfirmation comment={comment} actions={actions} /> : null;
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={`Comment actions for comment by ${comment.author.displayName}`}
          >
            <MoreVertical className="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canEdit ? (
            <DropdownMenuItem
              onSelect={() => {
                // Only one comment is edited at a time: this start drops the other draft.
                if (actions.edit.draft !== null) {
                  setConfirmDiscard(true);
                  return;
                }
                actions.edit.start(comment);
              }}
              disabled={actions.edit.pending}
            >
              <Pencil className="mr-2 h-4 w-4" aria-hidden="true" />
              Edit
            </DropdownMenuItem>
          ) : null}
          {canEdit && canDelete ? <DropdownMenuSeparator /> : null}
          {canDelete ? (
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onSelect={() => actions.delete.request(comment)}
              disabled={actions.delete.pending}
            >
              <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" />
              Delete
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <DiscardDraftDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        onDiscard={() => actions.edit.start(comment)}
      />
      {deletingThis ? <DeleteConfirmation comment={comment} actions={actions} /> : null}
    </>
  );
}

function CommentEditSurface({ actions }: { actions: OwnedActions }) {
  const { state, draft } = actions.edit;
  const [confirmCancel, setConfirmCancel] = useState(false);
  const dirty = draft !== null;
  const seed =
    draft?.content ?? (state.baseline !== null ? canonicalToTipTapJson(state.baseline) : null);

  return (
    <div className="space-y-2 rounded-md border p-3" role="region" aria-label="Edit comment">
      {state.session !== null && seed !== null ? (
        <Suspense fallback={<EditorPlaceholder />}>
          <ExternalRichEditor
            key={state.session.sessionId}
            initialDocument={seed}
            onChange={actions.edit.setDraft}
            ariaLabel="Edit comment"
          />
        </Suspense>
      ) : state.status === 'opening' ? (
        <EditorPlaceholder />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            if (dirty) {
              setConfirmCancel(true);
              return;
            }
            actions.edit.close();
          }}
          disabled={actions.edit.pending}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={actions.edit.submit}
          disabled={actions.edit.pending || !dirty || state.status !== 'editing'}
        >
          {state.status === 'saving' ? 'Saving…' : 'Save'}
        </Button>

        {state.status === 'unknown' || state.status === 'unverified' ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={actions.edit.verify}
            disabled={actions.edit.pending}
          >
            Verify
          </Button>
        ) : null}
        {state.status === 'unknown' ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={actions.edit.retrySamePayload}
            disabled={actions.edit.pending}
          >
            Retry same content
          </Button>
        ) : null}

        <p role="status" className="text-xs text-muted-foreground">
          {state.message ?? editStatusMessage(state.status)}
        </p>
      </div>

      {draft !== null && DRAFT_AT_RISK.has(state.status) ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard
              ?.writeText(editorPlainText(draft.content))
              .catch(() => undefined);
          }}
        >
          Copy my draft
        </Button>
      ) : null}

      <DiscardDraftDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        onDiscard={actions.edit.close}
      />
    </div>
  );
}

function DiscardDraftDialog({
  open,
  onOpenChange,
  onDiscard,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Discard your comment changes?</DialogTitle>
          <DialogDescription>
            The comment has unsaved edits. Nothing is sent to the provider unless you save.
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Keep editing
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => {
              onOpenChange(false);
              onDiscard();
            }}
          >
            Discard changes
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** This session may never save the draft, so the user needs a way to keep it. */
const DRAFT_AT_RISK: ReadonlySet<CommentEditStatus> = new Set([
  'unknown',
  'unverified',
  'diverged',
  'expired',
  'gone',
]);

function EditorPlaceholder() {
  return <div className="min-h-[6rem] animate-pulse rounded-md bg-muted/30" aria-hidden="true" />;
}

function editStatusMessage(status: CommentEditStatus): string {
  switch (status) {
    case 'opening':
      return 'Opening…';
    case 'saving':
      return 'Saving…';
    case 'saved':
      return 'Saved.';
    default:
      return '';
  }
}

function DeleteConfirmation({
  comment,
  actions,
}: {
  comment: ExternalTaskComment;
  actions: OwnedActions;
}) {
  const status = actions.delete.status;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          actions.delete.dismiss();
        }
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Delete this comment?</DialogTitle>
          <DialogDescription>
            {actions.delete.unknown
              ? 'The previous delete could not be confirmed. The comment list will reload from the newest page either way.'
              : 'This permanently removes the comment from the provider. This action cannot be undone.'}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={actions.delete.cancel}
            disabled={actions.delete.pending}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => actions.delete.confirm(comment)}
            disabled={actions.delete.pending}
          >
            {actions.delete.pending ? 'Deleting…' : 'Delete comment'}
          </Button>
        </div>
        {actions.delete.error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {actions.delete.error}
          </p>
        ) : null}
        {status === 'refresh_required' ? (
          <p role="status" className="text-xs text-muted-foreground">
            The comment list changed. Refresh the comments and try again.
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Renders one comment body: the canonical rich document when supported, the
 * bounded plain text otherwise, with the 8,000-character truncation contract
 * untouched (it is enforced server-side and surfaced via bodyTruncated).
 */
export function CommentBody({ comment }: { comment: ExternalTaskComment }) {
  if (comment.rich?.supported) {
    return (
      <div className="min-w-0">
        <ExternalRichDocument document={comment.rich.document} />
        {comment.bodyTruncated ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Comment was shortened. Open the source task to read the rest.
          </p>
        ) : null}
      </div>
    );
  }
  if (comment.body) {
    return (
      <div className="min-w-0">
        <p className="whitespace-pre-wrap break-words text-sm">{comment.body}</p>
        {comment.bodyTruncated ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Comment was shortened. Open the source task to read the rest.
          </p>
        ) : null}
      </div>
    );
  }
  return <p className="select-none text-xs italic text-muted-foreground">No text content</p>;
}

function formatCommentTimestamp(value: string): { label: string; title: string } {
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) {
    return { label: value, title: value };
  }
  return {
    label: commentTimestampFormatter.format(timestamp),
    title: commentTimestampTitleFormatter.format(timestamp),
  };
}

/** Comment row: avatar, author, timestamp, body, and owned actions. */
export function OwnedCommentItem({
  comment,
  actions,
  capabilities,
  isOwned,
}: OwnedCommentActionProps) {
  const editingThis = actions.edit.target === comment.remoteId;
  const timestamp = formatCommentTimestamp(comment.createdAt);

  return (
    <li className="flex gap-3">
      <Avatar className="h-8 w-8 shrink-0" aria-label={comment.author.displayName}>
        <AvatarFallback className="text-xs">
          {getAgentInitials(comment.author.displayName)}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-start justify-between gap-x-2">
          <span className="min-w-0 break-words text-sm font-medium">
            {comment.author.displayName}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <span className="text-right text-xs text-muted-foreground">
              <time dateTime={comment.createdAt} title={timestamp.title}>
                {timestamp.label}
              </time>
              {/* Only a provider-reported edit time renders; providers without
                  one show nothing rather than an invented timestamp. */}
              {comment.updatedAt ? ' (edited)' : ''}
            </span>
            {!editingThis ? (
              <OwnedCommentActions
                comment={comment}
                actions={actions}
                capabilities={capabilities}
                isOwned={isOwned}
              />
            ) : null}
          </div>
        </div>
        <CommentBody comment={comment} />
        {editingThis ? <CommentEditSurface actions={actions} /> : null}
      </div>
    </li>
  );
}
