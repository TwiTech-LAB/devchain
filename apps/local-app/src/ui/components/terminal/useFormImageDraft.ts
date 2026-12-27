import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import type { Socket } from 'socket.io-client';
import {
  FormSendAckSchema,
  PROMPT_PASTE_RETRY_WINDOW_MS,
  TerminalPromptPasteAckSchema,
  formSendTimeoutMs,
  type FormSendInput,
  type TerminalFormTextInput,
  type TerminalPromptPasteFailureCode,
} from '@/modules/terminal/dtos/ws-envelope.dto';
import type { BackendId, FetchFn } from '@/ui/lib/api-transport';
import { toast } from '@/ui/hooks/use-toast';
import { createPasteRequestId, uploadSessionImage } from './tty-image-paste';
import {
  editFormText,
  emptyFormDraft,
  formSegments,
  imageLabel,
  replaceFormRange,
  type DraftImage,
  type FormDraft,
  type FormEditSelection,
} from './form-image-draft';
import {
  clipboardReadIssues,
  type ClipboardFilePaste,
  type ClipboardImageReadResult,
} from './terminal-clipboard-paste';

interface Attempt {
  input: FormSendInput;
  connection: string | undefined;
  state: 'sending' | 'retryable' | 'inspect';
  confirmed: number;
  acknowledgedImages: number;
}

const PROMPT_OPEN =
  'The agent waits for an answer. Answer it in the terminal, or press Escape to close the prompt. Then send again.';

/** Refusals that prove that this press wrote nothing. Any other failure leaves it unknown. */
const NOT_SENT: Partial<Record<TerminalPromptPasteFailureCode, string>> = {
  NOT_AUTHORITY: 'Another window took control of this terminal.',
  NOT_SUBSCRIBER: 'This page was not connected to the terminal.',
  UNKNOWN_SESSION: 'This terminal session is not running.',
  BUSY: 'The terminal has too many recent requests. Wait a minute.',
  INVALID_REQUEST: 'DevChain did not accept the request.',
  TMUX_UNAVAILABLE: 'DevChain could not reach the terminal session.',
  PROMPT_NOT_CLEAR: PROMPT_OPEN,
};
/** The server refuses these before it looks up the request ID, so they say nothing about it. */
const ID_NOT_CHECKED = new Set<string>([
  'NOT_AUTHORITY',
  'NOT_SUBSCRIBER',
  'UNKNOWN_SESSION',
  'BUSY',
]);

type DraftRef = { current: FormDraft };

