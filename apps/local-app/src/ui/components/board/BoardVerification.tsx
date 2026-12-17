import type { BoardMembership } from '@/ui/lib/board-membership';
import { createContext, useContext } from 'react';
import { Button } from '@/ui/components/ui/button';

export interface BoardAccess {
  canAct: () => boolean;
  scopeKey?: string;
  membership?: BoardMembership;
  verification?: { kind?: 'project' | 'epics'; retry?: () => void };
}

// The dialogs and popovers render outside the Board DOM via Radix portals.
export const BoardAccessContext = createContext<BoardAccess>({ canAct: () => true });
export function useBoardAccess() {
  return useContext(BoardAccessContext);
}

export function BoardVerificationNotice() {
  const { verification } = useBoardAccess();
  if (!verification) return null;
  const epics = verification.kind === 'epics';
  const failure = epics ? 'Could not refresh Board epics.' : 'Could not verify this project.';
  const checking = epics ? 'Refreshing Board epics…' : 'Checking project…';
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 text-sm">
      {verification.retry ? failure : checking}
      {verification.retry && (
        <Button type="button" size="sm" variant="outline" onClick={verification.retry}>
          Retry
        </Button>
      )}
    </div>
  );
}
