import { createContext, useContext, type KeyboardEvent } from 'react';

// Verification gates actions, but local draft fields must stay editable and focused.
export const ReviewHold = createContext<{ retry?: () => void } | null>(null);

export function useReviewHold() {
  return useContext(ReviewHold);
}

// React bubbles portal events to the same editor. Leave Escape to the menu, dialog or diff.
export function keepDraftKeysLocal(event: KeyboardEvent) {
  if (
    event.target instanceof HTMLTextAreaElement &&
    (event.key.length === 1 || event.key === 'Enter')
  ) {
    event.stopPropagation();
  }
}