// The terminal view can disappear while validation, upload, or an acknowledged
// send is pending. Those operations belong to the draft, never to its next textarea.
function createForm(
  sessionId: string,
  projectId: string | null | undefined,
  socket: Socket,
  fetchFn: FetchFn,
) {
  let attached: RefObject<HTMLTextAreaElement> | null = null;

  const root: DraftRef = { current: emptyFormDraft() };
  let sending: Attempt | null = null;
  let sendingText = false;
  /**
   * A text send without a clear result. While the box is not edited (`revision`), the next press
   * repeats `requestId`; null if the server would only repeat a stored failure. `pressedAt` is the
   * first press with this ID, because a repeated one does not extend the server's memory.
   */
  let unconfirmed: { requestId: string | null; revision: number; pressedAt: number } | null = null;
  let unconfirmedToast: ReturnType<typeof toast> | null = null;
  const takeSnapshot = () => ({
    draft: root.current,
    attempt: sending,
    sendingText,
    unconfirmed: unconfirmed && {
      edited: unconfirmed.revision !== editRevision,
    },
  });
  const listeners = new Set<() => void>();
  const publish = () => {
    snapshot = takeSnapshot();
    for (const listener of listeners) listener();
  };
  const commit = (next: FormDraft, owner: DraftRef = root) => {
    owner.current = next;
    if (owner !== root) return;
    if (!next.text && !next.images.length) unconfirmed = null;
    publish();
  };
  const updateAttempt = (next: Attempt | null) => {
    sending = next;
    publish();
  };
  let counter = 0;
  let editRevision = 0;
  let snapshot = takeSnapshot();
  const scope = new AbortController();
  const lifetime = scope.signal;
  const uploads = new Map<number, AbortController>();
  // Another paste can temporarily cover an image while its validation or upload completes.
  const displacedSelections = new Map<number, DraftRef>();
  let tail = Promise.resolve();

  const replaceSelection = (text: string, images?: DraftImage[]) => {
    const el = attached?.current;
    const previous = root.current;
    const start = el?.selectionStart ?? previous.text.length;
    const replacement = replaceFormRange(previous, start, el?.selectionEnd ?? start, text, images);
    editRevision++;
    flushSync(() => commit(replacement.draft));
    el?.focus();
    el?.setSelectionRange(replacement.caret, replacement.caret);
    return replacement;
  };
  const locateImage = (number: number) => {
    const owners = new Set<DraftRef>([root]);
    for (const owner of owners) {
      for (const image of owner.current.images) {
        if (image.number === number) return { owner, image };
        const displaced = displacedSelections.get(image.number);
        if (displaced) owners.add(displaced);
      }
    }
  };
  const replaceImage = (
    number: number,
    content: FormDraft,
    selection?: {
      start: number;
      end: number;
      direction?: HTMLTextAreaElement['selectionDirection'];
    },
  ) => {
    const location = locateImage(number);
    if (!location) return;
    const { owner, image } = location;
    const end = image.start + imageLabel(number).length;
    const next = replaceFormRange(
      owner.current,
      image.start,
      end,
      content.text,
      content.images,
    ).draft;
    if (owner !== root) {
      owner.current = next;
      return;
    }
    const el = attached?.current;
    const startCaret = el?.selectionStart ?? end;
    const endCaret = el?.selectionEnd ?? end;
    const direction = el?.selectionDirection;
    const adjust = (position: number) => {
      if (position <= image.start) return position;
      if (position < end) return image.start;
      return position - (end - image.start) + content.text.length;
    };
    flushSync(() => commit(next));
    if (selection && startCaret === end && endCaret === end) {
      el?.setSelectionRange(
        image.start + selection.start,
        image.start + selection.end,
        selection.direction,
      );
    } else {
      el?.setSelectionRange(adjust(startCaret), adjust(endCaret), direction);
    }
  };
  const remove = (number: number) => {
    if (sending) return;
    editRevision++;
    uploads.get(number)?.abort();
    replaceImage(number, emptyFormDraft());
  };
  const changeStage = (number: number, stage: DraftImage['stage'], attachmentId?: string) => {
    const location = locateImage(number);
    if (!location) return;
    const { owner, image } = location;
    const next = {
      ...owner.current,
      images: owner.current.images.map((item) =>
        item === image ? { ...item, stage, attachmentId } : item,
      ),
    };
    commit(next, owner);
  };
  const upload = async (number: number) => {
    const item = locateImage(number)?.image;
    if (!item || lifetime.aborted || !projectId || uploads.has(number)) return;
    // Validation can finish after the view left. Only a reattached owner may start another upload.
    if (!attached || !socket.connected) {
      changeStage(number, 'failed');
      return;
    }
    const controller = new AbortController();
    uploads.set(number, controller);
    changeStage(number, 'uploading');
    try {
      const id = await uploadSessionImage(
        fetchFn,
        { projectId, sessionId },
        item.file,
        controller.signal,
      );
      if (!controller.signal.aborted) changeStage(number, 'ready', id);
    } catch (error) {
      if (!controller.signal.aborted) {
        changeStage(number, 'failed');
        toast({
          title: 'Attachment upload failed',
          description: error instanceof Error ? error.message : item.file.name,
          variant: 'destructive',
        });
      }
    } finally {
      uploads.delete(number);
    }
  };
  const paste = (files: ClipboardFilePaste, validation: Promise<ClipboardImageReadResult>) => {
    if (sending || lifetime.aborted) return;
    const before = root.current;
    const selection = [
      attached?.current?.selectionStart ?? before.text.length,
      attached?.current?.selectionEnd ?? before.text.length,
    ] as const;
    const direction = attached?.current?.selectionDirection;
    let labels = '';
    const added = files.files.map((file) => {
      const number = ++counter;
      const image: DraftImage = { number, file, stage: 'checking', start: labels.length };
      labels += imageLabel(number);
      return image;
    });
    const displaced = { current: emptyFormDraft() };
    let originalStart = 0;
    let originalEndMargin = 0;
    if (added.length) {
      const { start, end } = replaceSelection(labels, added);
      displaced.current = {
        text: before.text.slice(start, end),
        images: before.images
          .filter((image) => image.start >= start && image.start < end)
          .map((image) => ({ ...image, start: image.start - start })),
      };
      originalStart = selection[0] - start;
      originalEndMargin = end - selection[1];
      if (displaced.current.images.length) {
        for (const image of added) displacedSelections.set(image.number, displaced);
      }
    }
    const revision = editRevision;
    const stage = async () => {
      const result = await validation;
      if (lifetime.aborted) return;
      const valid = new Set(result.images.map((image) => image.file));
      for (const image of added) displacedSelections.delete(image.number);
      if (!valid.size) {
        const [anchor, ...others] = added.filter((image) => locateImage(image.number));
        for (const image of others.reverse()) replaceImage(image.number, emptyFormDraft());
        if (anchor) {
          const selection =
            editRevision === revision
              ? {
                  start: originalStart,
                  end: displaced.current.text.length - originalEndMargin,
                  direction,
                }
              : undefined;
          replaceImage(anchor.number, displaced.current, selection);
        }
      } else {
        for (const image of added) {
          if (!valid.has(image.file)) replaceImage(image.number, emptyFormDraft());
          else await upload(image.number);
        }
      }
      if (lifetime.aborted) return;
      const ready = root.current.images.filter(
        (image) => added.some((item) => item.number === image.number) && image.stage === 'ready',
      ).length;
      const details = [
        `Browser supplied ${files.browserFileCount}. Added ${ready} to the draft. Terminal acknowledged 0.`,
        ...clipboardReadIssues(result),
      ];
      toast({ title: 'Clipboard images', description: details.join(' ') });
    };
    tail = tail.then(stage, stage);
  };
  const removeSentText = (sent: string) => {
    const draft = root.current;
    if (!draft.text.startsWith(sent) || draft.images.some((image) => image.start < sent.length))
      return;
    const el = attached?.current;
    const [start, end] = [el?.selectionStart ?? 0, el?.selectionEnd ?? 0];
    const direction = el?.selectionDirection;
    flushSync(() => commit(replaceFormRange(draft, 0, sent.length, '').draft));
    el?.setSelectionRange(
      Math.max(0, start - sent.length),
      Math.max(0, end - sent.length),
      direction,
    );
  };
  // The result can arrive after the form is gone: then it only shows a toast.
  const sendText = async (claimFocus: () => void) => {
    const { text } = root.current;
    if (sendingText || lifetime.aborted || !socket.connected || !text.trim()) return;
    const revision = editRevision;
    const previous = unconfirmed?.revision === revision ? unconfirmed : null;
    const repeated = Boolean(previous?.requestId);
    const requestId = previous?.requestId ?? createPasteRequestId();
    const pressedAt = previous?.requestId ? previous.pressedAt : Date.now();
    sendingText = true;
    publish();
    const raw = await new Promise<unknown>((resolve) => {
      claimFocus();
      socket
        .timeout(formSendTimeoutMs(1))
        .emit(
          'terminal:input',
          { kind: 'form-text', sessionId, requestId, data: text } satisfies TerminalFormTextInput,
          (error: Error | null, ack: unknown) => resolve(error ? null : ack),
        );
    }).catch(() => null);
    sendingText = false;
    const parsed = TerminalPromptPasteAckSchema.safeParse(raw);
    const code = parsed.success && parsed.data.requestId === requestId ? parsed.data.code : null;
    if (code === 'OK') {
      if (repeated) unconfirmedToast?.dismiss();
      unconfirmed = null;
      publish();
      if (!lifetime.aborted) removeSentText(text);
      return;
    }
    const stillUnknown = repeated && code !== null && ID_NOT_CHECKED.has(code);
    const reason = code && NOT_SENT[code];
    if (reason && !stillUnknown) {
      if (repeated && unconfirmed) unconfirmed = { ...unconfirmed, requestId: null };
      publish();
      toast({ title: 'Message not sent', description: reason, variant: 'destructive' });
      return;
    }
    if (!lifetime.aborted && root.current.text)
      unconfirmed = {
        requestId: code === null || stillUnknown ? requestId : null,
        revision,
        pressedAt,
      };
    publish();
    unconfirmedToast?.dismiss();
    unconfirmedToast = toast({
      title: 'Could not confirm',
      description: 'Check the terminal before you send again.',
      variant: 'destructive',
    });
  };
  const send = async (subscribed: boolean, writer: boolean) => {
    const source = attached;
    const previous = sending;
    if (
      sendingText ||
      !projectId ||
      lifetime.aborted ||
      !socket.connected ||
      !subscribed ||
      (previous && previous.state !== 'retryable')
    )
      return;
    if (previous && previous.connection !== socket.id) {
      updateAttempt({ ...previous, state: 'inspect' });
      return;
    }
    const batch = root.current;
    if (!batch.images.length || batch.images.some((i) => i.stage !== 'ready')) return;
    const input: FormSendInput = previous
      ? { ...previous.input, resume: true }
      : {
          kind: 'form-send',
          sessionId,
          projectId,
          sendId: createPasteRequestId(),
          resume: false,
          segments: formSegments(batch),
        };
    const active: Attempt = {
      input,
      connection: socket.id,
      state: 'sending',
      confirmed: previous?.confirmed ?? 0,
      acknowledgedImages: previous?.acknowledgedImages ?? 0,
    };
    updateAttempt(active);
    if (!previous && !writer) socket.emit('terminal:focus', { sessionId });
    const raw = await new Promise<unknown>((resolve) => {
      socket
        .timeout(formSendTimeoutMs(input.segments.length))
        .emit('terminal:input', input, (error: Error | null, ack: unknown) =>
          resolve(error ? null : ack),
        );
    }).catch(() => null);
    if (lifetime.aborted || sending !== active) return;
    const parsed = FormSendAckSchema.safeParse(raw);
    const ack = parsed.success && parsed.data.sendId === input.sendId ? parsed.data : null;
    if (
      !ack ||
      ack.confirmedSegments < active.confirmed ||
      ack.confirmedSegments > input.segments.length ||
      ack.acknowledgedImages !==
        input.segments.slice(0, ack.confirmedSegments).filter((s) => s.kind === 'image').length
    ) {
      updateAttempt({ ...active, state: 'inspect' });
      return;
    }
    if (ack.status === 'submitted' && ack.confirmedSegments === input.segments.length) {
      commit(emptyFormDraft());
      updateAttempt(null);
      toast({
        title: 'Draft sent',
        description: `Terminal acknowledged ${ack.acknowledgedImages} ${ack.acknowledgedImages === 1 ? 'image' : 'images'}.`,
      });
      if (source && source === attached && source.current?.form?.contains(document.activeElement))
        source.current.focus();
    } else if (ack.status === 'rejected' && ack.confirmedSegments === 0) {
      updateAttempt(null);
      const isPromptOpen = ack.code === 'PROMPT_NOT_CLEAR';
      toast({
        title: isPromptOpen ? 'Message not sent' : 'Draft retained',
        description: isPromptOpen
          ? PROMPT_OPEN
          : 'The terminal did not accept any segments. Review the draft and send again.',
        variant: 'destructive',
      });
    } else {
      updateAttempt({
        ...active,
        state: ack.status === 'retryable' ? 'retryable' : 'inspect',
        confirmed: ack.confirmedSegments,
        acknowledgedImages: ack.acknowledgedImages,
      });
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach: (next: RefObject<HTMLTextAreaElement> | null) => {
      attached = next;
    },
    dispose: () => {
      attached = null;
      scope.abort();
      for (const upload of uploads.values()) upload.abort();
      uploads.clear();
      displacedSelections.clear();
    },
    paste,
    send,
    sendText,
    /** Whether Enter can send: never when it could deliver an unconfirmed text a second time. */
    enterSends: () => {
      if (unconfirmed?.revision !== editRevision) return true;
      const age = Date.now() - unconfirmed.pressedAt;
      return unconfirmed.requestId !== null && age >= 0 && age < PROMPT_PASTE_RETRY_WINDOW_MS;
    },
    remove,
    edit: () => {
      if (sending?.state === 'retryable' && sending.confirmed === 0) updateAttempt(null);
    },
    retryUpload: (number: number) => {
      if (!lifetime.aborted && !sending) void upload(number);
    },
    clear: () => {
      editRevision++;
      commit(emptyFormDraft());
      updateAttempt(null);
    },
    insertText: (text: string) => {
      if (sending) return false;
      replaceSelection(text);
      return true;
    },
    changeText: (el: HTMLTextAreaElement, selection?: FormEditSelection) => {
      if (sending || (!selection && el.value === root.current.text)) return;
      editRevision++;
      const next = editFormText(root.current, el.value, el.selectionStart, selection);
      for (const image of root.current.images)
        if (!next.draft.images.some((i) => i.number === image.number))
          uploads.get(image.number)?.abort();
      if (el.value !== next.draft.text || el.selectionStart !== next.caret) {
        flushSync(() => commit(next.draft));
        el.setSelectionRange(next.caret, next.caret);
      } else commit(next.draft);
    },
  };
}

type Form = ReturnType<typeof createForm>;
interface SavedForm {
  owner: string;
  lifetimeId: string;
  form: Form;
}

export const TerminalDrafts = createContext<Map<string, SavedForm> | null>(null);

export function useTerminalDraftCache() {
  const [cache] = useState(() => new Map<string, SavedForm>());
  useEffect(
    () => () => {
      for (const entry of cache.values()) entry.form.dispose();
      cache.clear();
    },
    [cache],
  );
  return cache;
}

export function useFormImageDraft(
  textarea: RefObject<HTMLTextAreaElement>,
  sessionId: string,
  projectId: string | null | undefined,
  projectBackend: BackendId,
  socket: Socket,
  fetchFn: FetchFn,
  socketTarget: 'project' | 'home',
  agentId?: string | null,
) {
  // Login terminals share the layout but never participate in project window handoffs.
  const drafts = useContext(TerminalDrafts);
  const cache = socketTarget === 'project' ? drafts : null;
  const owner = JSON.stringify([projectBackend, projectId, agentId]);
  const [form, setForm] = useState(() => createForm(sessionId, projectId, socket, fetchFn));
  const [waiting, setWaiting] = useState(Boolean(cache));
  const lifetime = useRef<string | null>();
  const active = useRef(form);
  const fetchRef = useRef(fetchFn);
  fetchRef.current = fetchFn;

  useLayoutEffect(() => {
    const next = createForm(sessionId, projectId, socket, fetchRef.current);
    next.attach(textarea);
    lifetime.current = undefined;
    active.current = next;
    setForm(next);
    // Even an empty form can be minimized before the first subscription completes.
    setWaiting(Boolean(cache));
    return () => {
      const model = active.current;
      model.attach(null);
      const { draft, attempt } = model.getSnapshot();
      if (cache && lifetime.current && (draft.text || draft.images.length || attempt)) {
        cache.get(sessionId)?.form.dispose();
        cache.set(sessionId, { owner, lifetimeId: lifetime.current, form: model });
      } else model.dispose();
    };
  }, [cache, owner, projectId, sessionId, socket, textarea]);

  const subscribed = (lifetimeId?: string) => {
    const saved = cache?.get(sessionId);
    cache?.delete(sessionId);
    const restore = saved && lifetimeId && saved.lifetimeId === lifetimeId && saved.owner === owner;
    if (saved && !restore) saved.form.dispose();
    const replaced =
      lifetime.current !== undefined && (!lifetimeId || lifetime.current !== lifetimeId);
    if (restore || replaced) {
      active.current.dispose();
      const model = restore ? saved.form : createForm(sessionId, projectId, socket, fetchFn);
      active.current = model;
      model.attach(textarea);
      setForm(model);
    }
    // Legacy acknowledgements allow local input but cannot own a saved draft.
    lifetime.current = lifetimeId ?? null;
    setWaiting(false);
  };
  const snapshot = useSyncExternalStore(form.subscribe, form.getSnapshot);
  return {
    ...form,
    ...snapshot,
    waiting,
    subscribed,
    retire: () => {
      lifetime.current = null;
      active.current.dispose();
      active.current.clear();
      setWaiting(true);
    },
    disconnect: () => {
      if (lifetime.current !== undefined) setWaiting(true);
    },
  };
}
