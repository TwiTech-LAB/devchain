import {
  operatorVmPermission,
  type OperatorPermissionPolicy,
  generateX25519KeyPair,
  type AcceptedOperatorProgress,
} from '@devchain/shared';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import {
  OPERATOR_LINK_RECONCILE_EVENT,
  OperatorPublicLinkService,
} from '../../operator-mcp/operator-public-link.service';
import type { OperatorMcpSettings } from '../../settings/local/delegates/operator-mcp-settings.delegate';
import { SettingsService } from '../../settings/services/settings.service';
import type { HostOperatorPublicSettingsStatus } from '../contract/host-routes';
import type { RemoteHostClient } from '../operations/remote-host.client';
import type { RemoteHealthState } from '../ports/remote-health.port';
import { RemoteOperatorPublicSettingsService } from './remote-operator-public-settings.service';

jest.mock('../host-api-key', () => ({ isClaimedHost: () => false }));

const VM_ID = 'eaa1cd59-a00a-469b-91b5-b39f968c11f0';
const OTHER_ID = '7c185b3d-a4d8-4d15-b36a-cc5470807a29';
const FINGERPRINT = 'A'.repeat(64);
const INSTANCE_ID = '5ea45260-ea03-4a68-a5aa-1dcfec6724ad';
const NEXT_INSTANCE_ID = '2238ed57-ab33-400a-9cbb-45d7c6de59a2';
const vmKey = (seed: number) => {
  const { kid, publicKey } = generateX25519KeyPair((size) => Buffer.alloc(size, seed));
  return { kid, publicKey: Buffer.from(publicKey).toString('base64url') };
};
const FIRST_KEY = vmKey(1);
const NEXT_KEY = vmKey(2);
const EMPTY_STATUS: HostOperatorPublicSettingsStatus = {
  appliedRevision: null,
  version: null,
  cloudInstanceId: null,
  lastConnection: null,
};
const reportedStatus = (status: HostOperatorPublicSettingsStatus = EMPTY_STATUS) => ({
  status,
  certificateFingerprint: FINGERPRINT,
});

