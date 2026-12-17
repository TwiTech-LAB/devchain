import { GuestHealthService } from './guest-health.service';
import { GuestsService } from './guests.service';
import { StorageService } from '../../storage/interfaces/storage.interface';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { EventsService } from '../../events/services/events.service';
import { Guest } from '../../storage/models/domain.models';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

// Mock timers
jest.useFakeTimers();

describe('GuestHealthService', () => {
  let healthService: GuestHealthService;
  let gate: ProjectWriteGate;
  let mockStorage: jest.Mocked<
    Pick<StorageService, 'listAllGuests' | 'getGuestRegistration' | 'applyGuestHealth'>
  >;
  let mockTerminalIO: jest.Mocked<Pick<TerminalIOService, 'probeGuestSession'>>;
  let mockEventsService: jest.Mocked<Pick<EventsService, 'publish'>>;
  let mockGuestsService: jest.Mocked<
    Pick<GuestsService, 'setHealthServiceRef' | 'initializeAndCleanup'>
  >;

  const mockGuest: Guest = {
    id: 'guest-1',
    projectId: 'project-1',
    name: 'TestGuest',
    description: null,
    tmuxSessionId: 'tmux-session-123',
    lastSeenAt: '2024-01-01T00:00:00Z',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };

  const sessionIdentity = '100 $0 1700000000';
  const registration = { guest: mockGuest, sessionIdentity, revision: 'initial' };
  const live = { kind: 'present' as const, sessionIdentity };
  const absent = { kind: 'absent' as const };
  beforeEach(() => {
    gate = new ProjectWriteGate();
    mockStorage = {
      listAllGuests: jest.fn().mockResolvedValue([]),
      getGuestRegistration: jest.fn().mockResolvedValue(registration),
      applyGuestHealth: jest.fn().mockResolvedValue(true),
    };

    mockTerminalIO = {
      probeGuestSession: jest.fn(),
    };

    mockEventsService = {
      publish: jest.fn(),
    };

    mockGuestsService = {
      setHealthServiceRef: jest.fn(),
      initializeAndCleanup: jest.fn(),
    };

    healthService = new GuestHealthService(
      mockStorage as unknown as StorageService,
      mockTerminalIO as unknown as TerminalIOService,
      mockEventsService as unknown as EventsService,
      mockGuestsService as unknown as GuestsService,
      gate,
    );
  });

  afterEach(() => {
    healthService.onModuleDestroy();
    jest.clearAllTimers();
    jest.clearAllMocks();
  });

  async function markRemoteOwned(): Promise<void> {
    gate.bindStorage({
      listRemoteProjectBindings: jest
        .fn()
        .mockResolvedValue([
          { projectId: mockGuest.projectId, remoteId: 'remote-1', state: 'remote' },
        ]),
      getRemote: jest.fn().mockResolvedValue({ id: 'remote-1', name: 'VM' }),
      listFrozenProjects: jest.fn().mockResolvedValue([]),
    });
    await gate.onModuleInit();
    expect(gate.getRemoteOwner(mockGuest.projectId)?.state).toBe('remote');
  }

  it('defers remote-owned startup guests and probes them once the project is writable', async () => {
    await markRemoteOwned();
    mockStorage.listAllGuests.mockResolvedValue([mockGuest]);
    mockTerminalIO.probeGuestSession.mockResolvedValue(absent);

    await healthService.onModuleInit();
    await jest.advanceTimersByTimeAsync(30000);

    expect(mockTerminalIO.probeGuestSession).not.toHaveBeenCalled();
    expect(mockStorage.applyGuestHealth).not.toHaveBeenCalled();
    expect(mockEventsService.publish).not.toHaveBeenCalled();

    gate.bindStorage({
      listRemoteProjectBindings: jest.fn().mockResolvedValue([]),
      getRemote: jest.fn(),
      listFrozenProjects: jest.fn().mockResolvedValue([]),
    });
    await gate.refresh();
    await jest.advanceTimersByTimeAsync(30000);

    expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledWith({
      name: mockGuest.tmuxSessionId,
    });
    expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'retire');
  });

  it('skips an interval after its guest project becomes remote-owned', async () => {
    healthService.startMonitoring(mockGuest);
    await markRemoteOwned();

    await jest.advanceTimersByTimeAsync(30000);

    expect(mockTerminalIO.probeGuestSession).not.toHaveBeenCalled();
    expect(mockStorage.applyGuestHealth).not.toHaveBeenCalled();
    expect(mockEventsService.publish).not.toHaveBeenCalled();
  });

  it('skips death handling when ownership changes during the terminal probe', async () => {
    healthService.startMonitoring(mockGuest);
    mockTerminalIO.probeGuestSession.mockImplementationOnce(async () => {
      await markRemoteOwned();
      return absent;
    });

    await jest.advanceTimersByTimeAsync(30000);

    expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledTimes(1);
    expect(mockStorage.applyGuestHealth).not.toHaveBeenCalled();
    expect(mockEventsService.publish).not.toHaveBeenCalled();
  });

  describe('onModuleInit', () => {
    it('should register with GuestsService', async () => {
      mockStorage.listAllGuests!.mockResolvedValueOnce([]);

      await healthService.onModuleInit();

      expect(mockGuestsService.setHealthServiceRef).toHaveBeenCalledWith(healthService);
    });

    it('should call initializeAndCleanup before resuming monitoring', async () => {
      mockStorage.listAllGuests!.mockResolvedValueOnce([]);

      await healthService.onModuleInit();

      expect(mockGuestsService.initializeAndCleanup).toHaveBeenCalled();
      // Verify order: setHealthServiceRef first, then initializeAndCleanup
      const setRefOrder = mockGuestsService.setHealthServiceRef!.mock.invocationCallOrder[0];
      const cleanupOrder = mockGuestsService.initializeAndCleanup!.mock.invocationCallOrder[0];
      expect(setRefOrder).toBeLessThan(cleanupOrder);
    });

    it('should resume monitoring for existing guests with alive sessions', async () => {
      mockStorage.listAllGuests!.mockResolvedValueOnce([mockGuest]);
      mockTerminalIO.probeGuestSession.mockResolvedValue(live);

      await healthService.onModuleInit();
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'refresh');
      mockTerminalIO.probeGuestSession.mockClear();
      mockStorage.applyGuestHealth.mockClear();
      await jest.advanceTimersByTimeAsync(30000);

      expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledTimes(1);
      expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledWith({ name: 'tmux-session-123' });
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'refresh');
    });

    it('should clean up guests with dead sessions on startup', async () => {
      mockStorage.listAllGuests!.mockResolvedValueOnce([mockGuest]);
      mockTerminalIO.probeGuestSession.mockResolvedValueOnce(absent);
      mockEventsService.publish.mockResolvedValueOnce('event-id');

      await healthService.onModuleInit();

      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'retire');
      expect(mockEventsService.publish).toHaveBeenCalledWith('guest.unregistered', {
        guestId: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        tmuxSessionId: 'tmux-session-123',
        reason: 'tmux_session_died',
      });
    });
  });

  describe('onModuleDestroy', () => {
    it('should clear all health check intervals', async () => {
      // Start monitoring for a guest
      mockTerminalIO.probeGuestSession.mockResolvedValue(live);
      healthService.startMonitoring(mockGuest);

      // Destroy module
      healthService.onModuleDestroy();

      // Verify interval was cleared by checking that advancing timers does nothing
      jest.advanceTimersByTime(60000);
      expect(mockTerminalIO.probeGuestSession).not.toHaveBeenCalled();
    });
  });

  describe('startMonitoring', () => {
    it('should stop existing monitoring before starting new one', async () => {
      mockTerminalIO.probeGuestSession.mockResolvedValue(live);
      healthService.startMonitoring(mockGuest);
      healthService.startMonitoring(mockGuest);

      await jest.advanceTimersByTimeAsync(30000);
      expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledTimes(1);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledTimes(1);
      healthService.onModuleDestroy();
    });
  });

  describe('stopMonitoring', () => {
    it('should stop health checks for a guest', () => {
      healthService.startMonitoring(mockGuest);
      healthService.stopMonitoring('guest-1');

      // Verify interval was cleared
      jest.advanceTimersByTime(60000);
      expect(mockTerminalIO.probeGuestSession).not.toHaveBeenCalled();
    });
  });

  describe('health check behavior', () => {
    it('isolates unavailable registration reads at startup and retries on a later tick', async () => {
      const sibling = { ...mockGuest, id: 'sibling', tmuxSessionId: 'other' };
      mockStorage.listAllGuests.mockResolvedValue([mockGuest, sibling]);
      mockStorage.getGuestRegistration
        .mockRejectedValueOnce(new Error('sensitive'))
        .mockResolvedValueOnce({ ...registration, guest: sibling });
      mockTerminalIO.probeGuestSession.mockResolvedValue(live);
      await healthService.onModuleInit();
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledTimes(1);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(
        { ...registration, guest: sibling },
        'refresh',
      );
      await jest.advanceTimersByTimeAsync(30000);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'refresh');
    });

    it('keeps unbound and transient probes under observation without refreshing them', async () => {
      healthService.startMonitoring(mockGuest);
      mockStorage.getGuestRegistration.mockResolvedValueOnce({
        ...registration,
        sessionIdentity: null,
      });
      mockTerminalIO.probeGuestSession
        .mockResolvedValueOnce(live)
        .mockResolvedValueOnce({ kind: 'unavailable' })
        .mockResolvedValue(live);
      await jest.advanceTimersByTimeAsync(60000);
      expect(mockStorage.applyGuestHealth).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(30000);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledTimes(1);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'refresh');
    });

    it('retries failed cleanup and stops after one committed retirement even if publication fails', async () => {
      mockStorage.listAllGuests.mockResolvedValue([mockGuest]);
      mockTerminalIO.probeGuestSession.mockResolvedValue({
        ...live,
        sessionIdentity: '101 $0 1700000000',
      });
      mockStorage.applyGuestHealth
        .mockRejectedValueOnce(new Error('locked'))
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      mockEventsService.publish.mockRejectedValueOnce(new Error('event failure'));
      await healthService.onModuleInit();
      await jest.advanceTimersByTimeAsync(30000);
      expect(mockEventsService.publish).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(90000);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledTimes(3);
      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'retire');
      expect(mockEventsService.publish).toHaveBeenCalledTimes(1);
    });

    it('drops a delayed observation after the original monitor is superseded', async () => {
      let finish!: (result: typeof absent) => void;
      mockTerminalIO.probeGuestSession.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      healthService.startMonitoring(mockGuest);
      await jest.advanceTimersByTimeAsync(60000);
      expect(mockTerminalIO.probeGuestSession).toHaveBeenCalledTimes(1);
      healthService.stopMonitoring(mockGuest.id);
      finish(absent);
      await jest.advanceTimersByTimeAsync(10);
      expect(mockStorage.applyGuestHealth).not.toHaveBeenCalled();
      expect(mockEventsService.publish).not.toHaveBeenCalled();
    });
    it('should update lastSeen when tmux session is alive', async () => {
      mockTerminalIO.probeGuestSession.mockResolvedValue(live);

      healthService.startMonitoring(mockGuest);

      // Advance time to trigger health check
      await jest.advanceTimersByTimeAsync(30000);

      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'refresh');
    });

    it('should clean up guest when tmux session dies', async () => {
      mockTerminalIO.probeGuestSession.mockResolvedValueOnce(absent);
      mockEventsService.publish.mockResolvedValueOnce('event-id');

      healthService.startMonitoring(mockGuest);

      // Advance time to trigger health check
      await jest.advanceTimersByTimeAsync(30000);

      await Promise.resolve();

      expect(mockStorage.applyGuestHealth).toHaveBeenCalledWith(registration, 'retire');
      expect(mockEventsService.publish).toHaveBeenCalledWith('guest.unregistered', {
        guestId: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        tmuxSessionId: 'tmux-session-123',
        reason: 'tmux_session_died',
      });
    });
  });
});
