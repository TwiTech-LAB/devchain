import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import {
  BoardAccessContext,
  BoardVerificationNotice,
  type BoardAccess,
} from '@/ui/components/board/BoardVerification';
import { Button } from '@/ui/components/ui/button';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '@/ui/components/ui/drawer';
import type { ProjectCheck } from '@/ui/hooks/useAnalyticsScope';
import { useLowerTerminalWindows } from '@/ui/terminal-windows';

/** Actions wait while the selected project is checked again. */
export function projectCheckAccess(projectCheck: ProjectCheck | undefined): BoardAccess {
  return projectCheck
    ? { canAct: () => false, verification: { kind: 'project', retry: projectCheck.retry } }
    : { canAct: () => true };
}

/** The right-side panel of the Analytics page. Radix traps focus and closes on Escape. */
export function AnalyticsDrawer({
  open,
  title,
  description,
  onClose,
  onCloseAutoFocus,
  projectCheck,
  children,
}: {
  open: boolean;
  title: string;
  description: string;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  projectCheck?: ProjectCheck;
  children: ReactNode;
}) {
  useLowerTerminalWindows(open);
  return (
    <Drawer open={open} onOpenChange={(next) => !next && onClose()}>
      <DrawerContent
        side="right"
        className="gap-0 p-0 sm:max-w-2xl"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <div className="flex items-center justify-between border-b px-6 py-4">
          <DrawerTitle className="text-base">{title}</DrawerTitle>
          <DrawerClose asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label={`Close ${title.toLowerCase()}`}
            >
              <X aria-hidden className="h-4 w-4" />
            </Button>
          </DrawerClose>
        </div>
        <DrawerDescription className="sr-only">{description}</DrawerDescription>
        {projectCheck && (
          <BoardAccessContext.Provider value={projectCheckAccess(projectCheck)}>
            <div className="border-b px-6 py-3">
              <BoardVerificationNotice />
            </div>
          </BoardAccessContext.Provider>
        )}
        {children}
      </DrawerContent>
    </Drawer>
  );
}