// The database records what survives the poll. Only the authenticated HTTP boundary is stubbed.
describe('RemoteOperatorPublicSettingsService', () => {
  let db: ReturnType<typeof createTestDatabase>;
  let persisted: SettingsService;
  let settings: OperatorMcpSettings;
  let remotes: { id: string; name: string; tlsFingerprint: string }[];
  let accepted: string | null;
  let progress: AcceptedOperatorProgress | undefined;
  let permissions: OperatorPermissionPolicy | undefined;
  let directory: ReturnType<
    import('../../storage/interfaces/storage.interface').RemoteStorage['getOperatorPermissionDirectory']
  >;
  let owned: { remoteId: string; projectId: string }[];
  let link: OperatorPublicLinkService;
  let tunnel: OperatorMcpTunnelStatus;
  let events: EventEmitter2;
  let host: jest.Mocked<
    Pick<RemoteHostClient, 'getOperatorPublicSettingsStatus' | 'putOperatorPublicSettings'>
  >;
  let service: RemoteOperatorPublicSettingsService;

  beforeEach(async () => {
    db = createTestDatabase();
    settings = {
      localEnabled: true,
      remoteEnabled: false,
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicLinkId: `dcl_${'a'.repeat(43)}`,
      publicStoppedAt: null,
      publicResumeOf: null,
      tokenSha256: 'b'.repeat(64),
      tokenCreatedAt: null,
      publicAllowlist: ['192.0.2.0/24'],
      confirmDestructive: true,
      codeReadingEnabled: true,
      publicLastConnection: null,
      approvedHelpers: [],
      revokedHelpers: [],
    };
    remotes = [
      { id: VM_ID, name: 'Ready VM', tlsFingerprint: FINGERPRINT },
      { id: OTHER_ID, name: 'Older VM', tlsFingerprint: FINGERPRINT },
    ];
    accepted = null;
    progress = undefined;
    owned = [];
    permissions = undefined;
    directory = { workspaces: [], projects: [] };
    events = new EventEmitter2();
    persisted = new SettingsService(db.db, events);
    await persisted.updateOperatorMcpSettings(() => settings);
    tunnel = new OperatorMcpTunnelStatus();
    link = new OperatorPublicLinkService(persisted, {
      getOperatorPermissionDirectory: () => directory,
      listOperatorProgressBindings: () => owned,
      listRemoteOperatorLinkRegistrations: () => remotes,
    });
    tunnel.bind(
      () => ({
        publicStatus: 'active',
        publicPublishState: 'pending',
        publicUrlBase: null,
        publicVersion: null,
        publicProgressSupported: false,
        publicFallbackSupported: null,
      }),
      (version) => accepted === version,
      undefined,
      () => progress,
      () => permissions,
    );
    host = {
      getOperatorPublicSettingsStatus: jest.fn().mockResolvedValue(reportedStatus()),
      putOperatorPublicSettings: jest.fn().mockResolvedValue(undefined),
    };
    service = new RemoteOperatorPublicSettingsService(
      link,
      tunnel,
      host as unknown as RemoteHostClient,
      events,
    );
    service.useHealth(
      (id) =>
        ({
          online: true,
          versionMatches: id === VM_ID,
          apiKeyRejected: false,
        }) as RemoteHealthState,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    db.sqlite.close();
  });

  it('updates and withdraws only the accepted permission proof on capable VMs, retaining progress and the manual link', async () => {
    const identity = { accountId: 'user', homeInstanceId: '0f089805-cb94-4c01-93e0-20de8d9c3481' };
    const projectId = 'faa1cd59-a00a-469b-91b5-b39f968c11f0';
    const workspaceId = 'aa1a0e44-74aa-4501-9ced-b3c13d7fe99e';
    directory = {
      workspaces: [{ workspaceId, name: 'First' }],
      projects: [{ projectId, workspaceId, remoteId: VM_ID }],
    };
    owned = [{ remoteId: VM_ID, projectId }];
    const peer: HostOperatorPublicSettingsStatus = {
      ...EMPTY_STATUS,
      cloudInstanceId: INSTANCE_ID,
      permissions: { v: 1, digest: null },
      progress: { v: 2, digest: null },
    };
    host.getOperatorPublicSettingsStatus.mockResolvedValue(reportedStatus(peer));
    await service.pushIfChanged(VM_ID);
    accepted = link.read().version;
    progress = {
      policy: link.progressPolicy(identity.homeInstanceId),
      confirmedAt: new Date().toISOString(),
    };
    await service.pushIfChanged(VM_ID);
    const baseline = host.putOperatorPublicSettings.mock.calls.at(-1)![1];
    if (!('settings' in baseline) || !baseline.progress)
      throw new Error('Missing base and progress');
    peer.progress = {
      v: 2,
      digest: baseline.progress.digest,
      homeInstanceId: identity.homeInstanceId,
    };
    peer.appliedRevision = baseline.revision;
    peer.version = baseline.settings.version;
    host.putOperatorPublicSettings.mockClear();
    await persisted.updateOperatorMcpSettings((current) => ({
      ...current,
      permissionApproval: { ...identity, controlEnabled: true },
    }));
    const publication = link.permissionPublication(identity, true);
    await link.savePermissionHead(identity, publication.pending!);
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
    permissions = publication.policy;
    await service.pushIfChanged(VM_ID);
    const expected = operatorVmPermission(permissions!, INSTANCE_ID)!;
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(VM_ID, {
      revision: baseline.revision,
      expectedPermissionDigest: null,
      permission: expected,
    });
    // A VM on a different account may reject permissions. Its base and progress still apply.
    peer.appliedRevision = null;
    host.putOperatorPublicSettings.mockClear();
    host.putOperatorPublicSettings
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('foreign account'));
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings.mock.calls.map(([, update]) => update)).toEqual([
      { revision: baseline.revision, settings: baseline.settings, progress: baseline.progress },
      { revision: baseline.revision, expectedPermissionDigest: null, permission: expected },
    ]);
    peer.appliedRevision = baseline.revision;
    host.putOperatorPublicSettings.mockClear();
    peer.permissions = { v: 1, digest: expected.digest };
    permissions = undefined;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
    directory.projects = [];
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(VM_ID, {
      revision: baseline.revision,
      expectedPermissionDigest: expected.digest,
      permission: null,
    });
    expect(link.read().version).toBe(accepted);
    expect(link.progressPolicy(identity.homeInstanceId)).toEqual(progress.policy);
  });

  it('sends tokenless ownership only after acceptance, clears on detach and retries a missed update', async () => {
    const home = '0f089805-cb94-4c01-93e0-20de8d9c3481';
    const projectId = 'faa1cd59-a00a-469b-91b5-b39f968c11f0';
    await persisted.updateOperatorMcpSettings((current) => ({
      ...current,
      tokenAccessEnabled: false,
      tokenSha256: null,
      publicLinkId: null,
    }));
    const peer: HostOperatorPublicSettingsStatus = {
      ...EMPTY_STATUS,
      cloudInstanceId: INSTANCE_ID,
      progress: { v: 2, digest: null },
    };
    host.getOperatorPublicSettingsStatus.mockResolvedValue(reportedStatus(peer));
    owned = [{ remoteId: VM_ID, projectId }];
    await service.pushIfChanged(VM_ID);
    const initial = host.putOperatorPublicSettings.mock.calls[0][1];
    if (!('settings' in initial)) throw new Error('Expected base settings');
    expect(initial.progress).toBeNull();
    peer.appliedRevision = initial.revision;
    accepted = link.read().version;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenCalledTimes(1);
    progress = { policy: link.progressPolicy(home), confirmedAt: new Date().toISOString() };
    host.putOperatorPublicSettings.mockRejectedValueOnce(new Error('offline'));
    service.pushNow();
    await service.pushIfChanged(VM_ID);
    await service.pushIfChanged(VM_ID);
    const applied = host.putOperatorPublicSettings.mock.calls[2][1];
    if (!('settings' in applied)) throw new Error('Expected base settings');
    expect(applied).toMatchObject({
      revision: initial.revision,
      settings: { publicEnabled: true, tokenAccessEnabled: false, linkHash: null },
      progress: {
        homeInstanceId: home,
        remoteId: VM_ID,
        instanceId: INSTANCE_ID,
        baseVersion: accepted,
        baseRevision: initial.revision,
        projectIds: [projectId],
        revision: progress.policy.revision,
        confirmedAt: progress.confirmedAt,
      },
    });
    peer.progress = { v: 2, homeInstanceId: home, digest: applied.progress!.digest };
    progress = undefined;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenCalledTimes(3);
    owned = [];
    const publish = jest.fn();
    events.on(OPERATOR_LINK_RECONCILE_EVENT, publish);
    service.handleBindingChanged();
    await service.pushIfChanged(VM_ID);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({ progress: null }),
    );
    progress = { policy: link.progressPolicy(home), confirmedAt: new Date().toISOString() };
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({ progress: expect.objectContaining({ projectIds: [] }) }),
    );
    await persisted.updateOperatorMcpSettings((current) => ({ ...current, publicEnabled: false }));
    service.handlePublicSettingsChanged();
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({
        settings: expect.objectContaining({ publicEnabled: false }),
        progress: null,
      }),
    );
  });

  it('withdraws stale progress from a reachable VM while Cloud cannot approve a manual link', async () => {
    const home = '0f089805-cb94-4c01-93e0-20de8d9c3481';
    const peer: HostOperatorPublicSettingsStatus = {
      ...EMPTY_STATUS,
      cloudInstanceId: INSTANCE_ID,
      progress: { v: 2, digest: null },
    };
    host.getOperatorPublicSettingsStatus.mockResolvedValue(reportedStatus(peer));
    owned = [{ remoteId: VM_ID, projectId: 'transferred' }];
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
    accepted = link.read().version;
    const original = { policy: link.progressPolicy(home), confirmedAt: new Date().toISOString() };
    progress = original;
    await service.pushIfChanged(VM_ID);
    const initial = host.putOperatorPublicSettings.mock.calls[0][1];
    if (!('settings' in initial)) throw new Error('Expected base settings');
    expect(initial).toMatchObject({
      settings: { tokenAccessEnabled: true },
      progress: { projectIds: ['transferred'] },
    });
    const digest = initial.progress!.digest;
    peer.appliedRevision = initial.revision;
    peer.version = accepted;
    peer.progress = { v: 2, homeInstanceId: home, digest };
    host.putOperatorPublicSettings.mockClear();

    accepted = null;
    progress = undefined;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
    owned = [];
    expect(link.read().version).toBe(peer.version);
    host.putOperatorPublicSettings.mockRejectedValueOnce(new Error('interrupted'));
    service.handleBindingChanged();
    await service.pushIfChanged(VM_ID);
    const withdrawal = {
      revision: initial.revision,
      progress: null,
      expectedProgressDigest: digest,
    };
    expect(host.putOperatorPublicSettings).toHaveBeenCalledWith(VM_ID, withdrawal);

    // An unaccepted base change cannot be sent along with the retry.
    await persisted.updateOperatorMcpSettings((current) => ({
      ...current,
      confirmDestructive: false,
    }));
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings.mock.calls).toEqual([
      [VM_ID, withdrawal],
      [VM_ID, withdrawal],
    ]);
    peer.progress = { v: 2, digest: null };
    progress = original;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenCalledTimes(2);
    accepted = link.read().version;
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({ progress: null }),
    );
    progress = { policy: link.progressPolicy(home), confirmedAt: new Date().toISOString() };
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({
        settings: expect.objectContaining({ tokenAccessEnabled: true, confirmDestructive: false }),
        progress: expect.objectContaining({ projectIds: [], revision: progress.policy.revision }),
      }),
    );
  });

  it('pushes code reading only while it is off, under its own version', async () => {
    const enabled = link.read();
    await persisted.updateOperatorMcpSettings((current) => ({
      ...current,
      codeReadingEnabled: false,
    }));
    const { version } = link.read();
    expect(version).not.toBe(enabled.version);
    accepted = version;
    service.pushNow();
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenLastCalledWith(
      VM_ID,
      expect.objectContaining({
        settings: expect.objectContaining({ version, codeReadingEnabled: false }),
      }),
    );
  });

  it('starts on acceptance, sends only the VM snapshot, and skips an applied revision', async () => {
    await persisted.updateOperatorMcpSettings((current) => ({
      ...current,
      approvedHelpers: [
        {
          ...FIRST_KEY,
          label: 'Approved helper',
          approvedAt: '2026-01-01T10:00:00Z',
          lastSeenAt: '2026-01-01T10:01:00Z',
        },
      ],
    }));
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();

    const { version, linkHash } = link.read();
    accepted = version;
    service.pushNow();
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings.mock.calls).toEqual([
      [
        VM_ID,
        {
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
          settings: {
            version,
            linkHash,
            publicEnabled: true,
            tokenAccessEnabled: true,
            allowlist: settings.publicAllowlist,
            confirmDestructive: true,
            approvedHelpers: [FIRST_KEY],
            remoteId: VM_ID,
            name: 'Ready VM',
          },
        },
      ],
    ]);
    const appliedRevision = host.putOperatorPublicSettings.mock.calls[0][1].revision;
    const reported = {
      appliedRevision,
      version,
      cloudInstanceId: null,
      lastConnection: { at: '2026-01-01T10:00:00Z', ip: '192.0.2.10' },
    };
    host.getOperatorPublicSettingsStatus.mockResolvedValue(reportedStatus(reported));
    await service.pushIfChanged(VM_ID);
    expect(host.getOperatorPublicSettingsStatus.mock.calls.every(([id]) => id === VM_ID)).toBe(
      true,
    );
    expect(host.putOperatorPublicSettings).toHaveBeenCalledTimes(1);
    expect(tunnel.read(true).publicVmStatuses).toEqual([
      {
        remoteId: VM_ID,
        appliedRevision,
        version,
        lastConnection: reported.lastConnection,
        bound: false,
        eligible: null,
      },
    ]);
  });

  it('updates the binding on key rotation and clears its key when a status reports none', async () => {
    const reconciles = jest.fn();
    events.on(OPERATOR_LINK_RECONCILE_EVENT, reconciles);
    for (const [index, key] of [FIRST_KEY, NEXT_KEY, undefined].entries()) {
      host.getOperatorPublicSettingsStatus.mockResolvedValue(
        reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID, ...key }),
      );
      await service.pushIfChanged(VM_ID);
      expect(persisted.getOperatorVmBindings()[VM_ID]).toEqual({
        cloudInstanceId: INSTANCE_ID,
        certificateFingerprint: FINGERPRINT,
        ...(key && { key }),
      });
      await service.pushIfChanged(VM_ID);
      expect(reconciles).toHaveBeenCalledTimes(index + 1);
    }
  });

  it.each([
    ['mismatched', { publicKey: NEXT_KEY.publicKey, kid: FIRST_KEY.kid }],
    ['incomplete', { publicKey: NEXT_KEY.publicKey }],
  ])('refuses a %s VM key while preserving the previous binding', async (_label, key) => {
    host.getOperatorPublicSettingsStatus.mockResolvedValueOnce(
      reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID, ...FIRST_KEY }),
    );
    await service.pushIfChanged(VM_ID);
    accepted = link.read().version;
    host.getOperatorPublicSettingsStatus.mockResolvedValueOnce(
      reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID, ...key }),
    );
    await service.pushIfChanged(VM_ID);

    expect(persisted.getOperatorVmBindings()[VM_ID]).toEqual({
      cloudInstanceId: INSTANCE_ID,
      certificateFingerprint: FINGERPRINT,
      key: FIRST_KEY,
    });
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
  });

  it('reconciles once when a successful poll first identifies the VM, changes its ID, or reports sign-out', async () => {
    const firstVersion = link.read().version;
    accepted = firstVersion;
    const publications: string[] = [];
    events.on(OPERATOR_LINK_RECONCILE_EVENT, () => {
      publications.push(link.read().version);
    });
    for (const [index, cloudInstanceId] of [INSTANCE_ID, NEXT_INSTANCE_ID, null].entries()) {
      host.putOperatorPublicSettings.mockClear();
      host.getOperatorPublicSettingsStatus.mockResolvedValue(
        reportedStatus({ ...EMPTY_STATUS, cloudInstanceId }),
      );
      await service.pushIfChanged(VM_ID);
      const { version } = link.read();
      expect(version).not.toBe(accepted);
      expect(persisted.getOperatorVmBindings()[VM_ID]).toEqual(
        cloudInstanceId === null
          ? undefined
          : { cloudInstanceId, certificateFingerprint: FINGERPRINT },
      );
      expect(publications).toHaveLength(index + 1);
      expect(publications[index]).toBe(version);
      await service.pushIfChanged(VM_ID);
      expect(publications).toHaveLength(index + 1);
      expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();

      accepted = version;
      await service.pushIfChanged(VM_ID);
      expect(host.putOperatorPublicSettings).toHaveBeenCalledWith(
        VM_ID,
        expect.objectContaining({ settings: expect.objectContaining({ version }) }),
      );
    }
  });

  it('keeps the previous binding and version when the VM status request fails', async () => {
    host.getOperatorPublicSettingsStatus.mockResolvedValueOnce(
      reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID }),
    );
    await service.pushIfChanged(VM_ID);
    const confirmed = link.read();
    const binding = persisted.getOperatorVmBindings()[VM_ID];

    host.getOperatorPublicSettingsStatus.mockRejectedValueOnce(new Error('offline'));
    await service.pushIfChanged(VM_ID);
    expect(link.read()).toEqual(confirmed);
    expect(persisted.getOperatorVmBindings()[VM_ID]).toEqual(binding);
  });

  it.each([true, false])(
    'sends a token-disabled snapshot without bridge acceptance when Public access is %s',
    async (publicEnabled) => {
      await persisted.updateOperatorMcpSettings((current) => ({
        ...current,
        publicEnabled,
        tokenAccessEnabled: false,
      }));
      service.handlePublicSettingsChanged();
      await service.pushIfChanged(VM_ID);
      expect(host.putOperatorPublicSettings).toHaveBeenCalledWith(
        VM_ID,
        expect.objectContaining({
          settings: expect.objectContaining({
            publicEnabled,
            tokenAccessEnabled: false,
            linkHash: null,
          }),
        }),
      );
    },
  );

  it('retries a failed push on the next poll', async () => {
    accepted = link.read().version;
    host.putOperatorPublicSettings.mockRejectedValueOnce(new Error('offline'));
    service.pushNow();
    await service.pushIfChanged(VM_ID);
    await service.pushIfChanged(VM_ID);
    expect(host.putOperatorPublicSettings).toHaveBeenCalledTimes(2);
  });

  it('rereads membership and the bridge gate after polling the VM', async () => {
    let reply!: (result: ReturnType<typeof reportedStatus>) => void;
    host.getOperatorPublicSettingsStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    accepted = link.read().version;
    const pending = service.pushIfChanged(VM_ID);
    remotes = remotes.filter(({ id }) => id !== VM_ID);
    service.handleRegistrationsChanged();
    accepted = link.read().version;
    reply(reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID }));
    await pending;
    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
    expect(tunnel.read(true).publicVmStatuses).toEqual([]);
    expect(persisted.getOperatorVmBindings()).toEqual({});
  });

  it('ignores a delayed status from a replaced certificate', async () => {
    let reply!: (result: ReturnType<typeof reportedStatus>) => void;
    host.getOperatorPublicSettingsStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const pending = service.pushIfChanged(VM_ID);
    remotes[0].tlsFingerprint = 'B'.repeat(64);
    service.handleRegistrationsChanged();
    reply(reportedStatus({ ...EMPTY_STATUS, cloudInstanceId: INSTANCE_ID }));
    await pending;

    expect(link.read().members).toEqual([]);
    expect(persisted.getOperatorVmBindings()).toEqual({});
  });

  it('does not send an enabled snapshot if the tunnel lost acceptance during the VM status request', async () => {
    let reply!: (result: ReturnType<typeof reportedStatus>) => void;
    host.getOperatorPublicSettingsStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    accepted = link.read().version;
    const pending = service.pushIfChanged(VM_ID);
    accepted = null;
    reply(reportedStatus());
    await pending;

    expect(host.putOperatorPublicSettings).not.toHaveBeenCalled();
  });
});
