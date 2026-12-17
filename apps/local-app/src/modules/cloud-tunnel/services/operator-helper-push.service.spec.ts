import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { EgressQueueService } from '../../cloud/services/egress-queue.service';
import { EventMapperService, type IngestPayload } from '../../cloud/services/event-mapper.service';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import { ProjectEgressConfigService } from '../../cloud/services/project-egress-config.service';
import { E2eeDeviceStoreService } from '../../e2ee/services/e2ee-device-store.service';
import { PairedDeviceWorkspaceAccessService } from '../../e2ee/services/paired-device-workspace-access.service';
import type { PendingOperatorHelper } from '../../events/catalog/operator.helper';
import { EventLogService } from '../../events/services/event-log.service';
import { EventsService } from '../../events/services/events.service';
import { OperatorHelperService } from '../../operator-mcp/operator-helper.service';
import { HostHelperService } from '../../remotes/host/host-helper.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import { NATIVE_PUSH_GRACE_MS } from './native-push-gate';
import { OperatorHelperPushService } from './operator-helper-push.service';
import { TunnelClientService } from './tunnel-client.service';

const REQUEST: PendingOperatorHelper = {
  pendingId: '11111111-1111-4111-8111-111111111111',
  kid: 'a'.repeat(32),
  publicKey: Buffer.alloc(32, 123).toString('base64url'),
  label: 'Build machine',
  clientIp: '192.0.2.1',
  safetyCode: '12345 67890',
  createdAt: 0,
  expiresAt: 60_000,
};
const ROUTE_VERIFIED = 'U'.repeat(43);
const ROUTE_GRANTED = 'V'.repeat(43);

