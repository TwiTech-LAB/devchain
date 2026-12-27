import { Test, TestingModule } from '@nestjs/testing';
import { ZodError } from 'zod';
import { EpicsController } from './epics.controller';
import { EpicsService } from '../services/epics.service';
import { EpicRelationsService } from '../services/epic-relations.service';

describe('EpicsController', () => {
  let controller: EpicsController;
  let epicRelations: {
    listRelations: jest.Mock;
    listCandidates: jest.Mock;
    summarizeBatch: jest.Mock;
    setRelation: jest.Mock;
    deleteRelation: jest.Mock;
  };

  beforeEach(async () => {
    epicRelations = {
      listRelations: jest.fn(),
      listCandidates: jest.fn(),
      summarizeBatch: jest.fn(),
      setRelation: jest.fn(),
      deleteRelation: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [EpicsController],
      providers: [
        {
          provide: EpicsService,
          useValue: {},
        },
        {
          provide: EpicRelationsService,
          useValue: epicRelations,
        },
      ],
    }).compile();

    controller = module.get(EpicsController);
  });

  describe('relation resources', () => {
    const EPIC_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
    const RELATED_ID = 'bbbbbbbb-2222-4222-8222-222222222222';

    it('returns focal relation items and bounded candidate pages', async () => {
      epicRelations.listRelations.mockResolvedValue({
        items: [{ relationId: 'relation-1' }],
        total: 1,
        limit: 50,
        offset: 0,
      });
      epicRelations.listCandidates.mockResolvedValue({
        items: [{ id: RELATED_ID }],
        total: 1,
        limit: 25,
        offset: 5,
      });

      await expect(controller.listEpicRelations(EPIC_ID)).resolves.toEqual({
        items: [{ relationId: 'relation-1' }],
        total: 1,
        limit: 50,
        offset: 0,
      });
      expect(epicRelations.listRelations).toHaveBeenCalledWith(EPIC_ID, {});
      await controller.listEpicRelations(EPIC_ID, '25', '5');
      expect(epicRelations.listRelations).toHaveBeenLastCalledWith(EPIC_ID, {
        limit: 25,
        offset: 5,
      });
      await expect(
        controller.listEpicRelationCandidates(EPIC_ID, ' peer ', '25', '5'),
      ).resolves.toMatchObject({ total: 1, limit: 25, offset: 5 });
      expect(epicRelations.listCandidates).toHaveBeenCalledWith(EPIC_ID, {
        q: 'peer',
        limit: 25,
        offset: 5,
      });
      await expect(
        controller.listEpicRelationCandidates(EPIC_ID, undefined, '101'),
      ).rejects.toThrow(ZodError);
      await expect(controller.listEpicRelations(EPIC_ID, '101')).rejects.toThrow(ZodError);
      await expect(controller.listEpicRelations(EPIC_ID, '0')).rejects.toThrow(ZodError);
      await expect(controller.listEpicRelations(EPIC_ID, '1.5')).rejects.toThrow(ZodError);
      await expect(controller.listEpicRelations(EPIC_ID, '1', '-1')).rejects.toThrow(ZodError);
    });

    it('accepts the destructive-effect precondition and rejects the removed timeRoute field', async () => {
      epicRelations.setRelation.mockResolvedValue({ relationId: 'relation-1' });
      const confirmation = {
        acceptedRouteEffect: {
          sourceEpicId: EPIC_ID,
          targetEpicId: RELATED_ID,
        },
      };

      await controller.setEpicRelation(EPIC_ID, RELATED_ID, {
        type: 'related',
        confirmation,
      });
      expect(epicRelations.setRelation).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID,
        'related',
        undefined,
        { confirmation },
      );

      await controller.setEpicRelation(EPIC_ID, RELATED_ID, { type: 'related' });
      expect(epicRelations.setRelation).toHaveBeenLastCalledWith(
        EPIC_ID,
        RELATED_ID,
        'related',
        undefined,
        { confirmation: undefined },
      );

      // timeRoute is gone from the contract; the strict schema rejects it as an
      // unknown key instead of accepting a silently ignored value.
      await expect(
        controller.setEpicRelation(EPIC_ID, RELATED_ID, {
          type: 'related',
          timeRoute: 'focal_to_related',
        } as never),
      ).rejects.toThrow(ZodError);
      await expect(
        controller.setEpicRelation(EPIC_ID, RELATED_ID, {
          type: 'related',
          confirmation: {
            acceptedRouteEffect: { sourceEpicId: 'not-a-uuid', targetEpicId: RELATED_ID },
          },
        }),
      ).rejects.toThrow(ZodError);
    });
  });
});
