import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { ExternalTaskDetail } from '@/modules/external-integrations/models/external-provider.models';
import type { ExternalRichDocumentV1 } from '@/modules/external-integrations/models/external-rich-document';
import type { ExternalEditSessionView } from '@/modules/external-integrations/models/external-edit-session.models';
import { canonicalToTipTapJson, richDraftFromEditor } from '@/ui/lib/rich/tiptap-json';
import { ExternalTaskRichDescription } from './ExternalTaskRichDescription';
import type { useExternalRichDescriptionEdit } from '@/ui/hooks/board/useExternalRichDescriptionEdit';

// Component-level contract: states, affordances, lazy editor import, dirty
// close, fallbacks, and titles-untouched rendering. The editor module is
// mocked so the suite never loads ProseMirror.

const EditorMockImpl = jest.fn(() => (
  <div data-testid="rich-editor-mock" aria-label="Edit task description" role="textbox" />
));

jest.mock('./rich/ExternalRichEditor', () => ({
  // The component consumes this module through a default-import lazy(); the
  // mock mirrors both shapes so the dynamic import resolves synchronously.
  __esModule: true,
  default: EditorMockImpl,
  ExternalRichEditor: EditorMockImpl,
}));

const editorMock = EditorMockImpl;

type Controller = ReturnType<typeof useExternalRichDescriptionEdit>;

const DETAIL = {
  description: 'Plain fallback text',
  descriptionTruncated: false,
} as unknown as ExternalTaskDetail;

const DOCUMENT: ExternalRichDocumentV1 = {
  version: 1,
  blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'rich body', marks: [] }] }],
};

const DRAFT = richDraftFromEditor(canonicalToTipTapJson(DOCUMENT));

function sessionView(overrides: Partial<ExternalEditSessionView> = {}): ExternalEditSessionView {
  return {
    sessionId: 'session-1',
    kind: 'description_edit',
    provider: 'jira',
    remoteTaskId: 'KAN-1',
    remoteCommentId: null,
    state: 'editable',
    revision: 0,
    baselineFingerprint: 'fp',
    createdAt: '',
    lastActivityAt: '',
    idleExpiresAt: '',
    absoluteExpiresAt: '',
    ...overrides,
  };
}

function controllerWith(overrides: Partial<Controller> = {}): Controller {
  return {
    description: {
      document: DOCUMENT,
      fingerprint: 'fp',
      supported: true,
      readOnlyReason: null,
      canEdit: true,
      canDeleteOwnedComments: true,
    },
    descriptionLoading: false,
    descriptionError: null,
    state: {
      phase: 'idle',
      session: null,
      baseline: DOCUMENT,
      submitted: null,
      editorInstance: 1,
      message: null,
    },
    draft: null,
    startEdit: jest.fn(),
    cancelEdit: jest.fn(),
    saveDraft: jest.fn(),
    submitSave: jest.fn(),
    retrySamePayload: jest.fn(),
    refreshSession: jest.fn(),
    verify: { mutate: jest.fn(), isPending: false } as never,
    reload: { mutate: jest.fn(), isPending: false } as never,
    savePending: false,
    verifyPending: false,
    reloadPending: false,
    openPending: false,
    ...overrides,
  } as Controller;
}

function section(controller: Controller): ReactNode {
  return (
    <ExternalTaskRichDescription
      detail={DETAIL}
      controller={controller}
      provider="jira"
      webUrl="https://test.atlassian.net/browse/KAN-1"
    />
  );
}

