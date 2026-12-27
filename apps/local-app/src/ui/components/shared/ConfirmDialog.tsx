import { ReactNode } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { Button } from '@/ui/components/ui/button';
import { AlertTriangle } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  onCloseAutoFocus?: (event: Event) => void;
  onConfirm: () => void;
  title: string;
  description: string | ReactNode;
  confirmText?: string;
  wrapText?: boolean;
  cancelText?: string | null;
  closeOnConfirm?: boolean;
  variant?: 'default' | 'destructive';
  loading?: boolean;
  /** Blocks only the confirm action (for example while context loads); Cancel stays available. */
  confirmDisabled?: boolean;
  /** Another way to go on, between Cancel and the confirm button. It does not close the dialog. */
  secondaryAction?: { text: string; onClick: () => void };
  /** Controls between the description and the buttons, such as an option checkbox. */
  children?: ReactNode;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  onKeyDown,
  onCloseAutoFocus,
  onConfirm,
  title,
  description,
  confirmText = 'Confirm',
  wrapText,
  cancelText = 'Cancel',
  closeOnConfirm = true,
  variant = 'default',
  loading = false,
  confirmDisabled = false,
  secondaryAction,
  children,
}: ConfirmDialogProps) {
  const handleConfirm = () => {
    onConfirm();
    if (closeOnConfirm && !loading) {
      onOpenChange(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={onKeyDown}
        onCloseAutoFocus={onCloseAutoFocus}
        className={wrapText ? '[overflow-wrap:anywhere]' : undefined}
      >
        <DialogHeader>
          <div className="flex items-center gap-3">
            {variant === 'destructive' && (
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-destructive/10">
                <AlertTriangle className="h-5 w-5 text-destructive" />
              </div>
            )}
            <DialogTitle>{title}</DialogTitle>
          </div>
          <DialogDescription className="text-left">{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter className={secondaryAction && 'gap-2 sm:flex-wrap sm:space-x-0'}>
          {cancelText !== null && (
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
              {cancelText}
            </Button>
          )}
          {secondaryAction && (
            <Button variant="outline" onClick={secondaryAction.onClick} disabled={loading}>
              {secondaryAction.text}
            </Button>
          )}
          <Button
            variant={variant}
            className={wrapText ? 'h-auto min-h-10 whitespace-normal' : undefined}
            onClick={handleConfirm}
            disabled={loading || confirmDisabled}
          >
            {loading ? 'Processing...' : confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
