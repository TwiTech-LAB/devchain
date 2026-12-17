import { useCallback, useRef, useState } from 'react';

const empty = { text: '', notifyAll: false };

// One instance per linked route identity. Each edit creates a new revision,
// including edits that return the text or the checkbox to its previous value.
export function useLinkedTaskComment() {
  const [draft, setDraft] = useState(empty);
  const pending = useRef<symbol | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const clear = useCallback(() => {
    pending.current = null;
    setSending(false);
    setError(null);
    setDraft(empty);
  }, []);

  function begin() {
    // Two submits can arrive before React disables the button.
    if (pending.current) return null;
    const submission = Symbol();
    pending.current = submission;
    setSending(true);
    setError(null);
    return (failure: Error | null) => {
      if (pending.current !== submission) return;
      pending.current = null;
      setSending(false);
      setError(failure);
      if (!failure) setDraft((current) => (current === draft ? empty : current));
    };
  }

  return {
    ...draft,
    sending,
    error,
    setText: (text: string) => setDraft((current) => ({ ...current, text })),
    setNotifyAll: (notifyAll: boolean) => setDraft((current) => ({ ...current, notifyAll })),
    begin,
    clear,
  };
}

export type LinkedTaskComment = ReturnType<typeof useLinkedTaskComment>;
