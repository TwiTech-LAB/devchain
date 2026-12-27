import { lazy, Suspense, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import type { ExternalTaskDetail } from '@/modules/external-integrations/models/external-provider.models';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { ExternalRichDocument } from '@/ui/components/board/rich/ExternalRichDocument';
import { sameContent } from '@/ui/lib/rich/rich-edit-baseline';
import { canonicalToTipTapJson, editorPlainText } from '@/ui/lib/rich/tiptap-json';
import type { useExternalRichDescriptionEdit } from '@/ui/hooks/board/useExternalRichDescriptionEdit';
import type { ExternalRichDescriptionRead } from '@/ui/lib/external-rich-edit';
import { safeExternalTaskUrl, type ExternalBoardProvider } from '@/ui/lib/external-board';

/**
 * The editor chunk is imported only here, and this component is only
 * rendered after an explicit Edit — ProseMirror never loads for read-only
 * task views.
 */
const ExternalRichEditor = lazy(() =>
  import('@/ui/components/board/rich/ExternalRichEditor').then((module) => ({
    default: module.ExternalRichEditor,
  })),
);

type RichEditController = ReturnType<typeof useExternalRichDescriptionEdit>;

const descriptionSectionClassName = 'space-y-3 rounded-lg border bg-card p-4 sm:p-5';

function statusMessage({ phase, message }: RichEditController['state']): string | null {
  return message ?? (phase === 'saving' ? 'Saving…' : null);
}

/**
 * Rich description section: read-only canonical renderer by default, lazy
 * editor after explicit Edit, with explicit Save/Cancel, dirty-close
 * confirmation, divergence Copy-my-draft + Reload-remote, verify/retry for
 * unknown outcomes, and session-refresh draft preservation. Unsupported or
 * oversized descriptions keep the bounded plain fallback plus Open in
 * source; titles are rendered by the parent and stay read-only everywhere.
 */
export function ExternalTaskRichDescription({
  detail,
  controller,
  provider,
  webUrl,
  identityAccepted = true,
}: {
  detail: ExternalTaskDetail;
  controller: RichEditController;
  provider: ExternalBoardProvider;
  webUrl: string;
  identityAccepted?: boolean;
}) {
  const { state, draft } = controller;
  const [confirmClose, setConfirmClose] = useState(false);
  const [copied, setCopied] = useState(false);

  const editing = state.phase !== 'idle' && state.phase !== 'saved';
  const dirty = draft !== null;
  // Identity rejection suppresses rich rendering, cached rich data, and
  // session creation alike; the plain projection stays the only view.
  const readOnlyContent = identityAccepted ? controller.description : undefined;
  const openInSource = (
    <a
      href={safeExternalTaskUrl(provider, webUrl) ?? '#'}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs underline"
    >
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
      Open in source
    </a>
  );

  const copyDraftButton =
    draft !== null ? (
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(editorPlainText(draft.content))
            .then(() => setCopied(true))
            .catch(() => setCopied(false));
        }}
      >
        {copied ? 'Draft copied' : 'Copy my draft'}
      </Button>
    ) : null;

  const requestClose = () => {
    if (dirty) {
      setConfirmClose(true);
      return;
    }
    controller.cancelEdit();
  };

  const message = statusMessage(state);

  if (editing) {
    // The editor seeds from the draft when one exists (session refresh) and
    // otherwise from the checked baseline of the session.
    const initial =
      draft?.content ?? (state.baseline !== null ? canonicalToTipTapJson(state.baseline) : null);
    // Until the refetch lands, the query can still hold the content that the edit started from.
    const loaded = readOnlyContent?.document ?? null;
    const remoteChange =
      state.phase === 'diverged' && !sameContent(loaded, state.baseline) ? loaded : null;
    return (
      <section
        className={descriptionSectionClassName}
        aria-labelledby="external-task-description-heading"
      >
        <div className="flex items-center justify-between">
          <h3 id="external-task-description-heading" className="font-semibold">
            Description
          </h3>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={requestClose}
              disabled={
                controller.savePending || controller.verifyPending || controller.reloadPending
              }
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={controller.submitSave}
              disabled={controller.savePending || !dirty || state.phase !== 'editing'}
            >
              {controller.savePending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>

        {state.phase === 'opening' || initial === null ? (
          <div
            className="min-h-[8rem] animate-pulse rounded-md border bg-muted/30"
            aria-hidden="true"
          />
        ) : (
          <Suspense
            fallback={
              <div
                className="min-h-[8rem] animate-pulse rounded-md border bg-muted/30"
                aria-hidden="true"
              />
            }
          >
            <ExternalRichEditor
              key={state.editorInstance}
              initialDocument={initial}
              onChange={controller.saveDraft}
              ariaLabel="Edit task description"
            />
          </Suspense>
        )}

        {message !== null ? (
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
        ) : null}

        {state.phase === 'diverged' ? (
          <div
            className="space-y-2 rounded-md border p-3 text-xs"
            role="region"
            aria-label="Diverged remote content"
          >
            {remoteChange !== null ? (
              <div className="space-y-1">
                <p className="font-medium">Current remote description</p>
                <div className="max-h-60 overflow-y-auto rounded-md bg-muted/30 p-2">
                  <ExternalRichDocument document={remoteChange} />
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {copyDraftButton}
              <Button
                size="sm"
                variant="secondary"
                onClick={() => controller.reload.mutate()}
                disabled={controller.reloadPending}
              >
                {controller.reloadPending ? 'Reloading…' : 'Reload remote'}
              </Button>
              {openInSource}
            </div>
            <p className="text-muted-foreground">
              Reload replaces the editor with the remote content. Copy my draft keeps your text.
            </p>
          </div>
        ) : null}

        {state.phase === 'unknown' || state.phase === 'unverified' ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-xs"
            role="region"
            aria-label="Unconfirmed save"
          >
            <Button
              variant="outline"
              size="sm"
              onClick={() => controller.verify.mutate()}
              disabled={controller.verifyPending}
            >
              {controller.verifyPending ? 'Verifying…' : 'Verify'}
            </Button>
            {state.phase === 'unknown' ? (
              <Button
                variant="outline"
                size="sm"
                onClick={controller.retrySamePayload}
                disabled={controller.savePending || controller.verifyPending}
              >
                Retry same content
              </Button>
            ) : null}
            {copyDraftButton}
            {openInSource}
          </div>
        ) : null}

        {state.phase === 'expired' ? (
          <div
            className="space-y-2 rounded-md border p-3 text-xs"
            role="region"
            aria-label="Session expired"
          >
            <p>Your draft is preserved locally.</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={controller.refreshSession}
                disabled={controller.openPending}
              >
                {controller.openPending ? 'Refreshing…' : 'Refresh session'}
              </Button>
              {copyDraftButton}
              {openInSource}
            </div>
          </div>
        ) : null}

        {state.phase === 'gone' ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {copyDraftButton}
            {openInSource}
          </div>
        ) : null}

        <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Discard your changes?</DialogTitle>
              <DialogDescription>
                The description has unsaved edits. Cancel keeps them in this editor only — nothing
                is sent to the provider.
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmClose(false)}>
                Keep editing
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  setConfirmClose(false);
                  controller.cancelEdit();
                }}
              >
                Discard changes
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </section>
    );
  }

  if (state.phase === 'saved') {
    return (
      <section
        className={descriptionSectionClassName}
        aria-labelledby="external-task-description-heading"
      >
        <h3 id="external-task-description-heading" className="font-semibold">
          Description
        </h3>
        <p role="status" className="text-xs text-muted-foreground">
          Saved. The verified description follows.
        </p>
        <ReadOnlyDescription
          read={readOnlyContent}
          loading={controller.descriptionLoading}
          fallback={detail}
        />
        <Button variant="outline" size="sm" onClick={controller.cancelEdit}>
          Done
        </Button>
      </section>
    );
  }

  return (
    <section
      className={descriptionSectionClassName}
      aria-labelledby="external-task-description-heading"
    >
      <div className="flex items-center justify-between">
        <h3 id="external-task-description-heading" className="font-semibold">
          Description
        </h3>
        {readOnlyContent?.supported && readOnlyContent.canEdit ? (
          <Button
            size="sm"
            variant="outline"
            onClick={controller.startEdit}
            disabled={controller.openPending}
          >
            {controller.openPending ? 'Opening…' : 'Edit'}
          </Button>
        ) : null}
      </div>
      {message !== null ? (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      ) : null}
      <ReadOnlyDescription
        read={readOnlyContent}
        loading={controller.descriptionLoading}
        fallback={detail}
      />
      {readOnlyContent && !readOnlyContent.supported ? (
        <p className="text-xs text-muted-foreground">
          This description contains content DevChain cannot safely edit. {openInSource}
        </p>
      ) : null}
      {detail.descriptionTruncated ? (
        <p className="text-xs text-muted-foreground">
          Description was shortened. Open the source task to read the rest.
        </p>
      ) : null}
    </section>
  );
}

function ReadOnlyDescription({
  read,
  loading,
  fallback,
}: {
  read: ExternalRichDescriptionRead | undefined;
  loading: boolean;
  fallback: ExternalTaskDetail;
}): ReactNode {
  if (loading) {
    return <div className="min-h-[4rem] animate-pulse rounded-md bg-muted/30" aria-hidden="true" />;
  }
  // A missing read (query disabled or loading) falls back to the plain text;
  // the rich render is additive on top of the always-available projection.
  if (read?.supported && read.document) {
    return <ExternalRichDocument document={read.document} />;
  }
  // Unsupported, oversized, or absent: the bounded plain fallback is truth.
  return (
    <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
      {fallback.description ?? 'No description'}
    </p>
  );
}