describe('ExternalTaskRichDescription', () => {
  beforeEach(() => {
    editorMock.mockClear();
  });

  it('renders supported content read-only with an Edit affordance and no editor import', async () => {
    render(section(controllerWith()));
    expect(screen.getByText('rich body')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(editorMock).not.toHaveBeenCalled();

    {
      expect(screen.queryByRole('textbox', { name: /title/i })).toBeNull();
      expect(screen.getByText('rich body').tagName).not.toBe('INPUT');
    }
  });

  it('unsupported content shows the plain fallback, no Edit, and Open in source', () => {
    const controller = controllerWith({
      description: {
        document: null,
        fingerprint: null,
        supported: false,
        readOnlyReason: 'unsupported_content',
        canEdit: false,
        canDeleteOwnedComments: true,
      },
    });
    render(section(controller));
    expect(screen.getByText('Plain fallback text')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    const open = screen.getByRole('link', { name: /open in source/i });
    expect(open).toHaveAttribute('href', 'https://test.atlassian.net/browse/KAN-1');
    expect(screen.getByText(/cannot safely edit/i)).toBeInTheDocument();
  });

  it('canEdit=false (capability NO_GO) hides Edit even for supported content', () => {
    const controller = controllerWith({
      description: {
        document: DOCUMENT,
        fingerprint: 'fp',
        supported: true,
        readOnlyReason: null,
        canEdit: false,
        canDeleteOwnedComments: false,
      },
    });
    render(section(controller));
    expect(screen.getByText('rich body')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('editing renders the lazy editor (loaded only after Edit) with Save and Cancel', async () => {
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'editing',
        session: sessionView(),
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(await screen.findByTestId('rich-editor-mock')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('Save is disabled while pending, clean, or diverged', () => {
    const base = {
      baseline: DOCUMENT,
      submitted: null,
      editorInstance: 1,
      message: null,
    };
    const cases: Array<Partial<Controller>> = [
      {
        savePending: true,
        draft: DRAFT,
        state: { phase: 'saving', session: sessionView(), ...base },
      },
      { draft: null, state: { phase: 'editing', session: sessionView(), ...base } },
      {
        draft: DRAFT,
        state: { phase: 'diverged', session: sessionView({ state: 'diverged' }), ...base },
      },
    ];
    for (const overrides of cases) {
      const { unmount } = render(section(controllerWith(overrides)));
      expect(screen.getByRole('button', { name: /^Save$|^Saving…$/ })).toBeDisabled();
      unmount();
    }
  });

  it('dirty Cancel asks for confirmation; Keep editing returns without discarding', async () => {
    const user = userEvent.setup();
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'editing',
        session: sessionView(),
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/discard your changes/i);

    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(controller.cancelEdit).not.toHaveBeenCalled();
  });

  it('confirmed discard cancels the edit session', async () => {
    const user = userEvent.setup();
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'editing',
        session: sessionView(),
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(controller.cancelEdit).toHaveBeenCalledTimes(1));
  });

  it('divergence keeps Save blocked and offers Copy my draft plus Reload remote', () => {
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'diverged',
        session: sessionView({ state: 'diverged' }),
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Copy my draft' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reload remote/i })).toBeInTheDocument();
    // The server refuses every save of a diverged session.
    expect(screen.queryByRole('button', { name: 'Retry same content' })).toBeNull();
  });

  it.each([
    { name: 'the changed remote content', text: 'changed remotely', shown: true },
    {
      name: 'no remote content while the old content is still loaded',
      text: 'rich body',
      shown: false,
    },
  ])('divergence shows $name', ({ text, shown }) => {
    const base = controllerWith();
    render(
      section(
        controllerWith({
          draft: DRAFT,
          description: {
            ...base.description!,
            document: {
              version: 1,
              blocks: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [] }] }],
            },
          },
          state: { ...base.state, phase: 'diverged', session: sessionView({ state: 'diverged' }) },
        }),
      ),
    );
    expect(screen.queryByText('Current remote description') !== null).toBe(shown);
    expect(screen.queryByText(text) !== null).toBe(shown);
  });

  it('starts the editor from the checked baseline, not from a newer loaded description', async () => {
    const base = controllerWith();
    const baseline: ExternalRichDocumentV1 = {
      version: 1,
      blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'baseline', marks: [] }] }],
    };
    render(
      section(
        controllerWith({
          state: { ...base.state, phase: 'editing', session: sessionView(), baseline },
        }),
      ),
    );
    await screen.findByTestId('rich-editor-mock');
    expect(editorMock).toHaveBeenCalledWith(
      expect.objectContaining({ initialDocument: canonicalToTipTapJson(baseline) }),
      expect.anything(),
    );
  });

  it('shows why an edit did not open', () => {
    const base = controllerWith();
    render(section(controllerWith({ state: { ...base.state, message: 'Try again.' } })));
    expect(screen.getByRole('status')).toHaveTextContent('Try again.');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled();
  });

  it('outcome_unknown offers Verify and Retry same content plus Open in source', () => {
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'unknown',
        session: sessionView({ state: 'outcome_unknown' }),
        baseline: DOCUMENT,
        submitted: DOCUMENT,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(screen.getByRole('button', { name: /verify/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry same content' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open in source/i })).toBeInTheDocument();
  });

  it('saved_unverified offers Verify without a retry button', () => {
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'unverified',
        session: sessionView({ state: 'saved_unverified' }),
        baseline: DOCUMENT,
        submitted: DOCUMENT,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(screen.getByRole('button', { name: /verify/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry same content' })).toBeNull();
  });

  it('session expiry preserves the draft with Copy my draft and Refresh session', () => {
    const controller = controllerWith({
      draft: DRAFT,
      state: {
        phase: 'expired',
        session: null,
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(screen.getByRole('button', { name: /refresh session/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy my draft' })).toBeInTheDocument();
    expect(screen.getByText(/draft is preserved locally/i)).toBeInTheDocument();
  });

  it('saved phase announces success and renders the verified content', () => {
    const controller = controllerWith({
      state: {
        phase: 'saved',
        session: sessionView({ revision: 1 }),
        baseline: DOCUMENT,
        submitted: null,
        editorInstance: 1,
        message: null,
      },
    });
    render(section(controller));
    expect(screen.getByRole('status')).toHaveTextContent(/saved/i);
    expect(screen.getByText('rich body')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('identity rejection suppresses rich rendering, cached content, and Edit', () => {
    const controller = controllerWith();
    render(
      <ExternalTaskRichDescription
        detail={DETAIL}
        controller={controller}
        provider="jira"
        webUrl="https://test.atlassian.net/browse/KAN-1"
        identityAccepted={false}
      />,
    );
    // Cached rich data must not surface; the plain fallback renders instead.
    expect(screen.queryByText('rich body')).toBeNull();
    expect(screen.getByText('Plain fallback text')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(controller.startEdit).not.toHaveBeenCalled();
  });
});
