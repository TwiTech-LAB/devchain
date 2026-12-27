import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { apiFetch } from '@/ui/lib/api-transport';
import type { RemoteOperationDto } from './lib/remote-vm-contracts';
import {
  OperationDetail,
  OperationStateChip,
  type ActivityActions,
  type ActivityNames,
} from './OperationDetail';

jest.mock('@/ui/lib/api-transport', () => ({
  HOME_BACKEND: 'home',
  apiFetch: jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
}));

type Step = RemoteOperationDto['steps'][number];

const NAMES: ActivityNames = {
  remotes: new Map([['r1', 'lab-vm']]),
  projects: new Map([['p1', 'Project One']]),
};

import { VM_SIGN_INS_LOST_TEXT } from '@/modules/remotes/dtos/shared-vm.dto';
function step(
  id: string,
  state: Step['state'],
  label = `Label ${id}`,
  error?: Step['error'],
): Step {
  return { id, label, state, error: error ?? null };
}

function operation(overrides: Partial<RemoteOperationDto> = {}): RemoteOperationDto {
  return {
    id: 'op1',
    kind: 'attach',
    remoteId: 'r1',
    projectId: 'p1',
    state: 'running',
    steps: [step('a', 'done'), step('b', 'running'), step('c', 'pending')],
    details: {},
    createdAt: '2026-09-28T10:00:00.000Z',
    updatedAt: '2026-09-28T10:05:00.000Z',
    ...overrides,
  };
}

function actions(overrides: Partial<ActivityActions> = {}): ActivityActions {
  return {
    retry: jest.fn(),
    cancel: jest.fn(),
    reauth: jest.fn(),
    openLogin: jest.fn(),
    disconnectInstead: jest.fn(),
    forceDisconnect: jest.fn(),
    ...overrides,
  };
}

/** The action handlers, and `setPending` to rerender with the row's shared pending flag. */
function renderDetail(
  target: RemoteOperationDto,
  options: { actions?: ActivityActions; error?: string | null } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const handlers = options.actions ?? actions();
  const tree = (pending: boolean) => (
    <QueryClientProvider client={client}>
      <OperationDetail
        operation={target}
        names={NAMES}
        pending={pending}
        error={options.error ?? null}
        actions={handlers}
      />
    </QueryClientProvider>
  );
  const view = render(tree(false));
  return { ...handlers, setPending: (pending: boolean) => view.rerender(tree(pending)) };
}

function stepState(label: string): string | null {
  return screen.getByText(label).closest('li')!.getAttribute('data-state');
}

// Component rendering is the cheapest layer that proves which details, notes
// and actions an operation shows; the page spec covers the requests they send.
describe('OperationDetail progress', () => {
  it('shows the state, the step count and a progress bar', () => {
    renderDetail(operation());
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute(
      'aria-valuenow',
      '1',
    );
    expect(screen.getByText(/^Started /)).toBeInTheDocument();
    expect(screen.queryByText(/^Ended /)).not.toBeInTheDocument();
  });

  it('spins the state chip only while the operation runs', () => {
    render(<OperationStateChip state="running" />);
    expect(screen.getByText('Running').querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    render(<OperationStateChip state="done" />);
    expect(screen.getByText('Done').querySelector('svg')).toBeNull();
  });

  it('folds finished steps and lists the current step before the pending ones', async () => {
    renderDetail(
      operation({
        steps: [
          step('a', 'done', 'Check'),
          step('b', 'skipped', 'Docker'),
          step('c', 'done', 'Copy'),
          step('d', 'running', 'Send'),
          step('e', 'pending', 'Unlock'),
        ],
      }),
    );
    expect(screen.queryByText('Check')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: '2 steps done' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(
      within(screen.getByRole('list', { name: 'Current step' })).getByText('Send'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Pending steps' })).getByText('Unlock'),
    ).toBeInTheDocument();

    await userEvent.click(toggle);
    const finished = screen.getByRole('list', { name: 'Finished steps' });
    expect(within(finished).getByText('Check')).toBeInTheDocument();
    expect(stepState('Docker')).toBe('skipped');
  });

  it('calls out the failed step with its error and shows the end time', () => {
    renderDetail(
      operation({
        state: 'failed',
        steps: [
          step('a', 'done'),
          step('b', 'failed', 'Copy project', { message: 'Disk full', code: 'DISK_FULL' }),
        ],
      }),
    );
    const callout = screen.getByRole('alert');
    expect(callout).toHaveTextContent('Stopped at “Copy project”');
    expect(callout).toHaveTextContent('Disk full');
    expect(screen.getByText('Disk full')).toHaveClass('whitespace-pre-wrap');
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText(/^Ended /)).toBeInTheDocument();
  });

  it('shows the project name in reset steps that carry a project id', () => {
    renderDetail(
      operation({
        kind: 'reset_vm',
        projectId: null,
        steps: [
          step('detach:p1:preflight', 'running', 'Disconnect p1: Check connection'),
          step('attach:p1:preflight', 'pending', 'Reconnect p1: Check connection'),
        ],
      }),
    );
    expect(stepState('Disconnect Project One: Check connection')).toBe('running');
    expect(stepState('Reconnect Project One: Check connection')).toBe('pending');
  });

  it('shows the refusal of the last Retry or Cancel', () => {
    renderDetail(operation({ state: 'failed' }), { error: 'The VM copy is being removed.' });
    expect(screen.getByText('The VM copy is being removed.')).toHaveAttribute('role', 'alert');
  });
});

describe('OperationDetail file merge notes', () => {
  it('explains why an over-cap report cannot separate new conflicts and shows the total', () => {
    renderDetail(
      operation({
        kind: 'attach',
        state: 'done',
        details: {
          fileSyncConflicts: {
            total: 1040,
            sample: ['file.sync-conflict-old.txt'],
            baselineOverCap: true,
          },
        },
      }),
    );
    expect(screen.getByRole('note', { name: 'File conflicts' })).toHaveTextContent(
      '1040 conflicts',
    );
    expect(screen.getByText(/DevChain could not separate the new conflicts/)).toHaveTextContent(
      'more than 1,000 conflict copies before this Connect',
    );
  });
  it.each(['done', 'cancelled'] as const)(
    'keeps VM edit/deletion and conflict totals and samples for %s Connect',
    (state) => {
      renderDetail(
        operation({
          kind: 'attach',
          state,
          details: {
            vmEdits: {
              conflictPaths: [],
              conflictsOverCap: false,
              total: 40,
              deleted: 3,
              sample: [
                { path: 'src/edit.ts', deleted: false },
                { path: 'gone.txt', deleted: true },
              ],
            },
            fileSyncConflicts: { total: 24, sample: ['src/edit.sync-conflict-date.ts'] },
          },
        }),
      );
      expect(screen.getByRole('note', { name: 'VM files' })).toHaveTextContent(
        'Brought 40 files from the VM',
      );
      expect(screen.getByRole('note', { name: 'VM files' })).toHaveTextContent('3 deletions.');
      expect(screen.getByText('gone.txt (deleted)')).toBeInTheDocument();
      expect(screen.getByText('src/edit.ts')).toBeInTheDocument();
      expect(screen.getByRole('note', { name: 'File conflicts' })).toHaveTextContent(
        '24 conflicts kept as .sync-conflict copies',
      );
      expect(screen.getByText('src/edit.sync-conflict-date.ts')).toBeInTheDocument();
    },
  );

  it.each([
    {},
    {
      vmEdits: { total: -1, deleted: 0, sample: [] },
      fileSyncConflicts: { total: 1, sample: [42] },
    },
  ])('omits absent or invalid reports (%p)', (details) => {
    renderDetail(operation({ kind: 'attach', state: 'done', details }));
    expect(screen.queryByRole('note', { name: 'VM files' })).not.toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'File conflicts' })).not.toBeInTheDocument();
  });
});

