import { useBoardAccess, BoardVerificationNotice } from './BoardVerification';
import { useRef, useState } from 'react';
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
}

export interface EpicFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeProjectName?: string;
  parentId: string;
  onParentChange: (parentId: string) => void;
  parentCandidates: Epic[];
  hasParentFilter: boolean;
  activeParent: Epic | null;
  onSubmit: (data: EpicFormData) => void;
  onCancel: () => void;
  isSubmitting: boolean;
  isTrackLoading?: boolean;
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
}: EpicFormDialogProps) {
  const { verification } = useBoardAccess();
  const submitDisabled =
    isSubmitting || isTrackLoading || Boolean(verification || destinationNotice || parentNotice);
  const opener = useRef<HTMLElement | null>(null);
  const [formData, setFormData] = useState<EpicFormData>({ title: '', description: '', tags: '' });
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
            if (!submitDisabled) onSubmit(formData);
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
              required
              placeholder="Enter epic title"
            />
          </div>

          <div>
            <Label htmlFor="epic-description">Description</Label>
            <Textarea
              id="epic-description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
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
          <DialogFooter>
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
