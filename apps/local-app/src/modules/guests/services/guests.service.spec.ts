import { GuestsService } from './guests.service';
import { StorageService } from '../../storage/interfaces/storage.interface';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { EventsService } from '../../events/services/events.service';
import { ValidationError, ConflictError } from '../../../common/errors/error-types';
import { GUEST_SANDBOX_PROJECT_NAME, GUEST_SANDBOX_ROOT_PATH } from '../constants';
import type { Guest } from '../../storage/models/domain.models';
import { createMockProject } from '../../../../test/factories';

describe('GuestsService', () => {
  let guestsService: GuestsService;
  let mockStorage: jest.Mocked<
    Pick<
      StorageService,
      | 'getProjectByRootPath'
      | 'findProjectContainingPath'
      | 'createProject'
      | 'deleteProject'
      | 'createGuest'
      | 'getGuest'
      | 'getGuestByName'
      | 'getGuestByTmuxSessionId'
      | 'getGuestRegistration'
      | 'listGuests'
      | 'listAllGuests'
      | 'deleteGuest'
      | 'updateGuestLastSeen'
      | 'hasAgentName'
    >
  >;
  let mockTerminalIO: jest.Mocked<
    Pick<TerminalIOService, 'getGuestSessionIdentity' | 'getSessionCwd'>
  >;
  let mockEventsService: jest.Mocked<Pick<EventsService, 'publish'>>;

  beforeEach(() => {
    mockStorage = {
      getProjectByRootPath: jest.fn(),
      findProjectContainingPath: jest.fn(),
      createProject: jest.fn(),
      deleteProject: jest.fn(),
      createGuest: jest.fn(),
      getGuest: jest.fn(),
      getGuestByName: jest.fn(),
      getGuestByTmuxSessionId: jest.fn(),
      getGuestRegistration: jest.fn(),
      listGuests: jest.fn(),
      listAllGuests: jest.fn(),
      deleteGuest: jest.fn(),
      updateGuestLastSeen: jest.fn(),
      hasAgentName: jest.fn(),
    };

    mockTerminalIO = {
      getGuestSessionIdentity: jest.fn(),
      getSessionCwd: jest.fn(),
    };

    mockEventsService = {
      publish: jest.fn(),
    };

    guestsService = new GuestsService(
      mockStorage as unknown as StorageService,
      mockTerminalIO as unknown as TerminalIOService,
      mockEventsService as unknown as EventsService,
    );
  });

  describe('onModuleInit', () => {
    it('should do nothing (startup is coordinated by GuestHealthService)', async () => {
      await expect(guestsService.onModuleInit()).resolves.not.toThrow();
      // Verify no cleanup calls are made from onModuleInit
      expect(mockStorage.getProjectByRootPath).not.toHaveBeenCalled();
      expect(mockStorage.deleteProject).not.toHaveBeenCalled();
    });
  });

  describe('initializeAndCleanup', () => {
    it('should clean up sandbox project from previous run', async () => {
      const mockSandbox = createMockProject({ id: 'sandbox-id', name: GUEST_SANDBOX_PROJECT_NAME });
      mockStorage.getProjectByRootPath!.mockResolvedValueOnce(mockSandbox);
      mockStorage.deleteProject!.mockResolvedValueOnce(undefined);

      await guestsService.initializeAndCleanup();

      expect(mockStorage.getProjectByRootPath).toHaveBeenCalledWith(GUEST_SANDBOX_ROOT_PATH);
      expect(mockStorage.deleteProject).toHaveBeenCalledWith('sandbox-id');
    });

    it('should not throw if no sandbox exists', async () => {
      mockStorage.getProjectByRootPath!.mockResolvedValueOnce(null);

      await expect(guestsService.initializeAndCleanup()).resolves.not.toThrow();
      expect(mockStorage.deleteProject).not.toHaveBeenCalled();
    });
  });

  describe('getOrCreateSandboxProject', () => {
    it('should return existing sandbox if it exists', async () => {
      const mockSandbox = createMockProject({ id: 'sandbox-id', name: GUEST_SANDBOX_PROJECT_NAME });
      mockStorage.getProjectByRootPath!.mockResolvedValueOnce(mockSandbox);

      const result = await guestsService.getOrCreateSandboxProject();

      expect(result).toEqual({ id: 'sandbox-id', name: GUEST_SANDBOX_PROJECT_NAME });
      expect(mockStorage.createProject).not.toHaveBeenCalled();
    });

    it('should create sandbox if it does not exist', async () => {
      const newSandbox = createMockProject({
        id: 'new-sandbox-id',
        name: GUEST_SANDBOX_PROJECT_NAME,
        rootPath: GUEST_SANDBOX_ROOT_PATH,
      });
      mockStorage.getProjectByRootPath!.mockResolvedValueOnce(null);
      mockStorage.createProject!.mockResolvedValueOnce(newSandbox);

      const result = await guestsService.getOrCreateSandboxProject();

      expect(result).toEqual({ id: 'new-sandbox-id', name: GUEST_SANDBOX_PROJECT_NAME });
      expect(mockStorage.createProject).toHaveBeenCalledWith({
        name: GUEST_SANDBOX_PROJECT_NAME,
        description: expect.any(String),
        rootPath: GUEST_SANDBOX_ROOT_PATH,
        isTemplate: false,
      });
    });
  });

  describe('register', () => {
    const mockRegisterDto = {
      name: 'TestGuest',
      tmuxSessionId: 'tmux-session-123',
    };

    const mockProject = createMockProject({
      id: 'project-1',
      rootPath: '/home/user/project',
    });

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

    it('should successfully register a guest with matching project', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(null);
      mockTerminalIO.getSessionCwd!.mockResolvedValueOnce('/home/user/project/src');
      mockStorage.findProjectContainingPath!.mockResolvedValueOnce(mockProject);
      mockStorage.hasAgentName!.mockResolvedValueOnce(false);
      mockStorage.getGuestByName!.mockResolvedValueOnce(null);
      mockStorage.createGuest!.mockResolvedValueOnce(mockGuest);
      mockEventsService.publish.mockResolvedValueOnce('event-id');

      const result = await guestsService.register({
        ...mockRegisterDto,
        sessionIdentity: '456 $8 1999999999',
      } as typeof mockRegisterDto);

      expect(mockStorage.createGuest).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: mockProject.id,
          tmuxSessionId: mockRegisterDto.tmuxSessionId,
        }),
        '123 $0 1700000000',
        undefined,
      );
      expect(mockTerminalIO.getSessionCwd).toHaveBeenCalledWith(
        { name: mockRegisterDto.tmuxSessionId },
        '123 $0 1700000000',
      );
      expect(result).toEqual({
        guestId: 'guest-1',
        projectId: 'project-1',
        projectName: mockProject.name,
        isSandbox: false,
      });
      expect(mockEventsService.publish).toHaveBeenCalledWith('guest.registered', {
        guestId: mockGuest.id,
        projectId: mockGuest.projectId,
        name: mockGuest.name,
        tmuxSessionId: mockGuest.tmuxSessionId,
        isSandbox: false,
      });
    });

    it('refuses a session replaced during project discovery before creating either record', async () => {
      mockTerminalIO.getGuestSessionIdentity
        .mockResolvedValueOnce('123 $0 1700000000')
        .mockResolvedValueOnce('124 $0 1700000000');
      mockTerminalIO.getSessionCwd.mockResolvedValueOnce('/tmp/project');
      mockStorage.findProjectContainingPath.mockResolvedValueOnce(mockProject);
      await expect(guestsService.register(mockRegisterDto)).rejects.toBeInstanceOf(ValidationError);
      expect(mockStorage.createGuest).not.toHaveBeenCalled();
      expect(mockEventsService.publish).not.toHaveBeenCalled();
    });

    it('should register guest with sandbox when no matching project', async () => {
      const mockSandbox = createMockProject({ id: 'sandbox-id', name: GUEST_SANDBOX_PROJECT_NAME });

      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(null);
      mockTerminalIO.getSessionCwd!.mockResolvedValueOnce('/tmp/random');
      mockStorage.findProjectContainingPath!.mockResolvedValueOnce(null);
      mockStorage.getProjectByRootPath!.mockResolvedValueOnce(null);
      mockStorage.createProject!.mockResolvedValueOnce(mockSandbox);
      mockStorage.hasAgentName!.mockResolvedValueOnce(false);
      mockStorage.getGuestByName!.mockResolvedValueOnce(null);
      mockStorage.createGuest!.mockResolvedValueOnce({ ...mockGuest, projectId: 'sandbox-id' });
      mockEventsService.publish.mockResolvedValueOnce('event-id');

      const result = await guestsService.register(mockRegisterDto);

      expect(result.isSandbox).toBe(true);
      expect(result.projectName).toBe(GUEST_SANDBOX_PROJECT_NAME);
    });

    it('should throw ValidationError if tmux session does not exist', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockRejectedValueOnce(new Error('missing'));

      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow(ValidationError);
    });

    it('should throw ConflictError if tmux session already registered', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(mockGuest);
      mockStorage.getGuestRegistration.mockResolvedValue({
        guest: mockGuest,
        sessionIdentity: '123 $0 1700000000',
        revision: 'original',
      });

      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow(ConflictError);
    });

    it.each(['123 $1 1700000000', null])(
      'replaces only the old guest after a committed explicit registration (%#)',
      async (sessionIdentity) => {
        const snapshot = { guest: mockGuest, sessionIdentity, revision: 'old' };
        const fresh = { ...mockGuest, id: 'fresh' };
        const monitor = { startMonitoring: jest.fn(), stopMonitoring: jest.fn() };
        guestsService.setHealthServiceRef(monitor);
        mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
        mockTerminalIO.getSessionCwd.mockResolvedValue('/tmp/project');
        mockStorage.getGuestByTmuxSessionId.mockResolvedValue(mockGuest);
        mockStorage.getGuestRegistration.mockResolvedValue(snapshot);
        mockStorage.findProjectContainingPath.mockResolvedValue(mockProject);
        mockStorage.getGuestByName.mockResolvedValue(mockGuest);
        mockStorage.createGuest
          .mockRejectedValueOnce(new Error('blocked'))
          .mockResolvedValueOnce(fresh);
        await expect(guestsService.register(mockRegisterDto)).rejects.toThrow('blocked');
        expect(monitor.stopMonitoring).not.toHaveBeenCalled();
        expect(monitor.startMonitoring).not.toHaveBeenCalled();
        expect(mockEventsService.publish).not.toHaveBeenCalled();
        mockEventsService.publish.mockRejectedValueOnce(new Error('unregister event failed'));
        await expect(guestsService.register(mockRegisterDto)).resolves.toMatchObject({
          guestId: fresh.id,
        });
        expect(mockStorage.createGuest).toHaveBeenLastCalledWith(
          expect.objectContaining({ name: mockGuest.name }),
          '123 $0 1700000000',
          snapshot,
        );
        expect(monitor.stopMonitoring).toHaveBeenCalledWith(mockGuest.id);
        expect(monitor.startMonitoring).toHaveBeenCalledWith(fresh);
        expect(mockEventsService.publish.mock.calls.map(([event]) => event)).toEqual([
          'guest.unregistered',
          'guest.registered',
        ]);
      },
    );

    it.each(['agent', 'another guest'])(
      'keeps a conflicting %s when replacing a stale registration',
      async (conflict) => {
        mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('124 $0 1700000000');
        mockTerminalIO.getSessionCwd.mockResolvedValue('/tmp/project');
        mockStorage.findProjectContainingPath.mockResolvedValue(mockProject);
        mockStorage.getGuestByTmuxSessionId.mockResolvedValue(mockGuest);
        mockStorage.getGuestRegistration.mockResolvedValue({
          guest: mockGuest,
          sessionIdentity: '123 $0 1700000000',
          revision: 'old',
        });
        mockStorage.hasAgentName.mockResolvedValue(conflict === 'agent');
        mockStorage.getGuestByName.mockResolvedValue({
          ...mockGuest,
          id: 'sibling',
          tmuxSessionId: 'sibling',
        });
        await expect(guestsService.register(mockRegisterDto)).rejects.toBeInstanceOf(ConflictError);
        expect(mockStorage.createGuest).not.toHaveBeenCalled();
        expect(mockEventsService.publish).not.toHaveBeenCalled();
      },
    );

    it('never treats a failed association read as unbound history', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId.mockResolvedValue(mockGuest);
      mockStorage.getGuestRegistration.mockRejectedValue(new Error('unavailable'));
      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow();
      expect(mockStorage.createGuest).not.toHaveBeenCalled();
      expect(mockEventsService.publish).not.toHaveBeenCalled();
    });

    it('should throw ValidationError if cannot get tmux cwd', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(null);
      mockTerminalIO.getSessionCwd!.mockResolvedValueOnce(null);

      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow(ValidationError);
    });

    it('should throw ConflictError if name already used by agent', async () => {
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(null);
      mockTerminalIO.getSessionCwd!.mockResolvedValueOnce('/home/user/project/src');
      mockStorage.findProjectContainingPath!.mockResolvedValueOnce(mockProject);
      mockStorage.hasAgentName!.mockResolvedValueOnce(true);

      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow(ConflictError);
    });

    it('should throw ConflictError if name already used by guest', async () => {
      const existingGuest: Partial<Guest> = { id: 'existing-guest', name: 'TestGuest' };
      mockTerminalIO.getGuestSessionIdentity.mockResolvedValue('123 $0 1700000000');
      mockStorage.getGuestByTmuxSessionId!.mockResolvedValueOnce(null);
      mockTerminalIO.getSessionCwd!.mockResolvedValueOnce('/home/user/project/src');
      mockStorage.findProjectContainingPath!.mockResolvedValueOnce(mockProject);
      mockStorage.hasAgentName!.mockResolvedValueOnce(false);
      mockStorage.getGuestByName!.mockResolvedValueOnce(existingGuest as Guest);

      await expect(guestsService.register(mockRegisterDto)).rejects.toThrow(ConflictError);
    });
  });
});
