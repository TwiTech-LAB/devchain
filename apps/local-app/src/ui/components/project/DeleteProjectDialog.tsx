import { useLayoutEffect, useRef } from 'react';
import type { ProjectCheckoutInspection } from '@/modules/worktrees/worktrees.types';
import { ProtectedTrackFiles, trackFilePaths } from '@/ui/components/chat/TrackMergeOutcome';
import { Loader2 } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';

const localWorkLabel = 'Work that only this checkout holds';

interface DeleteProjectDialogProps {
  refusal?: ProjectCheckoutInspection;
  projectName: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  isDeleting: boolean;
}

export function DeleteProjectDialog({
  refusal,
  projectName,
  open,
  onOpenChange,
  onConfirm,
  isDeleting,
}: DeleteProjectDialogProps) {
  const content = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const emptyReport = refusal?.checkouts.length === 0;
  const blocked = refusal?.checkouts.some((checkout) => checkout.state === 'blocked');
  const cancel = () => onOpenChange(false);
  useLayoutEffect(() => {
    if (!open || !refusal) return;
    if (content.current) content.current.scrollTop = 0;
    title.current?.focus({ preventScroll: true });
  }, [open, refusal]);

  let heading = 'Delete Project';
  if (emptyReport) heading = 'Checkout state changed';
  else if (refusal) heading = 'Project checkouts hold work';

  return (
    <Dialog open={open} onOpenChange={isDeleting ? undefined : onOpenChange}>
      <DialogContent ref={content}>
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1}>
            {heading}
          </DialogTitle>
          <DialogDescription>
            {emptyReport &&
              'No checkouts currently need confirmation. Choose Delete to check again and retry. '}
            Are you sure you want to delete <strong>{projectName}</strong>? This action cannot be
            undone and will also delete all associated epics, agents, and records. Deleting the
            project stops its running agents.
          </DialogDescription>
        </DialogHeader>
        {refusal?.checkouts.map((checkout) => (
          <section key={checkout.path} className="space-y-2 text-sm">
            <h3 className="font-semibold break-all">
              {checkout.kind === 'track' ? 'Track' : 'Lane'} {checkout.name}
            </h3>
            {checkout.state === 'detached' ? (
              <p>
                DevChain cannot verify the checkout link and cannot check this folder’s contents.
                Deleting the project deletes the entire folder.
              </p>
            ) : (
              <p>{checkout.reason}</p>
            )}
            {checkout.state === 'blocked' ? (
              <p>Fix this checkout before deleting the project.</p>
            ) : (
              <>
                <ProtectedTrackFiles
                  files={trackFilePaths(checkout.files)}
                  differingEnvFiles={checkout.differingEnvFiles}
                />
                {checkout.localWork?.length > 0 && (
                  <>
                    <h4 className="font-medium">{localWorkLabel}</h4>
                    <ul aria-label={localWorkLabel} className="list-disc space-y-2 pl-5">
                      {checkout.localWork.map(({ path, reason, identity }) => (
                        <li key={`${path}:${identity}`} className="break-words">
                          <code className="break-all">{path}</code>
                          <p>{reason}</p>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            )}
          </section>
        ))}
        <DialogFooter>
          <Button variant="outline" onClick={cancel} disabled={isDeleting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={isDeleting || blocked}>
            {isDeleting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            {refusal && !emptyReport ? 'Delete and discard' : 'Delete'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
