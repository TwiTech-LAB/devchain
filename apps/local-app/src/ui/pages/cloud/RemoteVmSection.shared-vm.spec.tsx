// The page with an in-memory API is the cheapest reliable layer for entry points,
// explicit Force confirmation, refreshed refusal context and Activity Retry routing.
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  REMOTE,
  fx,
  makeOperation,
  pickVmMenu,
  renderSection,
  resetRemoteVmFixture,
} from './testing/remote-vm-section.fixture';
import { useHomeSocket } from '@/ui/hooks/useHomeSocket';
import type { PhonesBeforeReset } from '@/modules/remotes/dtos/phones-before-reset.dto';
import type { SharedVmGuardContext } from './lib/remote-vm-contracts';
import { SharedVmGuardApiError } from './lib/remote-vm-errors';

const mockUseAllProjects = jest.fn();
const mockUseWorkspaces = jest.fn();
import { VM_SIGN_INS_LOST_TEXT } from '@/modules/remotes/dtos/shared-vm.dto';
jest.mock('@/ui/hooks/useAllProjects', () => ({
  useAllProjects: () => mockUseAllProjects(),
  useWorkspaces: () => mockUseWorkspaces(),
}));
const mockUseSelectedProject = jest.fn();
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => mockUseSelectedProject(),
}));
jest.mock('@/ui/hooks/useHomeSocket', () => ({ useHomeSocket: jest.fn() }));
const toastSpy = jest.fn();
jest.mock('@/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

function context(ids: string[] | 'unknown' = ['b1', 'b2']): SharedVmGuardContext {
  return {
    occupancy: {
      unavailable: false,
      instances: [
        {
          user: 'bob',
          port: 3001,
          version: '0.25.0',
          connectedCount: ids === 'unknown' ? 'unknown' : ids.length,
          connectedProjectIds: ids,
        },
      ],
    },
    lastRoster: null,
  };
}

beforeEach(() => {
  resetRemoteVmFixture({
    useSelectedProject: mockUseSelectedProject,
    useAllProjects: mockUseAllProjects,
    useWorkspaces: mockUseWorkspaces,
    toast: toastSpy,
  });
  fx.remotesData = [
    {
      ...REMOTE,
      kind: 'proxmox',
      online: true,
      vmProviderConnectionId: 'pc1',
      vmIdentity: 'vm-1',
      vmSpec: { cores: 2, memory: 2048, disk: 16 },
    },
  ];
  fx.overrides.readSharedVm = async () => context();
});

describe('Shared VM Reset and Destroy', () => {
  it('shows the cached roster in the drawer as context while offline', async () => {
    fx.remotesData[0] = {
      ...fx.remotesData[0],
      online: false,
      sharedVmRoster: {
        ownUser: 'alice',
        at: '2026-10-12T12:00:00Z',
        vmIdentity: 'vm-1',
        roster: { instances: context().occupancy.instances },
      },
    };
    renderSection('/?vm=r1');
    expect(await screen.findByText('Also on this VM: bob (2 projects)')).toBeInTheDocument();
    expect(screen.getByText('Last known roster; context only.')).toBeInTheDocument();
  });
  it.each(['Reset VM', 'Destroy VM'])(
    'blocks %s until one explicit confirmation and submits the displayed project set',
    async (action) => {
      renderSection();
      await pickVmMenu('lab-vm', action);
      const dialog = screen.getByRole('dialog');
      const button = within(dialog).getByRole('button', { name: action });
      const label =
        action === 'Reset VM'
          ? 'Force reset and accept the possible loss'
          : 'Force destroy and accept the possible loss';
      await waitFor(() =>
        expect(within(dialog).getByRole('checkbox', { name: label })).toBeEnabled(),
      );
      expect(
        within(dialog).getByRole('list', { name: 'Other users on this VM' }),
      ).toHaveTextContent('bob: 2 projects');
      expect(button).toBeDisabled();
      await userEvent.click(within(dialog).getByRole('checkbox', { name: label }));
      await userEvent.click(button);
      const calls = action === 'Reset VM' ? fx.calls.resetVm : fx.calls.destroyVm;
      await waitFor(() =>
        expect(calls).toContainEqual([
          'r1',
          expect.objectContaining({
            force: false,
            forceOccupied: true,
            confirmedOccupancy: context().occupancy,
          }),
        ]),
      );
    },
  );

  it.each(['Reset VM', 'Destroy VM'])(
    'says before %s which sign-ins are lost, also without a warning to accept',
    async (action) => {
      fx.overrides.readSharedVm = async () => context([]);
      renderSection();
      await pickVmMenu('lab-vm', action);
      const dialog = screen.getByRole('dialog');
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: action })).toBeEnabled(),
      );
      expect(dialog).toHaveTextContent(VM_SIGN_INS_LOST_TEXT);
    },
  );

  it('allows zero-project users without Force', async () => {
    fx.overrides.readSharedVm = async () => context([]);
    renderSection();
    await pickVmMenu('lab-vm', 'Destroy VM');
    const dialog = screen.getByRole('dialog');
    const button = within(dialog).getByRole('button', { name: 'Destroy VM' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(within(dialog).queryByRole('checkbox', { name: /Force/ })).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(fx.calls.destroyVm).toContainEqual([
      'r1',
      { force: false, forceOccupied: false, confirmedOccupancy: context([]).occupancy },
    ]);
  });

  describe('the phones that use only this VM', () => {
    const openReset = async (action = 'Reset VM') => {
      fx.overrides.readSharedVm = async () => context([]);
      renderSection();
      await pickVmMenu('lab-vm', action);
      const dialog = screen.getByRole('dialog');
      const button = within(dialog).getByRole('button', { name: action });
      await waitFor(() => expect(button).toBeEnabled());
      return { dialog, button };
    };
    const SAVED = 'DevChain saves them as known, not verified.';
    const NOT_SAVED = 'They were never verified or scanned, so DevChain does not save their names.';
    const UNREADABLE = 'DevChain could not read the phones of this VM.';

    it('names the phones that the reset saves, and counts the others', async () => {
      fx.overrides.readPhonesBeforeReset = async () => ({
        readable: true,
        phones: [{ kid: 'k1', name: 'Pixel' }, { kid: 'k2' }],
        notSaved: 50,
      });
      const { dialog } = await openReset();
      await waitFor(() =>
        expect(dialog).toHaveTextContent(
          `These phones use only this VM: Pixel, Mobile device. ${SAVED}`,
        ),
      );
      expect(dialog).toHaveTextContent(`50 more phones use only this VM. ${NOT_SAVED}`);
      expect(fx.calls.readPhonesBeforeReset.map(([id]) => id)).toEqual(['r1']);
    });

    it('shows nothing if Home knows each phone', async () => {
      const { dialog } = await openReset();
      await waitFor(() => expect(dialog).not.toHaveTextContent('Checking the phones'));
      expect(dialog).not.toHaveTextContent(/use only this VM|could not read the phones/);
    });

    it.each([
      ['a failure', () => Promise.reject(new Error('HTTP 500'))],
      [
        'an answer without the phones',
        () => Promise.resolve({ readable: false, phones: [], notSaved: 0 }),
      ],
    ])(
      'says that it could not read them after %s, and the reset can start',
      async (_name, read) => {
        fx.overrides.readPhonesBeforeReset = read;
        const { dialog, button } = await openReset();
        expect(dialog).toHaveTextContent(UNREADABLE);
        await userEvent.click(button);
        expect(fx.calls.resetVm).toHaveLength(1);
      },
    );

    it('waits for the phones before the reset can start, at most 10 seconds', async () => {
      let answer!: (phones: PhonesBeforeReset) => void;
      fx.overrides.readPhonesBeforeReset = () => new Promise((resolve) => (answer = resolve));
      fx.overrides.readSharedVm = async () => context([]);
      renderSection();
      const setTimer = window.setTimeout;
      let tenSecondsOver!: () => void;
      const timers = jest.spyOn(window, 'setTimeout').mockImplementation(((
        call: () => void,
        ms?: number,
      ) => {
        if (ms !== 10_000) return setTimer(call, ms);
        tenSecondsOver = call;
        return 0;
      }) as typeof window.setTimeout);
      try {
        await pickVmMenu('lab-vm', 'Reset VM');
        const dialog = screen.getByRole('dialog');
        const button = within(dialog).getByRole('button', { name: 'Reset VM' });
        await waitFor(() => expect(dialog).not.toHaveTextContent('Checking other users…'));
        expect(dialog).toHaveTextContent('Checking the phones of this VM…');
        expect(button).toBeDisabled();

        act(() => tenSecondsOver());
        expect(dialog).toHaveTextContent(UNREADABLE);
        expect(button).toBeEnabled();

        // A late answer is still better than none.
        answer({ readable: true, phones: [{ kid: 'k1', name: 'Pixel' }], notSaved: 0 });
        await waitFor(() =>
          expect(dialog).toHaveTextContent('These phones use only this VM: Pixel.'),
        );
        expect(button).toBeEnabled();
      } finally {
        timers.mockRestore();
      }
    });

    it('does not ask for a Destroy', async () => {
      await openReset('Destroy VM');
      expect(fx.calls.readPhonesBeforeReset).toEqual([]);
    });
  });

  it('uses one confirmation for both offline login loss and unknown occupancy', async () => {
    fx.remotesData[0] = { ...fx.remotesData[0], online: false };
    fx.overrides.readSharedVm = async () => ({
      occupancy: { unavailable: true, instances: [] },
      lastRoster: null,
    });
    renderSection();
    await pickVmMenu('lab-vm', 'Reset VM');
    const dialog = screen.getByRole('dialog');
    const force = within(dialog).getByRole('checkbox', { name: /Force reset/ });
    await waitFor(() => expect(force).toBeEnabled());
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Reset VM' })).toBeDisabled();
    await userEvent.click(force);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset VM' }));
    expect(fx.calls.resetVm).toContainEqual([
      'r1',
      expect.objectContaining({
        force: true,
        forceOccupied: true,
        confirmedOccupancy: { unavailable: true, instances: [] },
      }),
    ]);
  });

  it('notifies other users with the optional message and leaves Force unconfirmed', async () => {
    fx.overrides.notifySharedVm = async () => ({
      results: [
        { user: 'bob', delivered: true },
        { user: 'carol', delivered: false },
      ],
    });
    renderSection();
    await pickVmMenu('lab-vm', 'Reset VM');
    const dialog = screen.getByRole('dialog');
    const notify = within(dialog).getByRole('button', { name: 'Notify them' });
    await waitFor(() => expect(notify).toBeEnabled());
    await userEvent.type(
      within(dialog).getByLabelText('Optional message to the other users'),
      'Please save work',
    );
    await userEvent.click(notify);
    expect(fx.calls.notifySharedVm).toContainEqual([
      'r1',
      { action: 'reset', message: 'Please save work' },
    ]);
    expect(
      await within(dialog).findByText('bob: notice sent; carol: could not notify'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Reset VM' })).toBeDisabled();
    expect(fx.calls.resetVm).toEqual([]);
  });

  it('requires a second confirmation when a refusal supplies an equal-count replacement', async () => {
    fx.overrides.destroyVm = async () => {
      throw new SharedVmGuardApiError('bob has new projects', context(['b1', 'b3']));
    };
    renderSection();
    await pickVmMenu('lab-vm', 'Destroy VM');
    const dialog = screen.getByRole('dialog');
    const force = within(dialog).getByRole('checkbox', { name: /Force destroy/ });
    await waitFor(() => expect(force).toBeEnabled());
    await userEvent.click(force);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Destroy VM' }));
    await within(dialog).findByText('bob has new projects');
    expect(force).not.toBeChecked();
    expect(within(dialog).getByRole('button', { name: 'Destroy VM' })).toBeDisabled();
    await userEvent.click(force);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Destroy VM' }));
    expect(fx.calls.destroyVm[1]).toEqual([
      'r1',
      expect.objectContaining({ confirmedOccupancy: context(['b1', 'b3']).occupancy }),
    ]);
  });

  it.each(['reset_vm', 'destroy_vm'] as const)(
    'opens a fresh confirmation from Activity and retries the same %s operation',
    async (kind) => {
      fx.operationsData = [
        {
          ...makeOperation(),
          kind,
          projectId: null,
          state: 'failed',
          steps: [
            {
              id: 'destroy',
              label: 'Destroy VM',
              state: 'failed',
              error: { code: 'VM_SHARED_PROJECTS_CONNECTED', message: 'bob has new projects' },
            },
          ],
        },
      ];
      renderSection();
      await userEvent.click(await screen.findByRole('button', { name: /^Activity/ }));
      const title = kind === 'reset_vm' ? 'Reset · lab-vm' : 'Destroy · lab-vm';
      await userEvent.click(
        await within(screen.getByRole('dialog')).findByRole('button', {
          name: new RegExp(`^${title}`),
        }),
      );
      await userEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Retry' }),
      );
      const dialog = await screen.findByRole('dialog', {
        name: kind === 'reset_vm' ? 'Reset lab-vm?' : 'Destroy lab-vm?',
      });
      const force = within(dialog).getByRole('checkbox', { name: /Force .* and accept/ });
      await waitFor(() => expect(force).toBeEnabled());
      expect(fx.calls.retryOperation).toEqual([]);
      await userEvent.click(force);
      await userEvent.click(
        within(dialog).getByRole('button', {
          name: kind === 'reset_vm' ? 'Reset VM' : 'Destroy VM',
        }),
      );
      await waitFor(() =>
        expect(fx.calls.retryOperation).toContainEqual([
          'op1',
          { vm: { force: false, forceOccupied: true, confirmedOccupancy: context().occupancy } },
        ]),
      );
      expect(fx.calls.resetVm).toEqual([]);
      expect(fx.calls.destroyVm).toEqual([]);
    },
  );

  it('allows explicit login-loss recovery when the failed pull precedes a health update', async () => {
    fx.overrides.readSharedVm = async () => context([]);
    fx.operationsData = [
      {
        ...makeOperation(),
        kind: 'destroy_vm',
        projectId: null,
        state: 'failed',
        steps: [
          {
            id: 'pull_families',
            label: 'Save logins',
            state: 'failed',
            error: { code: 'REMOTE_OFFLINE', message: 'The final login pull failed' },
          },
        ],
      },
    ];
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: /^Activity/ }));
    await userEvent.click(
      await within(screen.getByRole('dialog')).findByRole('button', { name: /^Destroy · lab-vm/ }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Retry' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Destroy lab-vm?' });
    const force = within(dialog).getByRole('checkbox', {
      name: 'Force destruction while the VM is unreachable',
    });
    await waitFor(() => expect(force).toBeEnabled());
    expect(within(dialog).getByRole('button', { name: 'Destroy VM' })).toBeDisabled();
    await userEvent.click(force);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Destroy VM' }));
    await waitFor(() =>
      expect(fx.calls.retryOperation).toContainEqual([
        'op1',
        { vm: { force: true, forceOccupied: false, confirmedOccupancy: context([]).occupancy } },
      ]),
    );
    expect(fx.calls.destroyVm).toEqual([]);
  });

  it.each([
    ['reset_vm', false],
    ['destroy_vm', true],
  ] as const)(
    'retries %s without a Force when the outcome of its last request is unknown',
    async (kind, force) => {
      fx.operationsData = [
        {
          ...makeOperation(),
          kind,
          projectId: null,
          state: 'failed',
          details: { force },
          steps: [
            {
              id: 'destroy',
              label: 'Destroy the VM',
              state: 'failed',
              error: {
                code: 'VM_DELETE_OUTCOME_UNKNOWN',
                message: 'Look at the task history of this VM in Proxmox.',
              },
            },
          ],
        },
      ];
      renderSection();
      await userEvent.click(await screen.findByRole('button', { name: /^Activity/ }));
      const activity = screen.getByRole('dialog');
      await userEvent.click(await within(activity).findByRole('button', { name: /lab-vm/ }));
      expect(activity).toHaveTextContent('Look at the task history of this VM in Proxmox.');
      expect(within(activity).queryByRole('button', { name: /force/i })).toBeNull();
      await userEvent.click(within(activity).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(fx.calls.retryOperation).toHaveLength(1));
      expect(JSON.stringify(fx.calls.retryOperation)).not.toMatch(/force/i);
      expect(screen.queryByRole('checkbox', { name: /force/i })).toBeNull();
    },
  );

  describe('a stopped Reset or Destroy whose VM has logins that DevChain does not store', () => {
    const codex = { name: 'codex', id: 'b'.repeat(32) };
    const xai = { name: 'opencode:xai', id: 'c'.repeat(32) };
    const failOperation = (
      kind: 'reset_vm' | 'destroy_vm' | 'update_logins',
      details: Record<string, unknown>,
    ) => {
      fx.operationsData = [
        {
          ...makeOperation(),
          kind,
          projectId: null,
          state: 'failed',
          details: { force: false, ...details },
          steps: [
            {
              id: 'pull_families',
              label: 'Save logins',
              state: 'failed',
              error: { code: 'PROVIDER_AUTH_LOGIN_NOT_STORED', message: 'Not stored' },
            },
          ],
        },
      ];
    };
    const clickRetry = async () => {
      renderSection();
      await userEvent.click(await screen.findByRole('button', { name: /^Activity/ }));
      await userEvent.click(
        await within(screen.getByRole('dialog')).findByRole('button', { name: /lab-vm/ }),
      );
      await userEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Retry' }),
      );
    };
    const question = () => screen.findByRole('dialog', { name: 'Go on without these logins?' });
    const openConfirmation = async (kind: 'reset_vm' | 'destroy_vm' | 'update_logins') => {
      failOperation(kind, { familyPull: { unsavedLogins: [codex, xai] } });
      await clickRetry();
      const dialog = await question();
      expect(dialog).toHaveTextContent('Codex, OpenCode (xai)');
      expect(fx.calls.retryOperation).toEqual([]);
      return dialog;
    };

    it.each([
      ['reset_vm', 'Reset without saving them'],
      ['destroy_vm', 'Destroy without saving them'],
    ] as const)('retries %s with the named logins and without Force', async (kind, confirm) => {
      const dialog = await openConfirmation(kind);
      await userEvent.click(within(dialog).getByRole('button', { name: confirm }));
      await waitFor(() =>
        expect(fx.calls.retryOperation).toEqual([
          ['op1', { vm: { confirmedUnsavedLogins: [codex, xai] } }],
        ]),
      );
    });

    // Change logins replaces only the login: the VM stays.
    it('retries Change logins with the named logins and does not speak of a lost VM', async () => {
      const dialog = await openConfirmation('update_logins');
      expect(dialog).not.toHaveTextContent(/lost with the VM|Destroy|Reset/);
      await userEvent.click(within(dialog).getByRole('button', { name: /without saving them/ }));
      await waitFor(() =>
        expect(fx.calls.retryOperation).toEqual([
          ['op1', { vm: { confirmedUnsavedLogins: [codex, xai] } }],
        ]),
      );
    });

    it.each([
      ['every login', [codex, xai], [codex, xai]],
      ['only the readable one', [codex, xai], [xai]],
    ])('offers to save %s as a new login', async (_case, asked, savable) => {
      failOperation('reset_vm', {
        familyPull: {
          unsavedLogins: asked.map((login) =>
            savable.includes(login) ? { ...login, savable: true } : login,
          ),
        },
      });
      await clickRetry();
      const dialog = await question();
      expect(dialog).toHaveTextContent('DevChain cannot show whose login it is');
      expect(dialog).toHaveTextContent('not assigned to any VM');
      const partly = /can save only OpenCode \(xai\)/;
      if (savable.length < asked.length) expect(dialog).toHaveTextContent(partly);
      else expect(dialog).not.toHaveTextContent(partly);
      expect(
        within(dialog).getByRole('button', { name: 'Reset without saving them' }),
      ).toBeEnabled();

      await userEvent.click(within(dialog).getByRole('button', { name: 'Save as a new login' }));
      await waitFor(() =>
        expect(fx.calls.retryOperation).toEqual([['op1', { vm: { saveAsNewLogins: savable } }]]),
      );
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    });

    it('does not offer to save a login that DevChain cannot read', async () => {
      const dialog = await openConfirmation('reset_vm');
      expect(within(dialog).queryByRole('button', { name: /Save as a new login/ })).toBeNull();
      expect(dialog).not.toHaveTextContent('whose login it is');
    });

    it('asks only for the login that changed after the user confirmed, and says so', async () => {
      const confirmed = [{ ...codex, id: 'a'.repeat(32) }, xai];
      failOperation('destroy_vm', {
        familyPull: { unsavedLogins: [codex, xai] },
        confirmedUnsavedLogins: confirmed,
      });
      await clickRetry();
      const dialog = await question();
      expect(dialog).toHaveTextContent('a Codex login');
      expect(dialog).toHaveTextContent('This login changed after you confirmed.');
      expect(dialog).not.toHaveTextContent('xai');
      await userEvent.click(within(dialog).getByRole('button', { name: /without saving them/ }));
      await waitFor(() =>
        expect(fx.calls.retryOperation).toEqual([
          ['op1', { vm: { confirmedUnsavedLogins: [codex] } }],
        ]),
      );
    });

    it('confirms the logins of the open question, not newer ones that arrive meanwhile', async () => {
      const newer = { ...codex, id: 'd'.repeat(32) };
      failOperation('destroy_vm', { familyPull: { unsavedLogins: [codex] } });
      fx.overrides.retryOperation = async () => fx.operationsData[0];
      await clickRetry();
      const dialog = await question();
      failOperation('destroy_vm', { familyPull: { unsavedLogins: [newer] } });
      act(() => {
        for (const [handlers] of jest.mocked(useHomeSocket).mock.calls)
          handlers.message?.({
            topic: 'remote-operations',
            type: 'progress',
            payload: fx.operationsData[0],
          });
      });
      await userEvent.click(within(dialog).getByRole('button', { name: /without saving them/ }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());

      await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
      await userEvent.click(
        within(await question()).getByRole('button', { name: /without saving them/ }),
      );
      await waitFor(() =>
        expect(fx.calls.retryOperation).toEqual([
          ['op1', { vm: { confirmedUnsavedLogins: [codex] } }],
          ['op1', { vm: { confirmedUnsavedLogins: [newer] } }],
        ]),
      );
    });

    it('retries without a question when an older build saved only names', async () => {
      failOperation('destroy_vm', {
        familyPull: { unsavedLogins: ['codex'] },
      });
      await clickRetry();
      await waitFor(() => expect(fx.calls.retryOperation).toHaveLength(1));
      expect(JSON.stringify(fx.calls.retryOperation)).not.toContain('confirmedUnsavedLogins');
    });

    it('does not retry after Cancel', async () => {
      const dialog = await openConfirmation('destroy_vm');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(fx.calls.retryOperation).toEqual([]);
    });

    it('keeps the question open with the reason when the server refuses the Retry', async () => {
      fx.overrides.retryOperation = async () => {
        throw new Error('Only a failed operation can be retried.');
      };
      const dialog = await openConfirmation('destroy_vm');
      const confirm = within(dialog).getByRole('button', { name: 'Destroy without saving them' });
      await userEvent.click(confirm);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('Only a failed operation');
      expect(confirm).toBeEnabled();
    });
  });
});
