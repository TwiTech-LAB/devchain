import { Test, TestingModule } from '@nestjs/testing';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { LocalStorageService } from './local-storage.service';
import { DB_CONNECTION } from '../db/db.provider';
import { NotFoundError } from '../../../common/errors/error-types';
import { Guest, Project } from '../models/domain.models';
import { DEFAULT_PROJECT_WORKSPACE_ID } from '../db/schema';

describe('LocalStorageService - Guests', () => {
  let service: LocalStorageService;
  let mockDb: jest.Mocked<BetterSQLite3Database>;

  beforeEach(async () => {
    const mockChain = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
    };

    mockDb = {
      select: jest.fn().mockReturnValue(mockChain),
      insert: jest.fn().mockReturnValue(mockChain),
      update: jest.fn().mockReturnValue(mockChain),
      delete: jest.fn().mockReturnValue(mockChain),
    } as unknown as jest.Mocked<BetterSQLite3Database>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LocalStorageService,
        {
          provide: DB_CONNECTION,
          useValue: mockDb,
        },
      ],
    }).compile();

    service = module.get<LocalStorageService>(LocalStorageService);
  });

  describe('getGuest', () => {
    it('should return guest when found', async () => {
      const mockGuest: Guest = {
        id: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        description: null,
        tmuxSessionId: 'tmux-123',
        lastSeenAt: '2024-01-01T00:00:00Z',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };

      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([mockGuest]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getGuest('guest-1');
      expect(result).toEqual(mockGuest);
    });

    it('should throw NotFoundError when guest not found', async () => {
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      await expect(service.getGuest('nonexistent-id')).rejects.toThrow(NotFoundError);
    });
  });

  describe('getGuestByName', () => {
    it('should return guest when found by name (case-insensitive)', async () => {
      const mockGuest: Guest = {
        id: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        description: null,
        tmuxSessionId: 'tmux-123',
        lastSeenAt: '2024-01-01T00:00:00Z',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };

      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([mockGuest]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getGuestByName('project-1', 'testguest');
      expect(result).toEqual(mockGuest);
    });

    it('should return null when guest not found', async () => {
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getGuestByName('project-1', 'nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('getGuestByTmuxSessionId', () => {
    it('should return guest when found by tmux session', async () => {
      const mockGuest: Guest = {
        id: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        description: null,
        tmuxSessionId: 'tmux-123',
        lastSeenAt: '2024-01-01T00:00:00Z',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };

      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([mockGuest]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getGuestByTmuxSessionId('tmux-123');
      expect(result).toEqual(mockGuest);
    });

    it('should return null when tmux session not found', async () => {
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getGuestByTmuxSessionId('nonexistent-tmux');
      expect(result).toBeNull();
    });
  });

  describe('listGuests', () => {
    it('should return guests for a project', async () => {
      const mockGuests: Guest[] = [
        {
          id: 'guest-1',
          projectId: 'project-1',
          name: 'AlphaGuest',
          description: null,
          tmuxSessionId: 'tmux-1',
          lastSeenAt: '2024-01-01T00:00:00Z',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'guest-2',
          projectId: 'project-1',
          name: 'BetaGuest',
          description: null,
          tmuxSessionId: 'tmux-2',
          lastSeenAt: '2024-01-02T00:00:00Z',
          createdAt: '2024-01-02T00:00:00Z',
          updatedAt: '2024-01-02T00:00:00Z',
        },
      ];

      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            orderBy: jest.fn().mockResolvedValue(mockGuests),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.listGuests('project-1');
      expect(result).toEqual(mockGuests);
      expect(result.length).toBe(2);
    });
  });

  describe('listAllGuests', () => {
    it('should return all guests across projects', async () => {
      const mockGuests: Guest[] = [
        {
          id: 'guest-1',
          projectId: 'project-1',
          name: 'Guest1',
          description: null,
          tmuxSessionId: 'tmux-1',
          lastSeenAt: '2024-01-01T00:00:00Z',
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'guest-2',
          projectId: 'project-2',
          name: 'Guest2',
          description: null,
          tmuxSessionId: 'tmux-2',
          lastSeenAt: '2024-01-02T00:00:00Z',
          createdAt: '2024-01-02T00:00:00Z',
          updatedAt: '2024-01-02T00:00:00Z',
        },
      ];

      const selectChain = {
        from: jest.fn().mockReturnValue({
          orderBy: jest.fn().mockResolvedValue(mockGuests),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.listAllGuests();
      expect(result).toEqual(mockGuests);
    });
  });

  describe('updateGuestLastSeen', () => {
    it('should update lastSeenAt timestamp', async () => {
      const mockGuest: Guest = {
        id: 'guest-1',
        projectId: 'project-1',
        name: 'TestGuest',
        description: null,
        tmuxSessionId: 'tmux-123',
        lastSeenAt: '2024-01-01T00:00:00Z',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };

      const newLastSeen = '2024-01-02T12:00:00Z';

      // Mock getGuest
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([mockGuest]),
          }),
        }),
      };

      const updateChain = {
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue(undefined),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);
      mockDb.update = jest.fn().mockReturnValue(updateChain);

      const result = await service.updateGuestLastSeen('guest-1', newLastSeen);

      expect(result.lastSeenAt).toBe(newLastSeen);
      expect(result.id).toBe(mockGuest.id);
    });

    it('should throw NotFoundError when updating nonexistent guest', async () => {
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      await expect(
        service.updateGuestLastSeen('nonexistent-id', new Date().toISOString()),
      ).rejects.toThrow(NotFoundError);
    });
  });
});

describe('LocalStorageService - Project Path Lookups', () => {
  let service: LocalStorageService;
  let mockDb: jest.Mocked<BetterSQLite3Database>;

  beforeEach(async () => {
    const mockChain = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
    };

    mockDb = {
      select: jest.fn().mockReturnValue(mockChain),
    } as unknown as jest.Mocked<BetterSQLite3Database>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LocalStorageService,
        {
          provide: DB_CONNECTION,
          useValue: mockDb,
        },
      ],
    }).compile();

    service = module.get<LocalStorageService>(LocalStorageService);
  });

  describe('getProjectByRootPath', () => {
    it('should return project when exact rootPath matches', async () => {
      const mockProject: Project = {
        id: 'project-1',
        workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
        name: 'Test Project',
        description: null,
        rootPath: '/home/user/project',
        isTemplate: false,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      };

      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([mockProject]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getProjectByRootPath('/home/user/project');
      expect(result).toMatchObject({
        id: mockProject.id,
        name: mockProject.name,
        rootPath: mockProject.rootPath,
      });
    });

    it('should return null when no project matches', async () => {
      const selectChain = {
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValue(selectChain);

      const result = await service.getProjectByRootPath('/nonexistent/path');
      expect(result).toBeNull();
    });
  });

  describe('findProjectContainingPath', () => {
    it.each([
      {
        label: 'should find project containing the given path',
        projects: [
          {
            id: 'project-1',
            workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
            name: 'Root Project',
            description: null,
            rootPath: '/home/user/projects/app',
            isTemplate: false,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        path: '/home/user/projects/app/src/components',
        expected: 'project-1',
      },
      {
        label: 'should return most specific match (longest rootPath)',
        projects: [
          {
            id: 'project-parent',
            workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
            name: 'Parent Project',
            description: null,
            rootPath: '/home/user/projects',
            isTemplate: false,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
          {
            id: 'project-child',
            workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
            name: 'Child Project',
            description: null,
            rootPath: '/home/user/projects/app',
            isTemplate: false,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        path: '/home/user/projects/app/src/index.ts',
        expected: 'project-child',
      },
      {
        label: 'should return null when no project contains the path',
        projects: [
          {
            id: 'project-1',
            workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
            name: 'Other Project',
            description: null,
            rootPath: '/home/user/other',
            isTemplate: false,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        path: '/home/user/different/path',
        expected: null,
      },
      {
        label: 'should return exact match when path equals rootPath',
        projects: [
          {
            id: 'project-1',
            workspaceId: DEFAULT_PROJECT_WORKSPACE_ID,
            name: 'Exact Match Project',
            description: null,
            rootPath: '/home/user/project',
            isTemplate: false,
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        path: '/home/user/project',
        expected: 'project-1',
      },
    ])('$label', async ({ projects: mockProjects, path, expected }) => {
      // First call returns projects, second call returns empty (pagination done)
      const selectChain1 = {
        from: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            offset: jest.fn().mockResolvedValue(mockProjects),
          }),
        }),
      };

      const selectChain2 = {
        from: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            offset: jest.fn().mockResolvedValue([]),
          }),
        }),
      };

      mockDb.select = jest.fn().mockReturnValueOnce(selectChain1).mockReturnValueOnce(selectChain2);

      const result = await service.findProjectContainingPath(path);
      expect(result?.id ?? null).toBe(expected);
    });
  });
});