describe('OperationDetail git guard notes', () => {
  // Component tests prove which persisted details Activity exposes for each lifecycle outcome.
  it.each([
    ['attach', 'done', 'guardWarning', 'Home git guard'],
    ['detach', 'done', 'vmGuardWarning', 'VM git guard'],
    ['attach', 'cancelled', 'vmGuardWarning', 'VM git guard'],
    ['detach', 'done', 'vmGuardSkipped', 'VM guard skipped'],
  ] as const)('shows %s/%s guard detail %s as a note', (kind, state, key, label) => {
    renderDetail(operation({ kind, state, details: { [key]: 'guard result from the operation' } }));
    expect(screen.getByRole('note', { name: label })).toHaveTextContent(
      'guard result from the operation',
    );
  });

  it.each([{}, { guardWarning: null, vmGuardWarning: 1, vmGuardSkipped: '' }])(
    'omits guard notes without a reported warning or skip (%p)',
    (details) => {
      renderDetail(operation({ state: 'done', details }));
      for (const label of ['Home git guard', 'VM git guard', 'VM guard skipped']) {
        expect(screen.queryByRole('note', { name: label })).not.toBeInTheDocument();
      }
    },
  );
});

// Component layer proves a successful claim warning is visible in Activity.
it('shows the reported Docker uid warning for a finished claim', () => {
  const warning =
    'uid 1000 is used by ubuntu on the VM; the VM user got 1001:1000. Docker moves still work; Connect shows any container that needs a user fix.';
  renderDetail(
    operation({ kind: 'claim', state: 'done', steps: [], details: { dockerUserWarning: warning } }),
  );
  expect(screen.getByRole('note', { name: 'Docker user ids' })).toHaveTextContent(warning);
});

it('shows what is left to do when the VM runs another version', () => {
  const versionNote =
    'The VM runs DevChain 1.5.0. Update it to 1.6.0 before you connect a project.';
  renderDetail(operation({ kind: 'claim', state: 'done', steps: [], details: { versionNote } }));
  expect(screen.getByRole('note', { name: 'DevChain version' })).toHaveTextContent(versionNote);
});

