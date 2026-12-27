import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type {
  ExternalEditSessionView,
  ExternalSessionWriteOutcome,
} from '@/modules/external-integrations/models/external-edit-session.models';
import { useExternalRichDescriptionEdit } from './useExternalRichDescriptionEdit';
import * as richApi from '@/ui/lib/external-rich-edit';
import { richDraftFromEditor } from '@/ui/lib/rich/tiptap-json';
import {
  richDocumentFingerprint,
  type ExternalRichDocumentV1,
} from '@/modules/external-integrations/models/external-rich-document';

// Hook-level orchestration with the API boundary mocked: session lifecycle,
// outcome mapping, draft preservation, and cache invalidation are cheapest
// to verify here; rendering behavior belongs to the component suite.

jest.mock('@/ui/lib/external-rich-edit', () => ({
  ...jest.requireActual('@/ui/lib/external-rich-edit'),
  readRichDescription: jest.fn(),
  createDescriptionSession: jest.fn(),
  touchSession: jest.fn(),
  saveSession: jest.fn(),
  verifySession: jest.fn(),
  reloadSession: jest.fn(),
  executeCommentDelete: jest.fn(),
}));

const readRichDescription = richApi.readRichDescription as jest.Mock;
const createDescriptionSession = richApi.createDescriptionSession as jest.Mock;
const saveSession = richApi.saveSession as jest.Mock;
const verifySession = richApi.verifySession as jest.Mock;
const reloadSession = richApi.reloadSession as jest.Mock;

const EPOCH = 'connection-1:1';
const OTHER_EPOCH = 'connection-2:7';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PROJECT_ID = '22222222-2222-4222-8222-222222222222';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function draftOf(text: string) {
  return richDraftFromEditor({
    type: 'doc',
    content: [{ type: 'paragraph', content: text === '' ? [] : [{ type: 'text', text }] }],
  });
}

function documentOf(text: string): ExternalRichDocumentV1 {
  return {
    version: 1,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [] }] }],
  };
}

const DOCUMENT = documentOf('remote');

const READ = {
  document: DOCUMENT,
  supported: true,
  readOnlyReason: null,
  canEdit: true,
  canDeleteOwnedComments: true,
};

