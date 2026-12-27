import type { TunnelOperatorRequestFrame } from '@devchain/shared';
import { Test, type TestingModule } from '@nestjs/testing';
import { nothingHeld } from '../../../common/test/operator-held.fixture';
import { OperatorHelperService } from '../../operator-mcp/operator-helper.service';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import { OperatorMcpRequestHandler } from '../../operator-mcp/operator-mcp-request-handler';
import { TunnelOperatorService } from './tunnel-operator.service';

// The service owns both reply transformations. A real Response and a rejected
// handler promise exercise them without opening the SDK transport or settings store.
describe('TunnelOperatorService', () => {
  const frame: TunnelOperatorRequestFrame = {
    type: 'operator',
    v: 1,
    id: 'public-operator-test',
    linkHash: 'a'.repeat(64),
    clientIp: '192.0.2.10',
    headers: {},
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  };
  let testingModule: TestingModule;
  let service: TunnelOperatorService;
  let handle: jest.MockedFunction<OperatorMcpRequestHandler['handle']>;

  beforeEach(async () => {
    handle = jest.fn();
    testingModule = await Test.createTestingModule({
      providers: [
        TunnelOperatorService,
        {
          provide: OperatorMcpAccessService,
          useValue: { checkPublic: async () => 'admitted', admitsPublic: () => true },
        },
        { provide: OperatorMcpRequestHandler, useValue: { handle } },
        { provide: OperatorHelperService, useValue: {} },
      ],
    }).compile();
    service = testingModule.get(TunnelOperatorService);
  });

  afterEach(async () => {
    await testingModule.close();
  });

  it('forwards only allowed reply headers', async () => {
    handle.mockResolvedValue(
      Response.json(
        { ok: true },
        { headers: { 'set-cookie': 'unused=test', 'mcp-session-id': 'session' } },
      ),
    );

    const answer = await service.handle(frame, () => true, nothingHeld);

    expect(answer.headers).toEqual({
      'content-type': 'application/json',
      'mcp-session-id': 'session',
    });
  });

  it('maps a rejected handler to a fixed 500 answer', async () => {
    handle.mockRejectedValue(new Error('Private handler failure details'));

    await expect(service.handle(frame, () => true, nothingHeld)).resolves.toEqual({
      type: 'operator',
      v: 1,
      id: frame.id,
      status: 500,
      headers: { 'content-type': 'application/json' },
      body: '{"message":"Internal server error"}',
    });
  });
});
