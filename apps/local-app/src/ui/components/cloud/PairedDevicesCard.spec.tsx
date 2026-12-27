/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PairedDevicesCard, type PairedDevicesVm } from './PairedDevicesCard';

const originalFetch = global.fetch;

/**
 * Route a fake fetch by URL substring. Patterns are tried in insertion order, so the
 * more specific `/safety-number` MUST be listed before `/api/e2ee/devices` (the
 * safety-number URL also contains `/api/e2ee/devices`). No phone is un-paired by default.
 */
function mockFetch(handlers: Array<[string, unknown]>) {
  return jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [pattern, body] of [...handlers, ...NO_UNPAIRED].sort(unpairedFirst)) {
      if (url.includes(pattern)) {
        return { ok: true, status: 200, json: async () => body } as Response;
      }
    }
    if (url.endsWith('/api/workspaces')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 'w1', name: 'Default', isDefault: true }],
      } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
}

const UNPAIRED_URL = '/api/e2ee/devices/unpaired';
const NO_UNPAIRED: Array<[string, unknown]> = [[UNPAIRED_URL, []]];
const unpairedFirst = ([a]: [string, unknown], [b]: [string, unknown]) =>
  Number(b === UNPAIRED_URL) - Number(a === UNPAIRED_URL);

const device = (over: Record<string, unknown> = {}) => ({
  kid: 'k1',
  label: 'Pixel',
  trust: 'unverified',
  addedAt: '2026-06-20T00:00:00Z',
  ...over,
});

