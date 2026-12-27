import { Body, Controller, Get, Post } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { createApiTestApp } from '../test/api-test-app';
import { ApiContract, ApiExcluded, type ApiContractSpec } from './api-contract';
import { ControllerRouteInventory, type ControllerRoute } from './controller-route-inventory';
import { ControllerRouteInventoryModule } from './controller-route-inventory.module';

const operationIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const operationVerbs = new Set([
  'acknowledge',
  'add',
  'apply',
  'assign',
  'attach',
  'cancel',
  'change',
  'check',
  'claim',
  'close',
  'configure',
  'count',
  'create',
  'delete',
  'destroy',
  'detach',
  'disable',
  'disconnect',
  'discover',
  'dismiss',
  'download',
  'enable',
  'ensure',
  'estimate',
  'export',
  'force',
  'fork',
  'generate',
  'get',
  'import',
  'install',
  'launch',
  'list',
  'log',
  'notify',
  'open',
  'patch',
  'plan',
  'power',
  'preview',
  'probe',
  'pull',
  'read',
  'record',
  'refresh',
  'register',
  'release',
  'reload',
  'rename',
  'reorder',
  'replace',
  'rescan',
  'reset',
  'resolve',
  'restart',
  'restore',
  'retry',
  'revoke',
  'rollback',
  'run',
  'save',
  'search',
  'send',
  'set',
  'share',
  'stat',
  'stop',
  'suggest',
  'summarize',
  'sync',
  'terminate',
  'test',
  'toggle',
  'touch',
  'unlink',
  'update',
  'upgrade',
  'verify',
]);

function firstOperationWord(id: string): string {
  return id.slice(id.indexOf('.') + 1).split('-', 1)[0];
}

function findCoverageViolations(routes: ControllerRoute[]): string[] {
  const ids = new Map<string, string>();
  const violations: string[] = [];

  for (const route of routes) {
    const controllerName = route.controller.name;
    const location = `${route.method} ${route.path} (${controllerName}.${route.handlerName})`;

    switch (route.classification) {
      case 'none':
        violations.push(`${location} needs @ApiContract or @ApiExcluded`);
        break;
      case 'excluded':
        if (!route.exclusion.note.trim()) {
          violations.push(`${location} has an empty @ApiExcluded note`);
        }
        break;
      case 'contract': {
        const { id } = route.contract;
        if (!operationIdPattern.test(id)) {
          violations.push(
            `${location} has invalid operation id "${id}" (expected lower-case domain.verb)`,
          );
        } else if (!operationVerbs.has(firstOperationWord(id))) {
          violations.push(
            `${location} has operation id "${id}". The name after the dot must start with a verb. Add new verbs to the list in this spec.`,
          );
        }
        const firstLocation = ids.get(id);
        if (firstLocation) {
          violations.push(`${location} duplicates operation id "${id}" from ${firstLocation}`);
        } else {
          ids.set(id, location);
        }
        break;
      }
    }
  }

  return violations;
}

// AppModule boot is needed to verify the controllers that actually register.
describe('AppModule API contract coverage', () => {
  it('requires a declaration for every controller route', async () => {
    const fixture = await createApiTestApp();
    try {
      const routes = fixture.app.get(ControllerRouteInventory).listRoutes();
      expect(findCoverageViolations(routes)).toEqual([]);
      const deletion = routes.find(
        (route) => route.method === 'DELETE' && route.path === '/api/projects/:id',
      );
      if (deletion?.classification !== 'contract')
        throw new Error('Missing project delete contract');
      expect(deletion.contract.routing).toBe('home');
      expect(deletion.contract.query?.parse({ discardToken: 'confirmed' })).toEqual({
        discardToken: 'confirmed',
      });
      const usedVerbs = new Set(
        routes.flatMap((route) =>
          route.classification === 'contract' ? [firstOperationWord(route.contract.id)] : [],
        ),
      );
      expect(operationVerbs).toEqual(usedVerbs);
      expect(
        routes
          .filter(
            ({ classification, path }) =>
              classification === 'contract' && path.startsWith('/api/host/'),
          )
          .map(({ method, path }) => `${method} ${path}`)
          .sort(),
      ).toEqual(['GET /api/host/projects/:id/worktrees', 'GET /api/host/sync/device']);
    } finally {
      await fixture.close();
    }
  });
});