describe('OperationDetail check warnings', () => {
  it.each([undefined, '2026-10-12T13:00:00Z'])(
    'shows the join port only once reserved, without reading an unclaimed instance: %p',
    (joinExpiresAt) => {
      jest.mocked(apiFetch).mockClear();
      renderDetail(
        operation({
          kind: 'install_host',
          projectId: null,
          details: { mode: 'join', port: 3001, joinExpiresAt },
        }),
      );
      expect(screen.getByLabelText('DevChain port')).toHaveTextContent(
        joinExpiresAt ? '3001' : 'Unknown',
      );
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );
  const install = operation({
    id: 'install-1',
    kind: 'install_host',
    projectId: null,
    steps: [step('check', 'done', 'Check the VM'), step('install', 'running', 'Install the host')],
    details: { checkWarnings: ['The VM has 1 vCPU.', 'ufw is active.'] },
  });

  it('shows passing-check warnings as a note, not an error', () => {
    renderDetail(install);
    const note = screen.getByRole('note', { name: 'VM check warnings' });
    expect(within(note).getByText('The VM has 1 vCPU.')).toBeInTheDocument();
    expect(within(note).getByText('ufw is active.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([undefined, [null, 1]])('omits the note without valid warnings (%p)', (checkWarnings) => {
    renderDetail({ ...install, details: { checkWarnings } });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('OperationDetail git settings copy', () => {
  it('says the PC has no readable global git config', () => {
    renderDetail(operation({ state: 'done', details: { gitConfig: 'not_set_on_pc' } }));
    const note = screen.getByRole('note', { name: 'Git settings' });
    expect(
      within(note).getByText(
        'This PC has no readable global git config; the VM keeps its own git settings.',
      ),
    ).toBeInTheDocument();
  });

  it.each<[string, { gitConfig: string; gitConfigError?: string }]>([
    ['a message ending in a period', { gitConfig: 'failed', gitConfigError: 'The VM refused.' }],
    [
      'a message without a final period',
      { gitConfig: 'failed', gitConfigError: 'connect ECONNREFUSED' },
    ],
    ['no message at all', { gitConfig: 'failed' }],
  ])('shows the failure and %s, each sentence on its own line', (_label, details) => {
    renderDetail(operation({ state: 'done', details }));
    const note = screen.getByRole('note', { name: 'Git settings' });
    expect(
      within(note).getByText(
        details.gitConfigError ? `The copy failed: ${details.gitConfigError}` : 'The copy failed.',
      ),
    ).toBeInTheDocument();
    expect(within(note).getByText('The VM keeps its own git settings.')).toBeInTheDocument();
  });

  it('shows nothing extra when the settings were sent', () => {
    renderDetail(operation({ state: 'done', details: { gitConfig: 'sent' } }));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('OperationDetail Claude instructions copy', () => {
  it('shows the failure message and that the VM keeps its own copy', () => {
    renderDetail(
      operation({
        state: 'done',
        details: { claudeInstructions: 'failed', claudeInstructionsError: 'The VM refused.' },
      }),
    );
    const note = screen.getByRole('note', { name: 'Claude instructions' });
    expect(within(note).getByText('The copy failed: The VM refused.')).toBeInTheDocument();
    expect(within(note).getByText('The VM keeps its own copy.')).toBeInTheDocument();
  });
});

describe('OperationDetail sudo-password retry', () => {
  it('hides the plain Retry for SSH_SUDO_PASSWORD_REQUIRED and keeps Cancel', () => {
    renderDetail(
      operation({
        kind: 'install_host',
        projectId: null,
        state: 'failed',
        cancellable: true,
        steps: [
          step('check', 'failed', 'Check the VM', {
            message:
              'sudo on the VM needs a password for vm-admin. Enter the sudo password and retry.',
            code: 'SSH_SUDO_PASSWORD_REQUIRED',
          }),
        ],
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('needs a password for vm-admin');
    const form = screen.getByRole('form', { name: 'SSH credentials retry' });
    expect(screen.getAllByRole('button', { name: 'Retry' })).toEqual([
      within(form).getByRole('button', { name: 'Retry' }),
    ]);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});

describe('OperationDetail notes', () => {
  it('shows transcript losses inside a forced Reset record with the project name', () => {
    renderDetail(
      operation({
        kind: 'reset_vm',
        projectId: null,
        state: 'done',
        steps: [],
        details: {
          force: true,
          forcedLoss: [
            { projectId: 'p1', detach: { transcripts: 'remote-changes', trackWork: ['Topic'] } },
          ],
          detachDetails: { p1: { trackWarnings: ['Topic: Missing branch'] } },
          attachDetails: {
            p1: {
              trackWarnings: ['Fix: VM checkout unavailable', 'Lib: Staged change to lib/part'],
            },
          },
        },
      }),
    );
    const note = screen.getByRole('note', { name: 'Forced reset loss note' });
    expect(note).toHaveTextContent(/Project One: Unsynced project changes/);
    expect(note).toHaveTextContent(/Uncommitted or unsynced work on Topic/);
    const warnings = screen.getByRole('note', { name: 'Track warnings' });
    expect(warnings).toHaveTextContent('Project One: Topic: Missing branch');
    expect(warnings).toHaveTextContent('Project One: Fix: VM checkout unavailable');
    expect(warnings).toHaveTextContent('Project One: Lib: Staged change to lib/part');
    expect(warnings).not.toHaveTextContent('Restore');
    expect(note).toHaveTextContent(
      /Claude and Codex transcripts changed on the VM may have been lost/,
    );
  });

  it('says where logins came from in a forced destruction', () => {
    renderDetail(
      operation({
        kind: 'destroy_vm',
        projectId: null,
        state: 'done',
        steps: [],
        details: {
          force: true,
          familyPull: { pulled: false, families: [{ provider: 'codex', lastWritebackAt: null }] },
        },
      }),
    );
    const note = screen.getByRole('note', { name: 'Forced destruction loss note' });
    expect(note).toHaveTextContent(
      'The VM could not return its logins, so the newest ones were not saved; the destruction used the last saved copies.',
    );
    expect(note).toHaveTextContent('Codex login last saved at an unknown time.');
  });

  it.each([
    ['no pull ran', undefined, null],
    [
      'every login was stored',
      { pulled: true },
      'The logins that DevChain manages were saved from the VM first.',
    ],
    [
      'the VM held two logins',
      { pulled: false, ambiguous: ['codex'] },
      'The newest Codex login of the VM was not saved; the destruction used the last saved copies.',
    ],
    [
      'a login could not be stored',
      { pulled: false, notStored: ['opencode'] },
      'The newest OpenCode login of the VM was not saved; the destruction used the last saved copies.',
    ],
    [
      'no entry holds the login of the VM',
      { pulled: true, unsavedLogins: [{ name: 'codex', id: 'f1' }, 'opencode:xai'] },
      'Not saved, and now lost: Codex, OpenCode (xai).',
    ],
    [
      'the VM has no login',
      {
        pulled: true,
        keptLogins: [
          { name: 'codex', reason: 'no-login' },
          { name: 'agy', reason: 'other-login' },
        ],
      },
      'The VM has no Codex login. The stored login was kept.',
    ],
    [
      'the VM held two logins and one that no entry holds',
      { pulled: false, ambiguous: ['codex'], unsavedLogins: [{ name: 'agy', id: 'f1' }] },
      'Not saved, and now lost: Antigravity.',
    ],
  ])('says that logins were saved only if they were: %s', (_case, familyPull, line) => {
    renderDetail(
      operation({
        kind: 'destroy_vm',
        projectId: null,
        state: 'done',
        steps: [],
        details: { force: true, familyPull },
      }),
    );
    const note = screen.getByRole('note', { name: 'Forced destruction loss note' });
    if (line) expect(note).toHaveTextContent(line);
    if (!familyPull || line !== 'The logins that DevChain manages were saved from the VM first.') {
      expect(note).not.toHaveTextContent('were saved from the VM');
    }
  });

  describe('logins saved from the VM as new logins', () => {
    const copy = (name: string) => ({ name, id: 'f1', entryId: 'e1', updatedAt: 'now' });
    const renderSaved = (
      state: 'done' | 'failed' | 'cancelled',
      details: Record<string, unknown>,
    ) => {
      renderDetail(operation({ kind: 'reset_vm', projectId: null, state, steps: [], details }));
      return screen.queryByRole('note', { name: 'Saved logins' });
    };

    it.each([
      [
        'done' as const,
        { savedLogins: [copy('codex'), copy('opencode:xai')] },
        'Saved from the VM as a new login: Codex, OpenCode (xai). To use it, assign it on the Logins tab.',
      ],
      [
        'cancelled' as const,
        { savedLogins: [copy('codex')], removedLogins: [] },
        'If this VM still uses it, do not assign it to another VM.',
      ],
      [
        'cancelled' as const,
        { savedLogins: [{ ...copy('agy'), reason: 'unproven' }], removedLogins: [] },
        'Saved from the VM as a new login: Antigravity. The saved copy stays on the Logins tab, because DevChain cannot prove that the VM still has this login. Do not assign it to another VM while this VM uses it. Delete it if you do not need it.',
      ],
      [
        'cancelled' as const,
        { savedLogins: [], removedLogins: ['codex'] },
        'The saved copy was removed. The VM still has this login.',
      ],
      [
        'cancelled' as const,
        { savedLogins: [{ ...copy('codex'), reason: 'delete-failed' }], removedLogins: [] },
        'DevChain could not remove the saved copy: Codex. Delete it on the Logins tab.',
      ],
    ])('names them in a %s operation', (state, details, line) => {
      expect(renderSaved(state, details)).toHaveTextContent(line);
    });

    // The copy must stay free until then, because the VM still renews its login.
    it('does not offer them while the operation is open', () => {
      expect(renderSaved('failed', { savedLogins: [copy('codex')] })).toBeNull();
    });
  });

  it('says of a stopped forced Destroy that the login is still on the VM', () => {
    renderDetail(
      operation({
        kind: 'destroy_vm',
        projectId: null,
        state: 'failed',
        steps: [],
        details: {
          force: true,
          familyPull: { pulled: true, unsavedLogins: [{ name: 'codex', id: 'f1' }] },
        },
      }),
    );
    expect(screen.getByRole('note', { name: 'Forced destruction loss note' })).toHaveTextContent(
      'Not saved, only on the VM: Codex.',
    );
  });

  it('says that a login is lost when a forced Reset failed after the delete', () => {
    renderDetail(
      operation({
        kind: 'reset_vm',
        projectId: null,
        state: 'failed',
        steps: [
          step('destroy', 'done', 'Destroy the old VM'),
          step('create_preflight', 'failed', 'Check Proxmox and the host image'),
        ],
        details: {
          force: true,
          familyPull: { pulled: true, unsavedLogins: [{ name: 'codex', id: 'f1' }] },
        },
      }),
    );
    expect(screen.getByRole('note', { name: 'Forced reset loss note' })).toHaveTextContent(
      'Not saved, and now lost: Codex.',
    );
  });

  it.each([
    ['done', 'done', true],
    ['failed', 'done', true],
    ['failed', 'failed', false],
  ] as const)(
    'says that the logins were not read again only when the VM is deleted: %s, %s',
    (state, destroyed, shown) => {
      renderDetail(
        operation({
          kind: 'reset_vm',
          projectId: null,
          state,
          steps: [step('destroy', destroyed, 'Destroy the old VM')],
          details: { force: false, loginsNotReadAgain: true, familyPull: { pulled: true } },
        }),
      );
      const note = screen.queryByRole('note', { name: 'Logins not read again' });
      if (shown) expect(note).toHaveTextContent('could not read its logins again');
      else expect(note).toBeNull();
    },
  );

  it.each([
    ['reset_vm', 'done', 'done', { phonesKept: 'unreadable' }, 'Phones not saved'],
    ['reset_vm', 'failed', 'done', { phonesKept: 'unreadable' }, 'Phones not saved'],
    ['reset_vm', 'failed', 'failed', { phonesKept: 'unreadable' }, null],
    [
      'reset_vm',
      'done',
      'done',
      { phonesKept: 'saved', phonesNotReadAgain: true },
      'Phones not read again',
    ],
    ['reset_vm', 'failed', 'failed', { phonesKept: 'saved', phonesNotReadAgain: true }, null],
    ['reset_vm', 'done', 'done', { phonesKept: 'saved' }, null],
    ['reset_vm', 'done', 'done', {}, null],
    ['destroy_vm', 'done', 'done', { phonesKept: 'unreadable' }, null],
  ] as const)(
    'says what happened to the phones of the old VM: %s, %s, %s, %j',
    (kind, state, destroyed, details, title) => {
      renderDetail(
        operation({
          kind,
          projectId: null,
          state,
          steps: [step('destroy', destroyed, 'Destroy the old VM')],
          details: { force: false, familyPull: { pulled: true }, ...details },
        }),
      );
      const texts = {
        'Phones not saved':
          'DevChain could not read the phones of the old VM. Phones that you un-paired on its page can connect to the new VM again. Check Paired devices of this VM.',
        'Phones not read again':
          'The VM did not answer before it was deleted. If you un-paired a phone on its page after the reset started, this phone can connect to the new VM again. Check Paired devices of this VM.',
      };
      for (const [name, text] of Object.entries(texts)) {
        const note = screen.queryByRole('note', { name });
        if (name === title) expect(note).toHaveTextContent(text);
        else expect(note).toBeNull();
      }
    },
  );

  it('names the logins that an unforced Reset did not save', () => {
    renderDetail(
      operation({
        kind: 'reset_vm',
        projectId: null,
        state: 'done',
        steps: [],
        details: {
          force: false,
          familyPull: { pulled: true, unsavedLogins: [{ name: 'codex', id: 'f1' }] },
        },
      }),
    );
    const note = screen.getByRole('note', { name: 'Logins not saved' });
    expect(note).toHaveTextContent('Not saved, and now lost: Codex.');
    expect(note).not.toHaveTextContent('f1');
  });

  it.each([
    ['a lost login', { lostLogins: ['codex'] }, 'Not saved, and now lost: Codex.'],
    ['no lost login', {}, null],
  ])('shows only lost logins of finished Change logins: %s', (_name, details, line) => {
    renderDetail(
      operation({
        kind: 'update_logins',
        projectId: null,
        state: 'done',
        steps: [],
        details: {
          ...details,
          familyPull: {
            pulled: true,
            unsavedLogins: [{ name: 'opencode:xai', id: 'f1' }],
            keptLogins: [{ name: 'agy', reason: 'no-login' }],
          },
        },
      }),
    );
    const note = screen.queryByRole('note', { name: 'Logins not saved' });
    if (line) expect(note?.textContent).toBe(`Logins not saved${line}`);
    else expect(note).not.toBeInTheDocument();
  });

  it('shows equal result lines of two logins once', () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const family = { provider: 'opencode', lastWritebackAt: null };
    const kept = { name: 'opencode:openai', reason: 'no-login' };
    renderDetail(
      operation({
        kind: 'destroy_vm',
        projectId: null,
        state: 'done',
        steps: [],
        details: {
          force: true,
          familyPull: { pulled: true, keptLogins: [kept, kept], families: [family, family] },
        },
      }),
    );
    expect(
      screen.getAllByText('The VM has no OpenCode (openai) login. The stored login was kept.'),
    ).toHaveLength(1);
    expect(screen.getAllByText('OpenCode login last saved at an unknown time.')).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('shows copied files, bytes and files missing on this PC', () => {
    renderDetail(
      operation({
        steps: [step('transcripts_push', 'running', 'Copy session transcripts')],
        details: {
          transcripts: {
            filesDone: 2,
            filesTotal: 3,
            bytesDone: 1024,
            bytesTotal: 2048,
            missing: 4,
            skipped: 0,
          },
        },
      }),
    );
    expect(
      screen.getByText(/2\/3 files, 1.0 KB\/2.0 KB; 4 recorded files missing on this PC\.$/),
    ).toBeInTheDocument();
  });

  it('labels a Disconnect copy by the VM side and names skipped sessions', () => {
    renderDetail(
      operation({
        kind: 'detach',
        steps: [step('transcripts_pull', 'running', 'Copy session transcripts home')],
        details: {
          transcripts: {
            filesDone: 1,
            filesTotal: 1,
            bytesDone: 1024,
            bytesTotal: 1024,
            missing: 0,
            skipped: 2,
          },
        },
      }),
    );
    expect(
      screen.getByText(
        /0 recorded files missing on the VM; 2 sessions have a transcript path that cannot be copied\.$/,
      ),
    ).toBeInTheDocument();
  });

  it('shows per-folder progress under a running file-sync step only', () => {
    renderDetail(
      operation({
        steps: [
          step('file_sync_initial', 'running', 'Sync files to the VM'),
          step('file_sync_flip', 'pending'),
        ],
        details: {
          fileSync: {
            folders: {
              'code:p1': { completion: 40.6, needItems: 3, needBytes: 2048 },
              'git:p1': { completion: 12.5, needItems: 7, needBytes: 4096 },
              'tx:claude:p1': { completion: 100, needItems: 0, needBytes: 0 },
            },
          },
        },
      }),
    );
    const progress = screen.getByRole('list', { name: 'Sync files to the VM progress' });
    expect(
      within(progress)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Project files: 40% (3 items, 2.0 KB left)',
      'Git history: 12% (7 items, 4.0 KB left)',
      'Claude transcripts: 100% (0 items, 0 B left)',
    ]);
  });

  it.each(['detach', 'reset_vm'] as const)(
    'reports the unknown VM lane warning on forced %s',
    (kind) => {
      const warning = 'Lanes on the VM are unknown and may be lost.';
      renderDetail(
        operation({
          kind,
          state: 'done',
          details:
            kind === 'detach'
              ? { laneWarning: warning }
              : { laneWarnings: [{ projectId: 'p1', warning }] },
        }),
      );
      expect(screen.getByText(warning)).toBeInTheDocument();
    },
  );

  it('lists forced-disconnect losses on a done Disconnect', () => {
    renderDetail(
      operation({
        kind: 'detach',
        state: 'done',
        steps: [step('a', 'done')],
        details: {
          forcedLoss: {
            mirrorAgeMs: 120_000,
            fileSync: { folders: [{ id: 'code:p1', needItems: 5, needBytes: 1_572_864 }] },
            teamLanes: 'unfinalized',
            trackWork: ['Topic', 'Fix'],
            incompleteTracks: [{ name: 'Fix', reason: 'incomplete after a forced Disconnect' }],
            transcripts: 'remote-changes',
          },
        },
      }),
    );
    const note = screen.getByRole('note', { name: 'Forced disconnect losses' });
    expect(within(note).getByText('Mirror was 2 minutes old.')).toBeInTheDocument();
    expect(note).toHaveTextContent('Uncommitted or unsynced work on Topic, Fix');
    expect(note).toHaveTextContent('Fix is incomplete after a forced Disconnect');
    expect(
      within(note).getByText('Claude and Codex transcripts changed on the VM.'),
    ).toBeInTheDocument();
    expect(
      within(note).getByText('Project files: files not yet received: 5 items, 1.5 MB'),
    ).toBeInTheDocument();
    expect(within(note).getByText('Agent time may include unfinalized work.')).toBeInTheDocument();
  });

  it('shows login test results', () => {
    renderDetail(
      operation({
        kind: 'claim',
        projectId: null,
        state: 'failed',
        details: {
          verified: {
            claude: { ok: true, summary: '', hint: null },
            codex: { ok: false, summary: 'not logged in', hint: 'Codex is not logged in.' },
          },
        },
      }),
    );
    expect(screen.getByTestId('verify-claude')).toHaveTextContent('Claude — verified');
    expect(screen.getByTestId('verify-codex')).toHaveTextContent(
      'Codex — failed: Codex is not logged in.',
    );
  });
});

describe('OperationDetail Docker progress and result', () => {
  function dockerOperation(state: 'running' | 'done', details: Record<string, unknown>) {
    return operation({
      state,
      steps: [
        step('docker_push', 'running', 'Copy Docker data'),
        step('docker_create_host', 'pending', 'Create containers on the VM'),
      ],
      details,
    });
  }

  it('shows bytes, rate and a live ETA while Docker data copies', () => {
    renderDetail(
      dockerOperation('running', {
        docker: {
          bytesDone: 2048,
          bytesTotal: 8192,
          rateBytesPerSecond: 1024,
          etaSeconds: 240,
          item: { name: 'web', phase: 'volume' },
        },
      }),
    );
    expect(
      screen.getByText(
        /Docker: 2\.0 KB of 8\.0 KB \(web, volume\) — 1\.0 KB\/s — about 4 min left/,
      ),
    ).toBeInTheDocument();
  });

  it('omits the rate and ETA while they are still null', () => {
    renderDetail(
      dockerOperation('running', {
        docker: { bytesDone: 10, bytesTotal: 8192, rateBytesPerSecond: null, etaSeconds: null },
      }),
    );
    expect(screen.getByText(/Docker: 10 B of 8\.0 KB/)).toBeInTheDocument();
    expect(screen.queryByText(/ left$/)).not.toBeInTheDocument();
  });

  it('marks replaced VM copies as not recoverable by Cancel while running', () => {
    renderDetail(
      dockerOperation('running', {
        docker: { bytesDone: 1, bytesTotal: 2, replaced: ['web', 'db'] },
      }),
    );
    const note = screen.getByRole('note', { name: 'Docker replacement loss note' });
    expect(
      within(note).getByText(
        'The VM copies being replaced (web, db) are deleted first; Cancel will not bring them back.',
      ),
    ).toBeInTheDocument();
  });

  it('marks items copied without data and data-only in the result', () => {
    renderDetail(
      dockerOperation('done', {
        docker: { result: { withoutData: ['store'], dataOnly: ['gpu'] } },
      }),
    );
    const note = screen.getByRole('note', { name: 'Docker copy result' });
    expect(within(note).getByText('store was copied without its data.')).toBeInTheDocument();
    expect(within(note).getByText('gpu: data only, no container was created.')).toBeInTheDocument();
  });

  it.each([undefined, 0])(
    'shows no Docker result when every container was copied with its data and the target-owner count is %s',
    (alreadyTargetEntries) => {
      renderDetail(
        dockerOperation('done', {
          docker: { result: { withoutData: [], dataOnly: [], alreadyTargetEntries } },
        }),
      );
      expect(screen.queryByRole('note', { name: 'Docker copy result' })).not.toBeInTheDocument();
    },
  );

  // Rendering the result DTO is the cheapest layer for count/state visibility; transfer acceptance is tested by the backend.
  it.each([
    { kind: 'attach' as const, state: 'done' as const, count: 3, visible: true },
    { kind: 'detach' as const, state: 'done' as const, count: 1, visible: true },
    { kind: 'detach' as const, state: 'done' as const, count: 0, visible: false },
    { kind: 'detach' as const, state: 'done' as const, count: undefined, visible: false },
    { kind: 'attach' as const, state: 'failed' as const, count: 3, visible: false },
    { kind: 'detach' as const, state: 'running' as const, count: 1, visible: false },
  ])(
    'shows the accepted target-owner count for $kind/$state only when nonzero ($count)',
    ({ kind, state, count, visible }) => {
      renderDetail(
        operation({
          kind,
          state,
          details:
            kind === 'attach'
              ? {
                  docker: {
                    result: { withoutData: [], dataOnly: [], alreadyTargetEntries: count },
                  },
                }
              : {
                  dockerCopyBackResult: {
                    copied: ['db'],
                    kept: [],
                    skipped: [],
                    alreadyTargetEntries: count,
                  },
                },
        }),
      );
      const notice = screen.queryByText(/already had the target user or group id/);
      if (visible) {
        expect(notice).toHaveTextContent(
          `${count} ${count === 1 ? 'entry' : 'entries'} already had the target user or group id`,
        );
        expect(notice).toHaveTextContent(
          "Those ids are treated as your user's ids on both machines.",
        );
        expect(
          screen.getByRole('note', {
            name: kind === 'attach' ? 'Docker copy result' : 'Docker copy home result',
          }),
        ).toContainElement(notice);
      } else expect(notice).not.toBeInTheDocument();
    },
  );

  it('shows the copy-home result and an incomplete copy home', () => {
    renderDetail(
      operation({
        kind: 'detach',
        state: 'done',
        details: { dockerCopyBackResult: { copied: ['db'], kept: ['cache'], skipped: ['logs'] } },
      }),
    );
    const note = screen.getByRole('note', { name: 'Docker copy home result' });
    expect(within(note).getByText('db: VM data copied home.')).toBeInTheDocument();
    expect(within(note).getByText('cache: home data kept.')).toBeInTheDocument();
    expect(within(note).getByText('logs: not copied.')).toBeInTheDocument();
  });

  it('warns when a cancelled copy home left home data incomplete', () => {
    renderDetail(
      operation({ kind: 'detach', state: 'cancelled', details: { dockerCopyBackPartial: ['db'] } }),
    );
    expect(screen.getByRole('note', { name: 'Docker copy home incomplete' })).toHaveTextContent(
      'The copy home of db did not finish.',
    );
  });

  it('shows the reason on a done detach whose VM engine was down', () => {
    renderDetail(
      operation({
        kind: 'detach',
        state: 'done',
        details: {
          dockerStopSkipped: "The VM's Docker engine was down; its containers keep running.",
        },
      }),
    );
    const note = screen.getByRole('note', { name: 'Docker stop skipped' });
    expect(
      within(note).getByText("The VM's Docker engine was down; its containers keep running."),
    ).toBeInTheDocument();
  });

  it('omits the stop note without a string reason', () => {
    renderDetail(operation({ kind: 'detach', state: 'done', details: { dockerStopSkipped: 42 } }));
    expect(screen.queryByRole('note', { name: 'Docker stop skipped' })).not.toBeInTheDocument();
  });
});

describe('OperationDetail actions', () => {
  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])('follows the server: with cancellable %s, offers Cancel: %s', (cancellable, offered) => {
    for (const state of ['running', 'failed'] as const) {
      renderDetail(operation({ kind: 'update_host', state, cancellable }));
    }
    expect(screen.queryAllByRole('button', { name: 'Cancel' })).toHaveLength(offered ? 2 : 0);
  });

  it('sends the running attach to the cancel action', async () => {
    const handlers = renderDetail(operation({ cancellable: true }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(handlers.cancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }));
  });

  it('spins only the pressed action while its request runs', async () => {
    const detail = renderDetail(operation({ kind: 'detach', state: 'failed', cancellable: true }));

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    detail.setPending(true);

    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toBeDisabled();
    expect(retry.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    for (const name of ['Cancel', 'Force disconnect']) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeDisabled();
      expect(button.querySelector('svg')).toBeNull();
    }
  });

  it('offers Retry and Cancel on a failed attach before bind_remote', async () => {
    const handlers = renderDetail(
      operation({
        state: 'failed',
        cancellable: true,
        steps: [step('push_replica', 'failed'), step('bind_remote', 'pending')],
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(handlers.retry).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }));
    expect(handlers.cancel).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }));
    expect(screen.queryByRole('button', { name: 'Disconnect instead' })).not.toBeInTheDocument();
  });

  it('offers only Retry on an attach that failed inside bind_remote', () => {
    renderDetail(operation({ state: 'failed', steps: [step('bind_remote', 'failed')] }));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disconnect instead' })).not.toBeInTheDocument();
  });

  it('offers "Disconnect instead" after bind_remote is done', async () => {
    const handlers = renderDetail(
      operation({
        state: 'failed',
        steps: [step('bind_remote', 'done'), step('thaw_host', 'failed')],
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect instead' }));
    expect(handlers.disconnectInstead).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }));
  });

  it('offers Retry, Cancel and "Force disconnect" on a failed detach', async () => {
    const handlers = renderDetail(
      operation({ kind: 'detach', state: 'failed', cancellable: true }),
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Force disconnect' }));
    expect(handlers.forceDisconnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }));
  });

  it('offers Re-authenticate for the providers a failed login test sent back', async () => {
    const handlers = renderDetail(
      operation({
        kind: 'claim',
        projectId: null,
        state: 'failed',
        details: { reauth: ['codex'] },
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Re-authenticate codex' }));
    expect(handlers.reauth).toHaveBeenCalledWith(expect.objectContaining({ id: 'op1' }), ['codex']);
  });

  it('opens the sign-in of a login that waits', async () => {
    const handlers = renderDetail(
      operation({
        kind: 'update_logins',
        projectId: null,
        details: {
          providerAuth: {
            codex: { choice: 'generate', generationId: 'generation-1', sessionId: 'session-1' },
            claude: { choice: 'reuse', entryIds: ['e1'] },
          },
        },
      }),
    );
    expect(screen.queryByRole('button', { name: 'Open Claude sign-in' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open Codex sign-in' }));
    expect(handlers.openLogin).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'generation-1', provider: 'codex', sessionId: 'session-1' }),
    );
  });

  it('offers "Open Chat" after a done Connect when the page can open it', async () => {
    const openChat = jest.fn();
    renderDetail(operation({ state: 'done', steps: [step('a', 'done')] }), {
      actions: actions({ openChat }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Open Chat' }));
    expect(openChat).toHaveBeenCalledWith('p1');
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('offers "Connect a project" after a done setup only when the page gives the action', async () => {
    const done = operation({ kind: 'create_vm', projectId: null, state: 'done', steps: [] });
    renderDetail(done);
    expect(screen.queryByRole('button', { name: /Connect a project/ })).not.toBeInTheDocument();

    const connectProject = jest.fn();
    renderDetail(done, { actions: actions({ connectProject }) });
    await userEvent.click(screen.getByRole('button', { name: 'Connect a project to lab-vm' }));
    expect(connectProject).toHaveBeenCalledWith('r1');
  });

  it('offers nothing but closing on other done operations', () => {
    renderDetail(operation({ kind: 'update_host', projectId: null, state: 'done', steps: [] }));
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});

// Rendering operation details is the cheapest layer for the conditional Activity note.
it.each([undefined, 'created'] as const)(
  'shows Git creation in Activity when gitInit is %s',
  (gitInit) => {
    renderDetail(operation({ details: gitInit ? { gitInit } : {} }));
    const note = screen.queryByText('Created a Git repository on this PC.');
    if (gitInit === 'created') expect(note).toBeInTheDocument();
    else expect(note).not.toBeInTheDocument();
  },
);

// Activity rendering owns persisted backup reports and the server's no-cancel boundary.
it.each(['home', 'vm'] as const)(
  'preserves the %s source, per-share backups and replacement sample on failed Force sync',
  (source) => {
    renderDetail(
      operation({
        kind: 'force_sync',
        state: 'failed',
        details: {
          forceSync: {
            source,
            gitInit: 'created',
            backups: [
              { side: source === 'home' ? 'vm' : 'home', kind: 'code', path: '/backup/code' },
              { side: source === 'home' ? 'vm' : 'home', kind: 'git', path: '/backup/git' },
            ],
            replaced: { count: 4, sample: ['code/a.txt', 'git/HEAD'] },
          },
        },
      }),
    );
    const report = screen.getByRole('note', { name: 'Force sync files' });
    expect(report).toHaveTextContent(
      source === 'home' ? 'Source: This PC.' : 'Source: The VM (lab-vm).',
    );
    expect(report).toHaveTextContent(
      `${source === 'home' ? 'The VM' : 'This PC'} · code: /backup/code`,
    );
    expect(report).toHaveTextContent(
      `${source === 'home' ? 'The VM' : 'This PC'} · git: /backup/git`,
    );
    expect(report).toHaveTextContent('4 files replaced or deleted.');
    expect(
      within(report)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['code/a.txt', 'git/HEAD']);
    expect(screen.getByRole('note', { name: 'Git repository' })).toHaveTextContent(
      'Created a Git repository on this PC.',
    );
  },
);
it.each([
  { copyState: 'pending', startedAt: null, checkpoint: undefined, code: null, hint: false },
  { copyState: 'running', startedAt: null, checkpoint: undefined, code: null, hint: true },
  { copyState: 'done', startedAt: null, checkpoint: undefined, code: null, hint: true },
  {
    copyState: 'pending',
    startedAt: '2026-09-28T10:03:00.000Z',
    checkpoint: undefined,
    code: null,
    hint: true,
  },
  { copyState: 'failed', startedAt: null, checkpoint: false, code: 'LANES_EXIST', hint: false },
  { copyState: 'failed', startedAt: null, checkpoint: false, code: 'LANES_UNKNOWN', hint: false },
  { copyState: 'failed', startedAt: null, checkpoint: true, code: 'LANES_EXIST', hint: true },
  { copyState: 'failed', startedAt: null, checkpoint: undefined, code: 'LANES_EXIST', hint: true },
] as const)(
  'points a failed Force sync past its copy to Retry or a forced disconnect: %o',
  ({ copyState, startedAt, checkpoint, code, hint }) => {
    renderDetail(
      operation({
        kind: 'force_sync',
        state: 'failed',
        details: { forceSyncCopyStarted: checkpoint },
        steps: [
          {
            ...step('force_copy', copyState),
            startedAt,
            error: code ? { code, message: 'VM worktree refusal' } : null,
          },
        ],
      }),
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    const text = screen.queryByText('Retry, or force a disconnect from the project row.');
    expect(text !== null).toBe(hint);
  },
);

it.each(['running', 'failed', 'cancelled', 'done'] as const)(
  'shows a %s manual Git switch from history without Retry or Cancel',
  (state) => {
    renderDetail(
      operation({
        kind: 'git_owner',
        state,
        details: { owner: 'home', force: false },
        steps: [step('git_flip', state === 'done' ? 'done' : 'failed', 'Move Git control')],
      }),
    );
    expect(screen.getByRole('progressbar', { name: 'Progress' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  },
);

describe('OperationDetail refused Cancel of an installation', () => {
  const refused = operation({
    kind: 'install_host',
    projectId: null,
    state: 'failed',
    cancellable: true,
    details: { cancelError: { code: 'SSH_CREDENTIALS_REQUIRED' }, sshKeyName: undefined },
    steps: [step('install', 'failed', 'Install', { message: 'lost', code: null })],
  });

  async function fill() {
    const form = screen.getByRole('form', { name: 'SSH credentials retry' });
    await userEvent.type(within(form).getByLabelText(/^SSH user/i), 'admin');
    await userEvent.type(within(form).getByLabelText(/^SSH password/i), 'secret');
    return form;
  }

  it('sends the credentials with Cancel and hides the plain Cancel and Retry', async () => {
    const handlers = renderDetail(refused);
    const form = await fill();

    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(
      within(form)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(expect.arrayContaining(['Stop the installer and cancel', 'Retry']));
    await userEvent.click(
      within(form).getByRole('button', { name: 'Stop the installer and cancel' }),
    );

    expect(handlers.cancel).toHaveBeenCalledWith(
      refused,
      expect.objectContaining({ user: 'admin', password: 'secret' }),
    );
    expect(handlers.retry).not.toHaveBeenCalled();
  });

  it('can retry with the same form', async () => {
    const handlers = renderDetail(refused);
    const form = await fill();

    await userEvent.click(within(form).getByRole('button', { name: 'Retry' }));

    expect(handlers.retry).toHaveBeenCalledWith(
      refused,
      expect.objectContaining({ user: 'admin' }),
    );
    expect(handlers.cancel).not.toHaveBeenCalled();
  });

  it('shows the normal Retry after a Retry that failed for another reason', () => {
    renderDetail({ ...refused, details: {} });

    expect(screen.queryByRole('form', { name: 'SSH credentials retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});

describe('OperationDetail sign-in warning', () => {
  it('shows the warning of a Reset or Destroy that another caller started', () => {
    renderDetail(
      operation({
        kind: 'destroy_vm',
        projectId: null,
        details: { signInWarning: VM_SIGN_INS_LOST_TEXT },
      }),
    );

    expect(screen.getByRole('note', { name: 'Sign-ins made on the VM' })).toHaveTextContent(
      VM_SIGN_INS_LOST_TEXT,
    );
  });
});