describe('PairedDevicesCard', () => {
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it.each([
    {
      label: 'trust on first use',
      overrides: {},
      name: 'Pixel',
      badge: 'Trusted on first use',
      enrollmentBadge: null,
    },
    {
      label: 'QR verified',
      overrides: { label: 'iPhone', trust: 'verified', verifiedVia: 'qr' },
      name: 'iPhone',
      badge: 'Verified',
      enrollmentBadge: null,
    },
    {
      label: 'unsigned email enrollment',
      overrides: { adoptedVia: 'email-tofu', enrollment: 'unsigned' },
      name: 'Pixel',
      badge: 'Trusted on first use',
      enrollmentBadge: 'Unsigned',
    },
    {
      label: 'legacy email enrollment',
      overrides: { adoptedVia: 'email-tofu' },
      name: 'Pixel',
      badge: 'Trusted on first use',
      enrollmentBadge: 'Paired before signed enrollment',
    },
    {
      label: 'signed email enrollment',
      overrides: { adoptedVia: 'email-tofu', enrollment: 'signed' },
      name: 'Pixel',
      badge: 'Trusted on first use',
      enrollmentBadge: null,
    },
    {
      label: 'QR verified unsigned enrollment',
      overrides: {
        adoptedVia: 'email-tofu',
        trust: 'verified',
        verifiedVia: 'qr',
        enrollment: 'unsigned',
      },
      name: 'Pixel',
      badge: 'Verified',
      enrollmentBadge: null,
    },
    {
      label: 'safety-number verified unsigned enrollment',
      overrides: {
        adoptedVia: 'email-tofu',
        trust: 'verified',
        verifiedVia: 'safety-number',
        enrollment: 'unsigned',
      },
      name: 'Pixel',
      badge: 'Verified',
      enrollmentBadge: 'Unsigned',
    },
  ] as const)('$label', async ({ overrides, name, badge, enrollmentBadge }) => {
    global.fetch = mockFetch([
      ['/api/e2ee/devices', [device(overrides)]],
    ]) as unknown as typeof fetch;
    render(<PairedDevicesCard />);
    expect(await screen.findByText(name)).toBeInTheDocument();
    expect(screen.getByText(badge)).toBeInTheDocument();
    const enrollmentLabel = screen.queryByText(/^(Unsigned|Paired before signed enrollment)$/);
    if (enrollmentBadge) expect(enrollmentLabel).toHaveTextContent(enrollmentBadge);
    else expect(enrollmentLabel).not.toBeInTheDocument();
  });

  it('shows older entries of the same app in a closed group with all their buttons', async () => {
    global.fetch = mockFetch([
      [
        '/api/e2ee/devices',
        [device(), device({ kid: 'k0', label: 'Old Pixel', olderEntry: true })],
      ],
    ]) as unknown as typeof fetch;

    render(<PairedDevicesCard />);

    const group = (await screen.findByText('Older entries of the same app (1)')).closest(
      'details',
    )!;
    expect(group).not.toHaveAttribute('open');
    expect(within(group).getByTestId('paired-device-k0')).toBeInTheDocument();
    expect(within(group).queryByTestId('paired-device-k1')).not.toBeInTheDocument();
    expect(within(group).getByText('Un-pair')).toBeInTheDocument();
    expect(within(group).getByText('Show safety number')).toBeInTheDocument();
  });

  it('uses alias, reported label, and fallback precedence across the row and un-pair dialog', async () => {
    global.fetch = mockFetch([
      [
        '/api/e2ee/devices',
        [
          device({ localAlias: 'Personal phone' }),
          device({ kid: 'k2', label: 'iPhone' }),
          device({ kid: 'k3', label: undefined }),
        ],
      ],
    ]) as unknown as typeof fetch;

    render(<PairedDevicesCard />);

    const aliased = await screen.findByTestId('paired-device-k1');
    expect(within(aliased).getByRole('button', { name: 'Rename Personal phone' })).toBeVisible();
    expect(within(aliased).getByText('Reported name: Pixel')).toBeVisible();
    expect(
      within(screen.getByTestId('paired-device-k2')).getByRole('button', {
        name: 'Rename iPhone',
      }),
    ).toBeVisible();
    expect(
      within(screen.getByTestId('paired-device-k3')).getByRole('button', {
        name: 'Rename Mobile device',
      }),
    ).toBeVisible();

    fireEvent.click(within(aliased).getByRole('button', { name: 'Un-pair Personal phone' }));
    expect(screen.getByText(/"Personal phone" loses its access to this computer/)).toBeVisible();
    expect(screen.getAllByText('Reported name: Pixel')).toHaveLength(2);
  });

  it('focuses and selects the alias input, then shows pending state and commits with Enter', async () => {
    let resolvePatch!: (response: Response) => void;
    const patchResponse = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') return patchResponse;
      if (url.endsWith('/api/e2ee/devices')) {
        return {
          ok: true,
          status: 200,
          json: async () => [device({ localAlias: 'Personal' })],
        } as Response;
      }
      if (url.endsWith('/api/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'w1', name: 'Default', isDefault: true }],
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    render(<PairedDevicesCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rename Personal' }));
    const input = screen.getByRole('textbox', { name: 'Local alias for Personal' });
    expect(input).toHaveFocus();
    expect(input).toHaveValue('Personal');
    expect((input as HTMLInputElement).selectionStart).toBe(0);
    expect((input as HTMLInputElement).selectionEnd).toBe('Personal'.length);

    fireEvent.change(input, { target: { value: '  Work phone  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('Saving…')).toBeVisible();
    expect(input).toBeDisabled();
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/e2ee/devices/k1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ localAlias: 'Work phone' }),
      }),
    );

    await act(async () => {
      resolvePatch({
        ok: true,
        status: 200,
        json: async () => device({ localAlias: 'Work phone' }),
      } as Response);
      await patchResponse;
    });
    expect(await screen.findByRole('button', { name: 'Rename Work phone' })).toBeVisible();
    expect(screen.getByText('Reported name: Pixel')).toBeVisible();
    expect(
      (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'PATCH'),
    ).toHaveLength(1);
  });

  it('cancels alias editing with Escape without sending a PATCH', async () => {
    global.fetch = mockFetch([
      ['/api/e2ee/devices', [device({ localAlias: 'Personal' })]],
    ]) as unknown as typeof fetch;
    render(<PairedDevicesCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Rename Personal' }));
    const input = screen.getByRole('textbox', { name: 'Local alias for Personal' });
    fireEvent.change(input, { target: { value: 'Ignored' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.getByRole('button', { name: 'Rename Personal' })).toBeVisible();
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/e2ee/devices/k1'),
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('clears on blur, reveals the returned label without refetching, and preserves workspaces', async () => {
    const workspaces = [
      { id: 'w1', name: 'Default', isDefault: true },
      { id: 'w2', name: 'Labs', isDefault: false },
    ];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        return { ok: true, status: 200, json: async () => device() } as Response;
      }
      if (url.endsWith('/api/workspaces')) {
        return { ok: true, status: 200, json: async () => workspaces } as Response;
      }
      if (url.endsWith('/api/e2ee/devices')) {
        return {
          ok: true,
          status: 200,
          json: async () => [device({ localAlias: 'Personal' })],
        } as Response;
      }
      if (url.endsWith('/k1/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ workspaceIds: ['w2'], explicit: true }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    render(<PairedDevicesCard />);
    const row = await screen.findByTestId('paired-device-k1');
    expect(within(row).getByRole('checkbox', { name: 'Labs' })).toBeChecked();
    fireEvent.click(within(row).getByRole('button', { name: 'Rename Personal' }));
    const input = within(row).getByRole('textbox', { name: 'Local alias for Personal' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);

    expect(await within(row).findByRole('button', { name: 'Rename Pixel' })).toBeVisible();
    expect(within(row).queryByText('Reported name: Pixel')).not.toBeInTheDocument();
    expect(within(row).getByRole('checkbox', { name: 'Labs' })).toBeChecked();
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/e2ee/devices/k1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ localAlias: null }),
      }),
    );
    expect(
      (global.fetch as jest.Mock).mock.calls.filter(
        ([url, init]) => String(url).endsWith('/api/e2ee/devices') && init === undefined,
      ),
    ).toHaveLength(1);
  });

  it('keeps the editor open and shows an accessible error when rename fails', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        return { ok: false, status: 500, json: async () => ({}) } as Response;
      }
      if (url.endsWith('/api/e2ee/devices')) {
        return { ok: true, status: 200, json: async () => [device()] } as Response;
      }
      if (url.endsWith('/api/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'w1', name: 'Default', isDefault: true }],
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    render(<PairedDevicesCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rename Pixel' }));
    const input = screen.getByRole('textbox', { name: 'Local alias for Pixel' });
    fireEvent.change(input, { target: { value: 'Broken' } });
    fireEvent.blur(input);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t update the local alias for this device.',
    );
    expect(screen.getByRole('textbox', { name: 'Local alias for Pixel' })).toBeEnabled();
  });

  it('reveals the safety number on demand and hides it again', async () => {
    global.fetch = mockFetch([
      [
        '/safety-number',
        { kid: 'k1', safetyNumber: '11111 22222 33333 44444', trust: 'unverified' },
      ],
      ['/api/e2ee/devices', [device()]],
    ]) as unknown as typeof fetch;

    render(<PairedDevicesCard />);
    const showBtn = await screen.findByRole('button', { name: /show safety number/i });

    fireEvent.click(showBtn);
    expect(await screen.findByTestId('device-safety-number')).toHaveTextContent(
      '11111 22222 33333 44444',
    );

    fireEvent.click(screen.getByRole('button', { name: /hide/i }));
    await waitFor(() =>
      expect(screen.queryByTestId('device-safety-number')).not.toBeInTheDocument(),
    );
  });

  describe('un-pair', () => {
    const answer = (body: unknown, status = 200) =>
      ({ ok: status < 400, status, json: async () => body }) as Response;

    const vm = (id: string, over: Partial<PairedDevicesVm> = {}): PairedDevicesVm => ({
      id,
      name: `VM ${id}`,
      online: true,
      apiKeyRejected: false,
      version: '1.0.0',
      versionMatches: true,
      ...over,
    });
    /** The VMs that confirm an un-pair at once. */
    const confirmed = new Set<string>();

    /** A backend that keeps its lists. `failing` URLs answer 500. */
    function backend(devices: Array<Record<string, unknown>>, failing: string[] = []) {
      let paired = devices;
      const unpaired: unknown[] = [];
      const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (failing.some((path) => url.endsWith(path))) return answer({}, 500);
        if (init?.method === 'POST' && url.endsWith('/unpair')) {
          const { remoteIds } = JSON.parse(String(init.body)) as { remoteIds?: string[] };
          const gone = paired.find((row) => url.includes(`/${String(row['kid'])}/`))!;
          paired = paired.filter((row) => row !== gone);
          unpaired.push({
            kid: gone['kid'],
            name: gone['label'],
            at: '2026-07-01T12:00:00Z',
            ...(remoteIds && {
              vms: remoteIds.map((remoteId) => ({ remoteId, confirmed: confirmed.has(remoteId) })),
            }),
          });
          return answer({ kid: gone['kid'], removed: true });
        }
        if (url.endsWith(UNPAIRED_URL)) return answer([...unpaired]);
        if (url.endsWith('/api/e2ee/devices')) return answer(paired);
        if (url.endsWith('/api/workspaces')) {
          return answer([{ id: 'w1', name: 'Default', isDefault: true }]);
        }
        return answer({}, 404);
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      return fetchMock;
    }
    async function openDialog(name = 'Pixel') {
      fireEvent.click(await screen.findByRole('button', { name: `Un-pair ${name}` }));
      return screen.findByRole('dialog');
    }

    it('sends the un-pair and moves the phone to the closed group', async () => {
      const fetchMock = backend([device()]);
      render(<PairedDevicesCard />);
      const dialog = await openDialog();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Un-pair' }));

      const group = (await screen.findByText('Un-paired phones (1)')).closest('details')!;
      expect(screen.getByText(/no devices paired yet/i)).toBeInTheDocument();
      expect(group).not.toHaveAttribute('open');
      expect(group).toHaveTextContent('Pixel');
      expect(group).toHaveTextContent(new Date('2026-07-01T12:00:00Z').toLocaleDateString());
      expect(group).toHaveTextContent(
        'Scan the QR code of this computer with the phone to pair it again.',
      );
      expect(within(group).queryByRole('button')).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/e2ee/devices/k1/unpair',
        expect.objectContaining({ method: 'POST', body: '{}' }),
      );
    });

    it.each([
      [{}, 'Trusted on first use', false],
      [{ trust: 'verified', verifiedVia: 'qr', olderEntry: true }, 'Verified', true],
    ] as const)('shows which phone it is: %j', async (over, level, older) => {
      backend([device(over)]);
      render(<PairedDevicesCard />);
      const dialog = await openDialog();

      const date = new Date('2026-06-20T00:00:00Z').toLocaleDateString();
      expect(dialog).toHaveTextContent(`Paired ${date} · ${level}`);
      expect(dialog).toHaveTextContent(
        '"Pixel" loses its access to this computer. It cannot connect again by itself. To use it again, scan the QR code of this computer with the phone.',
      );
      expect(/This can still be a phone that you use/.test(dialog.textContent!)).toBe(older);
      expect(dialog).not.toHaveTextContent(/automatically/);
    });

    const sentBody = (fetchMock: jest.Mock) =>
      JSON.parse(
        String(fetchMock.mock.calls.find(([url]) => String(url).endsWith('/unpair'))![1].body),
      ) as unknown;
    const VMS = [
      vm('a'),
      vm('b', { online: false }),
      vm('c', { versionMatches: false, version: '0.9.0' }),
      vm('d', { apiKeyRejected: true }),
    ];

    it('names each VM and what happens there, and un-pairs exactly these', async () => {
      const fetchMock = backend([device()]);
      const { rerender } = render(<PairedDevicesCard vms={VMS} />);
      const dialog = await openDialog();

      expect(within(dialog).getByRole('checkbox')).toBeChecked();
      expect(
        within(dialog).getByRole('list', { name: 'This phone loses its access to these VMs:' }),
      ).toBeInTheDocument();
      expect(
        within(dialog)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual([
        'VM a: now',
        'VM b: as soon as it is online',
        'VM c: now, or after an update if DevChain on this VM is too old',
        'VM d: as soon as it accepts the API key of this computer',
      ]);

      rerender(<PairedDevicesCard vms={[...VMS, vm('added-later')]} />);
      expect(dialog).not.toHaveTextContent('added-later');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Un-pair here and on 4 VMs' }));
      await screen.findByText('Un-paired phones (1)');
      expect(sentBody(fetchMock)).toEqual({ remoteIds: ['a', 'b', 'c', 'd'] });
    });

    it('still names each VM without the choice, and sends none', async () => {
      const fetchMock = backend([device()]);
      render(<PairedDevicesCard vms={VMS} />);
      const dialog = await openDialog();
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Also un-pair it on my VMs' }));

      const list = within(dialog).getByRole('list', {
        name: 'This phone stays paired with these VMs:',
      });
      expect(
        within(list)
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual(['VM a (online)', 'VM b (offline)', 'VM c (online)', 'VM d (online)']);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Un-pair only here' }));
      await screen.findByText('Un-paired phones (1)');
      expect(sentBody(fetchMock)).toEqual({});
    });

    it('says that the VMs are not included while their list is not loaded', async () => {
      const fetchMock = backend([device()]);
      const { rerender } = render(<PairedDevicesCard vms={null} />);
      const dialog = await openDialog();
      rerender(<PairedDevicesCard vms={VMS} />);
      expect(dialog).toHaveTextContent(
        'DevChain could not read the list of your VMs. If you have VMs, this phone stays paired with them.',
      );
      fireEvent.click(within(dialog).getByRole('button', { name: 'Un-pair' }));
      await screen.findByText('Un-paired phones (1)');
      expect(sentBody(fetchMock)).toEqual({});
    });

    it('shows which VM did not confirm yet, until it does', async () => {
      const fetchMock = backend([device()]);
      confirmed.add('a');
      render(<PairedDevicesCard vms={VMS.slice(0, 3)} />);
      const dialog = await openDialog();
      jest.useFakeTimers();
      try {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Un-pair here and on 3 VMs' }));
        await act(async () => void (await jest.advanceTimersByTimeAsync(0)));
        const group = screen.getByText('Un-paired phones (1)').closest('details')!;
        const waiting = 'DevChain repeats this until the VM confirms.';
        expect(group).not.toHaveTextContent('Waiting for VM a');
        expect(group).toHaveTextContent(`Waiting for VM b. ${waiting}`);
        expect(group).toHaveTextContent(`Waiting for VM c. ${waiting} Update DevChain on VM c.`);
        expect(group).not.toHaveTextContent('Update DevChain on VM b');

        const answers = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input, init) =>
          String(input).endsWith(UNPAIRED_URL)
            ? answer([{ kid: 'k1', at: '2026-07-01T12:00:00Z' }])
            : answers(input, init),
        );
        await act(async () => void (await jest.advanceTimersByTimeAsync(5_000)));
        expect(group).not.toHaveTextContent('Waiting');
      } finally {
        jest.useRealTimers();
      }
    });

    it('names the VM on the page of a VM', async () => {
      backend([device()]);
      render(<PairedDevicesCard backend={'11111111-1111-4111-8111-111111111111'} vms={VMS} />);
      const dialog = await openDialog();
      expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Un-pair' })).toBeInTheDocument();
      expect(dialog).toHaveTextContent('scan the QR code of this VM with the phone');
      expect(dialog).not.toHaveTextContent('this computer');
    });

    it('shows that the un-pair failed and keeps the phone in the list', async () => {
      backend([device()], ['/unpair']);
      render(<PairedDevicesCard />);
      fireEvent.click(within(await openDialog()).getByRole('button', { name: 'Un-pair' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t un-pair this device.');
      expect(screen.getByTestId('paired-device-k1')).toBeInTheDocument();
    });

    it('shows the paired devices also if the second list fails', async () => {
      backend([device()], [UNPAIRED_URL]);
      render(<PairedDevicesCard />);
      expect(await screen.findByTestId('paired-device-k1')).toBeInTheDocument();
      expect(screen.queryByText(/Un-paired phones/)).not.toBeInTheDocument();
    });
  });

  it('shows an empty state when no devices are paired', async () => {
    global.fetch = mockFetch([['/api/e2ee/devices', []]]) as unknown as typeof fetch;
    render(<PairedDevicesCard />);
    expect(await screen.findByText(/no devices paired yet/i)).toBeInTheDocument();
  });

  it('hides workspace grant controls when only one workspace exists', async () => {
    global.fetch = mockFetch([['/api/e2ee/devices', [device()]]]) as unknown as typeof fetch;
    render(<PairedDevicesCard />);

    expect(await screen.findByText('Pixel')).toBeInTheDocument();
    expect(screen.queryByText('Workspace access')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Can approve helpers' })).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/k1/workspaces'));
  });

  // The card test covers the user confirmation and the hook's real fetch path together.
  it.each([200, 403])('handles Home verification with HTTP %i', async (status) => {
    let verified = false;
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/e2ee/devices/k1/verify') && init?.method === 'POST') {
        verified = status === 200;
        return { ok: verified, status } as Response;
      }
      return mockFetch([
        ['/k1/safety-number', { safetyNumber: '12345 67890' }],
        [
          '/api/workspaces',
          [
            { id: 'w1', name: 'Default', isDefault: true },
            { id: 'w2', name: 'Second workspace', isDefault: false },
          ],
        ],
        ['/k1/workspaces', { workspaceIds: ['w1'], explicit: false }],
        ['/api/e2ee/devices', [device({ trust: verified ? 'verified' : 'unverified' })]],
      ])(input);
    });
    global.fetch = fetchMock;

    render(<PairedDevicesCard />);
    const row = within(await screen.findByTestId('paired-device-k1'));
    const grant = row.getByRole('switch', { name: 'Can approve helpers' });
    expect(grant).toBeDisabled();
    expect(grant).toHaveAccessibleDescription(
      'Verify this phone first: show its safety number and confirm that it matches the phone.',
    );
    expect(row.queryByRole('button', { name: 'Numbers match' })).not.toBeInTheDocument();

    fireEvent.click(row.getByRole('button', { name: 'Show safety number' }));
    fireEvent.click(await row.findByRole('button', { name: 'Numbers match' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Mark this phone as verified?' }));
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/e2ee/devices/k1/verify'),
      expect.anything(),
    );
    expect(
      dialog.getByText('Confirm only if the safety number on the phone is the same.'),
    ).toBeVisible();
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm' }));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/e2ee/devices/k1/verify'),
      expect.objectContaining({ method: 'POST' }),
    );

    if (verified) {
      expect(await screen.findByText('Verified')).toBeVisible();
      expect(screen.getByRole('switch', { name: 'Can approve helpers' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Numbers match' })).not.toBeInTheDocument();
    } else {
      expect(await row.findByRole('alert')).toHaveTextContent(
        'Verify this phone on the computer that runs DevChain.',
      );
      expect(grant).toBeDisabled();
      expect(row.getByText('Trusted on first use')).toBeVisible();
    }
  });

  it('lets the PC grant and remove helper approval for a verified phone in multi-workspace mode', async () => {
    const workspaces = [
      { id: 'w1', name: 'Default', isDefault: true },
      { id: 'w2', name: 'Second workspace', isDefault: false },
    ];
    const putHelperApproval = jest.fn();
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/k1/helper-approval') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { canApproveHelpers: boolean };
        putHelperApproval(body);
        return { ok: true, status: 200, json: async () => body } as Response;
      }
      return mockFetch([
        ['/api/workspaces', workspaces],
        ['/workspaces', { workspaceIds: ['w1'], explicit: false }],
        ['/api/e2ee/devices', [device({ trust: 'verified' }), device({ kid: 'k2' })]],
      ])(input);
    });

    render(<PairedDevicesCard />);
    const pixel = await screen.findByTestId('paired-device-k1');
    const verifiedSwitch = within(pixel).getByRole('switch', { name: 'Can approve helpers' });
    const unverifiedSwitch = within(screen.getByTestId('paired-device-k2')).getByRole('switch', {
      name: 'Can approve helpers',
    });
    expect(unverifiedSwitch).toBeDisabled();
    expect(verifiedSwitch).not.toBeChecked();
    fireEvent.click(verifiedSwitch);
    await waitFor(() => expect(verifiedSwitch).toBeChecked());
    fireEvent.click(verifiedSwitch);
    await waitFor(() => expect(verifiedSwitch).not.toBeChecked());
    expect(putHelperApproval.mock.calls).toEqual([
      [{ canApproveHelpers: true }],
      [{ canApproveHelpers: false }],
    ]);
  });

  it('renders inverse subsets and lets Default be unchecked after selecting W2', async () => {
    const workspaces = [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Default', isDefault: true },
      { id: '22222222-2222-4222-8222-222222222222', name: 'W2', isDefault: false },
    ];
    const access: Record<string, string[]> = {
      k1: [workspaces[0].id],
      k2: [workspaces[1].id],
    };
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/workspaces')) {
        return { ok: true, status: 200, json: async () => workspaces } as Response;
      }
      if (url.endsWith('/api/e2ee/devices')) {
        return {
          ok: true,
          status: 200,
          json: async () => [device(), device({ kid: 'k2', label: 'iPhone' })],
        } as Response;
      }
      const kid = url.includes('/k2/') ? 'k2' : 'k1';
      if (url.includes('/workspaces') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { workspaceIds: string[] };
        access[kid] = body.workspaceIds;
        return {
          ok: true,
          status: 200,
          json: async () => ({ kid, explicit: true, workspaceIds: access[kid] }),
        } as Response;
      }
      if (url.includes('/workspaces')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ kid, explicit: true, workspaceIds: access[kid] }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    render(<PairedDevicesCard />);
    const pixel = await screen.findByTestId('paired-device-k1');
    const iphone = screen.getByTestId('paired-device-k2');
    expect(within(pixel).getByRole('checkbox', { name: 'Default (Default)' })).toBeChecked();
    expect(within(pixel).getByRole('checkbox', { name: 'W2' })).not.toBeChecked();
    expect(within(iphone).getByRole('checkbox', { name: 'Default (Default)' })).not.toBeChecked();
    expect(within(iphone).getByRole('checkbox', { name: 'W2' })).toBeChecked();

    fireEvent.click(within(pixel).getByRole('checkbox', { name: 'W2' }));
    await waitFor(() => expect(within(pixel).getByRole('checkbox', { name: 'W2' })).toBeChecked());
    fireEvent.click(within(pixel).getByRole('checkbox', { name: 'Default (Default)' }));
    await waitFor(() =>
      expect(within(pixel).getByRole('checkbox', { name: 'Default (Default)' })).not.toBeChecked(),
    );
    expect(access.k1).toEqual([workspaces[1].id]);
  });
});