const contract: ApiContractSpec = {
  id: 'fixtures.get-body',
  summary: 'Return the request body.',
  effect: ({ body }) => (body ? 'write' : 'read'),
  routing: 'home',
  body: z.object({ count: z.number() }),
};
const classExclusion = { reason: 'presentation', note: 'Serves only the UI.' } as const;
const methodExclusion = { reason: 'non-json', note: 'Serves a file.' } as const;

@ApiExcluded(classExclusion)
@Controller('/api/contract-fixture/')
class DeclaredController {
  @Post('declared')
  @ApiContract(contract)
  declared(@Body() body: unknown) {
    return body;
  }

  @Get()
  classExcluded() {
    return {};
  }

  @ApiExcluded(methodExclusion)
  @Get(['file', 'file-alias/'])
  methodExcluded() {
    return 'file';
  }

  helper() {}
}

@Controller('api/contract-fixture')
class PartiallyDeclaredController {
  @Post('plain')
  plain(@Body() body: unknown) {
    return body;
  }

  @Get('duplicate-id')
  @ApiContract(contract)
  duplicateId() {
    return {};
  }

  @Get('invalid-id')
  @ApiContract({ ...contract, id: 'fixtures.Invalid' })
  invalidId() {
    return {};
  }

  @Get('noun-id')
  @ApiContract({ ...contract, id: 'fixtures.payload-details' })
  nounId() {
    return {};
  }

  @Get('blank-note')
  @ApiExcluded({ reason: 'machine', note: ' ' })
  blankNote() {
    return {};
  }
}

// A small Fastify-backed module exercises real Nest metadata and HTTP behavior.
describe('controller route declarations', () => {
  let app: NestFastifyApplication;
  let routes: ControllerRoute[];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ControllerRouteInventoryModule],
      controllers: [DeclaredController, PartiallyDeclaredController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    await app.init();
    routes = app.get(ControllerRouteInventory).listRoutes();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('lists handler paths and prefers method declarations to class exclusions', () => {
    expect(routes.filter((route) => route.controller === DeclaredController)).toEqual([
      {
        controller: DeclaredController,
        handlerName: 'declared',
        method: 'POST',
        path: '/api/contract-fixture/declared',
        classification: 'contract',
        contract,
      },
      {
        controller: DeclaredController,
        handlerName: 'classExcluded',
        method: 'GET',
        path: '/api/contract-fixture',
        classification: 'excluded',
        exclusion: classExclusion,
      },
      ...['file', 'file-alias'].map((suffix) => ({
        controller: DeclaredController,
        handlerName: 'methodExcluded',
        method: 'GET',
        path: `/api/contract-fixture/${suffix}`,
        classification: 'excluded',
        exclusion: methodExclusion,
      })),
    ]);
  });

  it('serves the same request with or without a declaration', async () => {
    const payload = { count: 'a string the declared schema would reject' };
    const declared = await app.inject({
      method: 'POST',
      url: '/api/contract-fixture/declared',
      payload,
    });
    const plain = await app.inject({
      method: 'POST',
      url: '/api/contract-fixture/plain',
      payload,
    });
    expect({ status: declared.statusCode, payload: declared.json() }).toEqual({
      status: plain.statusCode,
      payload: plain.json(),
    });
    expect(plain.statusCode).toBe(201);
    expect(plain.json()).toEqual(payload);
  });

  it('rejects undeclared routes, duplicate IDs, invalid IDs, noun IDs, and blank exclusion notes', () => {
    expect(findCoverageViolations(routes)).toEqual([
      'POST /api/contract-fixture/plain (PartiallyDeclaredController.plain) needs @ApiContract or @ApiExcluded',
      'GET /api/contract-fixture/duplicate-id (PartiallyDeclaredController.duplicateId) duplicates operation id "fixtures.get-body" from POST /api/contract-fixture/declared (DeclaredController.declared)',
      'GET /api/contract-fixture/invalid-id (PartiallyDeclaredController.invalidId) has invalid operation id "fixtures.Invalid" (expected lower-case domain.verb)',
      'GET /api/contract-fixture/noun-id (PartiallyDeclaredController.nounId) has operation id "fixtures.payload-details". The name after the dot must start with a verb. Add new verbs to the list in this spec.',
      'GET /api/contract-fixture/blank-note (PartiallyDeclaredController.blankNote) has an empty @ApiExcluded note',
    ]);
  });
});
