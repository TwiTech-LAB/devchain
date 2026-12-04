import { Test, TestingModule } from '@nestjs/testing';
import { LocalStorageService } from './local-storage.service';
import { DB_CONNECTION } from '../db/db.provider';
import { ValidationError } from '../../../common/errors/error-types';

describe('LocalStorageService — profile prompt assignments', () => {
  let service: LocalStorageService;
  let db: {
    select: jest.Mock;
    insert: jest.Mock;
    delete: jest.Mock;
    update: jest.Mock;
    transaction: jest.Mock;
    exec: jest.Mock;
  };

  beforeEach(async () => {
    const chain = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      run: jest.fn(),
    };

    db = {
      select: jest.fn().mockReturnValue(chain),
      insert: jest.fn().mockReturnValue(chain),
      delete: jest.fn().mockReturnValue(chain),
      update: jest.fn().mockReturnValue(chain),
      transaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) => {
        await fn(db);
      }),
      exec: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [LocalStorageService, { provide: DB_CONNECTION, useValue: db }],
    }).compile();

    service = module.get(LocalStorageService);
  });

  function mockProfileAndPrompts(
    profileProjectId: string,
    promptRows: Array<{ id: string; projectId: string }>,
  ): void {
    db.select.mockImplementation((selection?: Record<string, unknown>) => ({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue(
          selection && 'id' in selection
            ? { all: jest.fn().mockReturnValue(promptRows) }
            : {
                limit: jest.fn().mockReturnValue({
                  get: jest.fn().mockReturnValue({ projectId: profileProjectId }),
                }),
              },
        ),
      }),
    }));
  }

  it('replaces assignments transactionally and preserves order', async () => {
    mockProfileAndPrompts('project-1', [
      { id: 'p1', projectId: 'project-1' },
      { id: 'p2', projectId: 'project-1' },
    ]);

    await service.setAgentProfilePrompts('prof-1', ['p1', 'p2']);

    // Delete old rows then insert new in order
    expect(db.delete).toHaveBeenCalled();
    expect(db.insert).toHaveBeenCalled();
    const lastValuesArg = (db.insert().values as jest.Mock).mock.calls.pop()?.[0];
    expect(lastValuesArg.map((r: { promptId: string }) => r.promptId)).toEqual(['p1', 'p2']);
  });

  it.each([
    { label: 'cross-project', prompts: [{ id: 'p1', projectId: 'project-2' }], ids: ['p1'] },
    { label: 'unknown id', prompts: [{ id: 'p1', projectId: 'project-1' }], ids: ['p1', 'p9'] },
  ])('$label', async ({ prompts, ids }) => {
    mockProfileAndPrompts('project-1', prompts);
    await expect(service.setAgentProfilePrompts('prof-1', ids)).rejects.toThrow(ValidationError);
    expect(db.insert).not.toHaveBeenCalled();
  });
});