// A Nest testing module exercises hint delivery, recipient selection, and the wire payload
// without booting the app or using a cloud session or a remote device.
describe('OperatorHelperPushService', () => {
  const enqueue = jest.fn<void, [IngestPayload]>();
  const getStatus = jest.fn();
  const listPending = jest.fn();
  const getSnapshot = jest.fn();
  const isClaimedHost = jest.fn();
  const getInstanceId = jest.fn();
  const querySseLiveness = jest.fn();
  const listDevices = jest.fn();
  let module: TestingModule | undefined;
  let events: EventsService;

  beforeEach(async () => {
    jest.useFakeTimers({ now: 0 });
    enqueue.mockReset();
    getStatus.mockReset().mockReturnValue({ connected: true, userId: 'user-1' });
    listPending.mockReset().mockReturnValue([REQUEST]);
    getSnapshot.mockReset().mockResolvedValue({
      multiWorkspaceMode: false,
      failClosedPending: false,
    });
    isClaimedHost.mockReset().mockReturnValue(false);
    getInstanceId.mockReset().mockReturnValue('home-1');
    querySseLiveness.mockReset().mockResolvedValue({ live: true, lastSeenAt: 0 });
    listDevices.mockReset().mockReturnValue([
      { trust: 'verified', notificationRoutingKid: ROUTE_VERIFIED },
      { trust: 'verified', canApproveHelpers: true, notificationRoutingKid: ROUTE_GRANTED },
      { trust: 'verified', canApproveHelpers: true, notificationRoutingKid: ROUTE_GRANTED },
      { trust: 'verified', canApproveHelpers: true },
      { trust: 'unverified', canApproveHelpers: true, notificationRoutingKid: 'unverified-route' },
      { trust: 'revoked', notificationRoutingKid: 'revoked-route' },
    ]);

    module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot({ wildcard: true, delimiter: '.' })],
      providers: [
        OperatorHelperPushService,
        EventMapperService,
        NotificationRecipientResolverService,
        EventsService,
        { provide: EventLogService, useValue: {} },
        { provide: STORAGE_SERVICE, useValue: {} },
        { provide: PairedDeviceWorkspaceAccessService, useValue: {} },
        { provide: E2eeDeviceStoreService, useValue: { list: listDevices } },
        { provide: EgressQueueService, useValue: { enqueue } },
        { provide: CloudSessionManagerService, useValue: { getStatus } },
        { provide: OperatorHelperService, useValue: { listPending } },
        { provide: HostHelperService, useValue: { isClaimedHost } },
        { provide: WorkspaceModeCoordinatorService, useValue: { getSnapshot } },
        { provide: TunnelClientService, useValue: { getInstanceId, querySseLiveness } },
        {
          provide: ProjectEgressConfigService,
          useValue: { isEnabled: () => false, hasAnyEnabled: () => false },
        },
      ],
    }).compile();
    await module.init();
    events = module.get(EventsService);
  });

  afterEach(async () => {
    await module?.close();
    module = undefined;
    jest.useRealTimers();
  });

  async function publish(request = REQUEST): Promise<void> {
    events.publishHint('operator.helper.pending', request);
    await jest.advanceTimersByTimeAsync(0);
  }

  it('sends one content-free push after 12 seconds with all project forwarding off', async () => {
    await publish();
    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS - 1);
    expect(enqueue).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [notice] = enqueue.mock.calls[0];
    expect(notice).toEqual({
      source: 'workflow',
      sourceEventId: expect.stringMatching(
        /^operator\.helper:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
      ),
      sourceEventType: 'operator.helper.pending',
      forwardingUserId: 'user-1',
      recipientMode: 'self',
      recipientHints: [],
      recipientDeviceKids: [ROUTE_VERIFIED, ROUTE_GRANTED],
      occurredAt: new Date(NATIVE_PUSH_GRACE_MS).toISOString(),
      payload: { instanceId: 'home-1' },
      projectId: null,
      orgId: null,
    });
    const serialized = JSON.stringify(notice);
    expect(serialized).not.toMatch(/"(kid|publicKey|label|clientIp|safetyCode|pendingId)"/);
    for (const value of [
      REQUEST.kid,
      REQUEST.publicKey,
      REQUEST.label,
      REQUEST.clientIp,
      REQUEST.safetyCode,
      REQUEST.pendingId,
    ]) {
      expect(serialized).not.toContain(value);
    }
    expect(notice.sourceEventId).not.toContain(REQUEST.pendingId);
    expect(querySseLiveness).not.toHaveBeenCalled();
  });

  it('gives two pending requests distinct notification IDs', async () => {
    const other = { ...REQUEST, pendingId: '22222222-2222-4222-8222-222222222222' };
    listPending.mockReturnValue([REQUEST, other]);
    await publish();
    await publish(other);

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);
    const sourceEventIds = enqueue.mock.calls.map(([notice]) => notice.sourceEventId);
    expect(sourceEventIds).toHaveLength(2);
    expect(new Set(sourceEventIds).size).toBe(2);
  });

  it.each([
    ['switching to multi-workspace mode', { multiWorkspaceMode: true, failClosedPending: false }],
    ['enabling multi-workspace mode', { multiWorkspaceMode: false, failClosedPending: true }],
  ])('uses the single send-time mode snapshot when %s', async (_label, mode) => {
    await publish();
    getSnapshot.mockResolvedValue(mode);

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ recipientDeviceKids: [ROUTE_GRANTED] }),
    );
  });

  it('skips a request that leaves the pending list during the wait', async () => {
    await publish();
    listPending.mockReturnValue([]);

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('sends nothing when no phone has helper authority', async () => {
    listDevices.mockReturnValue([
      { trust: 'unverified', notificationRoutingKid: 'unverified-route' },
    ]);
    await publish();

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('sends nothing when the workspace mode read fails', async () => {
    getSnapshot.mockRejectedValue(new Error('Mode unavailable'));
    await publish();

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('sends nothing if the cloud session was disconnected at intake', async () => {
    getStatus.mockReturnValue({ connected: false });
    await publish();
    getStatus.mockReturnValue({ connected: true, userId: 'user-1' });

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('sends nothing if the machine was a claimed VM at intake', async () => {
    isClaimedHost.mockReturnValue(true);
    await publish();
    isClaimedHost.mockReturnValue(false);

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([{ connected: false }, { connected: true, userId: 'other-user' }])(
    'drops a pending notification if the cloud session becomes %j',
    async (status) => {
      await publish();
      getStatus.mockReturnValue(status);

      await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('omits the instance ID key before the tunnel knows it', async () => {
    getInstanceId.mockReturnValue(null);
    await publish();

    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0].payload).toEqual({});
  });

  it('clears scheduled notifications on module destroy', async () => {
    await publish();
    expect(jest.getTimerCount()).toBe(1);

    await module?.close();
    module = undefined;

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(NATIVE_PUSH_GRACE_MS);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
