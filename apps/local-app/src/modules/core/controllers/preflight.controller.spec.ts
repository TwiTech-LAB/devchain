import { Test, TestingModule } from '@nestjs/testing';
import { API_ROUTE_DECLARATION, type ApiRouteDeclaration } from '../../../common/http/api-contract';
import { OperatorTargetResolver } from '../../operator-mcp/operator-target-resolver';
import { PreflightController } from './preflight.controller';
import { PreflightService } from '../services/preflight.service';
import type { PreflightResult } from '../services/preflight.service';

describe('PreflightController', () => {
  let controller: PreflightController;
  let mockPreflightService: { runChecks: jest.Mock };

  const mockResult: PreflightResult = {
    overall: 'pass',
    checks: [],
    providers: [],
    supportedMcpProviders: [],
    timestamp: new Date().toISOString(),
  };

  beforeEach(async () => {
    mockPreflightService = {
      runChecks: jest.fn().mockResolvedValue(mockResult),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PreflightController],
      providers: [{ provide: PreflightService, useValue: mockPreflightService }],
    }).compile();

    controller = module.get<PreflightController>(PreflightController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/preflight — ?all= query param parsing', () => {
    it.each([
      ['1', true],
      ['true', true],
      ['random', false],
    ])('parses all=%s as %s', async (all, includeAllProviders) => {
      await controller.runPreflightChecks(undefined, all);
      expect(mockPreflightService.runChecks).toHaveBeenCalledWith(undefined, {
        includeAllProviders,
      });
    });
  });

  it('routes an Operator track check to the owner of the project and a path check to home', async () => {
    const declaration: ApiRouteDeclaration = Reflect.getMetadata(
      API_ROUTE_DECLARATION,
      PreflightController.prototype.runPreflightChecks,
    );
    if (declaration.classification !== 'contract') throw new Error('Preflight has no contract');
    const getRemoteProjectBinding = jest
      .fn()
      .mockResolvedValue({ remoteId: 'vm', state: 'remote' });
    const resolver = new OperatorTargetResolver({ getRemoteProjectBinding } as never);
    const query = { projectId: 'project-1', trackId: 'track-1' };

    await expect(resolver.resolve(declaration.contract, { query })).resolves.toEqual({
      kind: 'remote',
      remoteId: 'vm',
    });
    await expect(
      resolver.resolve(declaration.contract, { query, target: { remoteId: 'vm' } }),
    ).resolves.toEqual({ kind: 'remote', remoteId: 'vm' });
    await expect(
      resolver.resolve(declaration.contract, { query: { projectPath: '/repo', all: 'true' } }),
    ).resolves.toEqual({ kind: 'home' });
    expect(getRemoteProjectBinding).toHaveBeenCalledTimes(2);
  });

  it('passes named project and track parameters to preflight', async () => {
    await controller.runPreflightChecks(undefined, undefined, 'project-1', 'track-1');
    expect(mockPreflightService.runChecks).toHaveBeenCalledWith(undefined, {
      includeAllProviders: false,
      projectId: 'project-1',
      trackId: 'track-1',
    });
  });
});