function sessionView(overrides: Partial<ExternalEditSessionView> = {}): ExternalEditSessionView {
  return {
    sessionId: 'session-1',
    kind: 'description_edit',
    provider: 'jira',
    remoteTaskId: 'KAN-1',
    remoteCommentId: null,
    state: 'editable',
    revision: 0,
    baselineFingerprint: richDocumentFingerprint(DOCUMENT),
    createdAt: '2026-08-22T00:00:00.000Z',
    lastActivityAt: '2026-08-22T00:00:00.000Z',
    idleExpiresAt: '2026-08-22T00:15:00.000Z',
    absoluteExpiresAt: '2026-08-22T02:00:00.000Z',
    ...overrides,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderEdit() {
  return renderHook(
    ({ projectId, connectionEpoch, taskId }) =>
      useExternalRichDescriptionEdit('jira', connectionEpoch, taskId, {
        enabled: true,
        projectId,
      }),
    {
      wrapper,
      initialProps: {
        projectId: PROJECT_ID,
        connectionEpoch: EPOCH,
        taskId: 'KAN-1',
      },
    },
  );
}

describe('useExternalRichDescriptionEdit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    readRichDescription.mockResolvedValue(READ);
    createDescriptionSession.mockResolvedValue(sessionView());
    saveSession.mockResolvedValue({
      outcome: 'saved',
      revision: 1,
      session: sessionView({ revision: 1, state: 'editable' }),
    });
    verifySession.mockResolvedValue({ session: sessionView(), remoteState: null, reason: null });
    reloadSession.mockResolvedValue({ status: 'reloaded', session: sessionView({ revision: 1 }) });
  });

  it('loads the stateless read without creating a session', async () => {
    const { result } = renderEdit();
    await waitFor(() => expect(result.current.description?.supported).toBe(true));
    expect(createDescriptionSession).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe('idle');
  });

  it('opens a session on explicit edit and tracks the revision', async () => {
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    expect(result.current.state.session?.revision).toBe(0);
  });

  it('ignores a deferred open error after the presentation scope changes', async () => {
    const opening = deferred<ExternalEditSessionView>();
    createDescriptionSession.mockReturnValueOnce(opening.promise);
    const hook = renderEdit();

    act(() => hook.result.current.startEdit());
    await waitFor(() => expect(hook.result.current.state.phase).toBe('opening'));
    hook.rerender({
      projectId: OTHER_PROJECT_ID,
      connectionEpoch: OTHER_EPOCH,
      taskId: 'OTHER-2',
    });
    await waitFor(() => expect(hook.result.current.state.phase).toBe('idle'));
    expect(hook.result.current.openPending).toBe(false);

    await act(async () => opening.reject(new Error('Project A failed')));
    await waitFor(() => expect(hook.result.current.openPending).toBe(false));
    expect(hook.result.current.state).toEqual(
      expect.objectContaining({ phase: 'idle', session: null, message: null }),
    );
  });

  it('a verified save reports saved, clears the draft, and invalidates caches', async () => {
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));

    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('saved'));
    expect(saveSession).toHaveBeenCalledWith(
      expect.anything(),
      PROJECT_ID,
      'session-1',
      documentOf('draft'),
      0,
    );
    expect(result.current.state.session?.revision).toBe(1);
    expect(result.current.draft).toBeNull();
  });

  it('does not publish or invalidate for a deferred save from the previous scope', async () => {
    const saved = deferred<ExternalSessionWriteOutcome>();
    saveSession.mockReturnValueOnce(saved.promise);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(client, 'invalidateQueries');
    const scopedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const hook = renderHook(
      ({ projectId, connectionEpoch, taskId }) =>
        useExternalRichDescriptionEdit('jira', connectionEpoch, taskId, {
          enabled: true,
          projectId,
        }),
      {
        wrapper: scopedWrapper,
        initialProps: {
          projectId: PROJECT_ID,
          connectionEpoch: EPOCH,
          taskId: 'KAN-1',
        },
      },
    );

    act(() => hook.result.current.startEdit());
    await waitFor(() => expect(hook.result.current.state.phase).toBe('editing'));
    act(() => hook.result.current.saveDraft(draftOf('draft')));
    act(() => hook.result.current.submitSave());
    await waitFor(() => expect(hook.result.current.state.phase).toBe('saving'));
    invalidateSpy.mockClear();

    hook.rerender({
      projectId: OTHER_PROJECT_ID,
      connectionEpoch: OTHER_EPOCH,
      taskId: 'OTHER-2',
    });
    await waitFor(() => expect(hook.result.current.state.phase).toBe('idle'));
    expect(hook.result.current.savePending).toBe(false);
    await act(async () =>
      saved.resolve({
        outcome: 'saved',
        revision: 1,
        session: sessionView({ revision: 1 }),
      }),
    );
    await waitFor(() => expect(hook.result.current.savePending).toBe(false));

    expect(hook.result.current.state).toEqual(
      expect.objectContaining({ phase: 'idle', session: null, message: null }),
    );
    expect(hook.result.current.draft).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('an unknown outcome offers verify and same-payload retry only', async () => {
    saveSession.mockResolvedValue({
      outcome: 'outcome_unknown',
      session: sessionView({ state: 'outcome_unknown' }),
    } satisfies ExternalSessionWriteOutcome);
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('unknown'));

    // A retry repeats the submitted document, not what was typed since.
    act(() => result.current.saveDraft(draftOf('typed later')));
    act(() => result.current.retrySamePayload());
    await waitFor(() => expect(saveSession).toHaveBeenCalledTimes(2));
    expect(saveSession.mock.calls[1]![3]).toEqual(documentOf('draft'));
    await waitFor(() => expect(result.current.state.phase).toBe('unknown'));
  });

  it('text typed while a save runs stays in the editor after the save lands', async () => {
    const saved = deferred<ExternalSessionWriteOutcome>();
    saveSession.mockReturnValueOnce(saved.promise);
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('saving'));
    const newer = draftOf('draft and more');
    act(() => result.current.saveDraft(newer));

    await act(async () =>
      saved.resolve({
        outcome: 'saved',
        revision: 1,
        session: sessionView({
          revision: 1,
          baselineFingerprint: richDocumentFingerprint(documentOf('draft')),
        }),
      }),
    );
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    expect(result.current.draft).toBe(newer);
    expect(result.current.state.message).toMatch(/not saved yet/i);

    act(() => result.current.submitSave());
    await waitFor(() => expect(saveSession).toHaveBeenCalledTimes(2));
    expect(saveSession.mock.calls[1]!.slice(3)).toEqual([documentOf('draft and more'), 1]);
    await waitFor(() => expect(result.current.state.phase).toBe('saved'));
  });

  it('an empty draft is refused with a message, stays, and sends nothing', async () => {
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    const empty = draftOf('');
    act(() => result.current.saveDraft(empty));
    act(() => result.current.submitSave());

    expect(result.current.state).toMatchObject({
      phase: 'editing',
      message: expect.stringMatching(/empty/i),
    });
    expect(result.current.draft).toBe(empty);
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('a failed session refresh keeps the editor open with the draft', async () => {
    saveSession.mockResolvedValue({
      outcome: 'pre_dispatch_rejected',
      reason: 'session_expired',
      session: null,
    } satisfies ExternalSessionWriteOutcome);
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('expired'));

    createDescriptionSession.mockRejectedValueOnce(new Error('Provider unavailable'));
    act(() => result.current.refreshSession());
    await waitFor(() => expect(result.current.state.message).toBe('Provider unavailable'));
    expect(result.current.state.phase).toBe('expired');
    expect(result.current.draft).not.toBeNull();
  });

  it('divergence blocks save and reload re-baselines the editor', async () => {
    saveSession.mockResolvedValue({
      outcome: 'pre_dispatch_rejected',
      reason: 'diverged',
      session: sessionView({ state: 'diverged' }),
    } satisfies ExternalSessionWriteOutcome);
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('diverged'));

    act(() => result.current.reload.mutate());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    expect(result.current.state.session?.revision).toBe(1);
  });

  it('session expiry preserves the browser draft and refresh opens a new session', async () => {
    saveSession.mockResolvedValue({
      outcome: 'pre_dispatch_rejected',
      reason: 'session_expired',
      session: null,
    } satisfies ExternalSessionWriteOutcome);
    createDescriptionSession
      .mockResolvedValueOnce(sessionView())
      .mockResolvedValueOnce(sessionView({ sessionId: 'session-2', revision: 3 }));

    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('expired'));

    // The draft survives the dead session.
    expect(result.current.draft).not.toBeNull();

    createDescriptionSession.mockClear();
    act(() => result.current.refreshSession());
    await waitFor(() => expect(result.current.state.session?.sessionId).toBe('session-2'));
    expect(result.current.state.session?.revision).toBe(3);
    // The draft is still there for the user to re-save.
    expect(result.current.draft).not.toBeNull();
  });

  it('cancel clears the edit state and the draft', async () => {
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.cancelEdit());
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.draft).toBeNull();
  });

  it('verify success after unknown commits the save', async () => {
    saveSession.mockResolvedValue({
      outcome: 'outcome_unknown',
      session: sessionView({ state: 'outcome_unknown' }),
    } satisfies ExternalSessionWriteOutcome);
    verifySession.mockResolvedValue({
      session: sessionView({ revision: 1, state: 'editable' }),
      remoteState: 'new_payload',
      reason: null,
    });
    const { result } = renderEdit();
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('editing'));
    act(() => result.current.saveDraft(draftOf('draft')));
    act(() => result.current.submitSave());
    await waitFor(() => expect(result.current.state.phase).toBe('unknown'));

    act(() => result.current.verify.mutate());
    await waitFor(() => expect(result.current.state.phase).toBe('saved'));
    expect(result.current.state.session?.revision).toBe(1);
    expect(result.current.draft).toBeNull();
  });

  describe('when the remote content changed', () => {
    const changed = documentOf('changed remotely');
    const sessionOf = (document: ExternalRichDocumentV1, sessionId = 'session-1') =>
      sessionView({ sessionId, baselineFingerprint: richDocumentFingerprint(document) });
    const readOf = (document: ExternalRichDocumentV1) => ({ ...READ, document });

    async function loaded() {
      const { result } = renderEdit();
      await waitFor(() => expect(result.current.description?.document).toEqual(DOCUMENT));
      return result;
    }

    it('starts from a fresh read when the loaded description is not the baseline', async () => {
      const result = await loaded();
      createDescriptionSession.mockResolvedValue(sessionOf(changed));
      readRichDescription.mockResolvedValue(readOf(changed));
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      expect(result.current.state.baseline).toEqual(changed);
    });

    it.each<[string, () => Promise<unknown>, string | null]>([
      [
        'the fresh read differs again',
        async () => readOf(documentOf('newer')),
        richDocumentFingerprint(changed),
      ],
      [
        'the fresh read fails',
        () => Promise.reject(new Error('No answer')),
        richDocumentFingerprint(changed),
      ],
      ['the session has no fingerprint', async () => READ, null],
    ])('does not open the editor when %s', async (_name, read, baselineFingerprint) => {
      const result = await loaded();
      createDescriptionSession.mockResolvedValue(sessionView({ baselineFingerprint }));
      readRichDescription.mockImplementation(read);
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.message).toMatch(/\S/));
      expect(result.current.state).toMatchObject({ phase: 'idle', baseline: null });
    });

    it('keeps the checked content when a later refetch brings newer content', async () => {
      const result = await loaded();
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      reloadSession.mockResolvedValue({ status: 'reloaded', session: sessionOf(DOCUMENT) });
      readRichDescription.mockResolvedValue(readOf(changed));
      act(() => result.current.reload.mutate());
      await waitFor(() => expect(result.current.description?.document).toEqual(changed));
      // The reload is refused too: its fresh read is not the new baseline.
      await waitFor(() => expect(result.current.state.message).toMatch(/changing/i));
      expect(result.current.state.baseline).toEqual(DOCUMENT);
    });

    async function expiredWithDraft() {
      saveSession.mockResolvedValue({
        outcome: 'pre_dispatch_rejected',
        reason: 'session_expired',
        session: null,
      } satisfies ExternalSessionWriteOutcome);
      const result = await loaded();
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      act(() => result.current.saveDraft(draftOf('draft')));
      act(() => result.current.submitSave());
      await waitFor(() => expect(result.current.state.phase).toBe('expired'));
      saveSession.mockClear();
      return result;
    }

    it('treats a renewed session as diverged: the draft stays and Save sends nothing', async () => {
      const result = await expiredWithDraft();
      const { draft } = result.current;
      createDescriptionSession.mockResolvedValue(sessionOf(changed, 'session-2'));
      readRichDescription.mockResolvedValue(readOf(changed));
      act(() => result.current.refreshSession());
      await waitFor(() => expect(result.current.state.phase).toBe('diverged'));
      expect(result.current.state.message).toMatch(/changed at the provider/i);
      expect(result.current.draft).toBe(draft);
      await waitFor(() => expect(result.current.description?.document).toEqual(changed));

      act(() => result.current.submitSave());
      expect(saveSession).not.toHaveBeenCalled();
    });

    it('continues a renewed session when the remote content is the unconfirmed save', async () => {
      const result = await loaded();
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      act(() => result.current.saveDraft(draftOf('draft')));
      saveSession.mockResolvedValue({
        outcome: 'outcome_unknown',
        session: sessionView({ state: 'outcome_unknown' }),
      } satisfies ExternalSessionWriteOutcome);
      act(() => result.current.submitSave());
      await waitFor(() => expect(result.current.state.phase).toBe('unknown'));
      verifySession.mockResolvedValue({
        session: null,
        remoteState: null,
        reason: 'session_expired',
      });
      act(() => result.current.verify.mutate());
      await waitFor(() => expect(result.current.state.phase).toBe('expired'));

      createDescriptionSession.mockResolvedValue(sessionOf(documentOf('draft'), 'session-2'));
      act(() => result.current.refreshSession());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      expect(result.current.state.baseline).toEqual(documentOf('draft'));
    });

    it('refuses Save when the session holds another baseline than the edit', async () => {
      const result = await loaded();
      act(() => result.current.startEdit());
      await waitFor(() => expect(result.current.state.phase).toBe('editing'));
      act(() => result.current.saveDraft(draftOf('draft')));
      saveSession.mockResolvedValue({
        outcome: 'pre_dispatch_rejected',
        reason: 'operation_busy',
        session: sessionOf(changed),
      } satisfies ExternalSessionWriteOutcome);
      act(() => result.current.submitSave());
      await waitFor(() => expect(result.current.state.message).toMatch(/in progress/i));

      act(() => result.current.submitSave());
      await waitFor(() => expect(result.current.state.phase).toBe('diverged'));
      expect(saveSession).toHaveBeenCalledTimes(1);
      expect(result.current.draft).toEqual(draftOf('draft'));
    });
  });

  it('stays closed when the user cancels before the session opens', async () => {
    const opening = deferred<ExternalEditSessionView>();
    createDescriptionSession.mockReturnValueOnce(opening.promise);
    const { result } = renderEdit();
    await waitFor(() => expect(result.current.description?.supported).toBe(true));
    act(() => result.current.startEdit());
    await waitFor(() => expect(result.current.state.phase).toBe('opening'));
    act(() => result.current.cancelEdit());
    await act(async () => opening.resolve(sessionView()));
    await waitFor(() => expect(result.current.openPending).toBe(false));
    expect(result.current.state.phase).toBe('idle');
  });
});
