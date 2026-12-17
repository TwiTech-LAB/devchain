import { z } from 'zod';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import { logger } from '../../../common/logging/logger';
import { AskUserParamsSchema, UpdateEpicParamsSchema } from '../dtos/mcp.dto';
import type { McpToolBindingRegistry, ResolvedMcpToolBinding } from './mcp-tool-binding.registry';
import { McpService } from './mcp.service';
import { ResourceResolver } from './utils/resource-resolver';

jest.mock('../../../common/logging/logger', () => {
  const sink = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
  return { createLogger: () => sink, logger: sink };
});

describe('McpService interface', () => {
  let resolve: jest.Mock<ResolvedMcpToolBinding | undefined, [string]>;
  let service: McpService;

  beforeEach(() => {
    resolve = jest.fn();
    service = new McpService(
      {} as StorageService,
      { resolve } as unknown as McpToolBindingRegistry,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([['devchain.get/prompt-name', 'devchain_get_prompt_name']])(
    'normalizes %s before registry lookup',
    async (input, normalized) => {
      resolve.mockReturnValue(undefined);

      await service.handleToolCall(input, {});

      expect(resolve).toHaveBeenCalledWith(normalized);
    },
  );

  it.each([null])('normalizes %s parameters to an empty object', async (params) => {
    const invoke = jest.fn().mockResolvedValue({ success: true });
    resolve.mockReturnValue({ paramsSchema: null, invoke });

    await service.handleToolCall('devchain_test', params);

    expect(invoke).toHaveBeenCalledWith({});
  });

  // The protocol layer handles unparsed arguments and validation failures before a handler runs.
  it('omits question arguments and invalid payloads from diagnostic logs', async () => {
    resolve.mockReturnValue({
      paramsSchema: AskUserParamsSchema,
      invoke: jest.fn().mockResolvedValue({ success: true }),
    });
    const text = 'private-question-marker';
    const args = {
      sessionId: '12345678',
      requestKey: 'retry',
      text,
      choices: [{ id: 'one', label: text }],
    };
    await service.handleToolCall('devchain_ask_user', args);
    await service.handleToolCall('devchain.ask-user', { ...args, [text]: true });
    const logs = JSON.stringify([
      jest.mocked(logger.info).mock.calls,
      jest.mocked(logger.error).mock.calls,
    ]);
    expect(logs).toContain('devchain_ask_user');
    expect(logs).not.toContain(text);
  });

  it('acknowledges initialization without consulting the registry', async () => {
    await expect(service.handleToolCall('notifications/initialized', undefined)).resolves.toEqual({
      success: true,
      data: { acknowledged: true },
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('returns the stable unknown-tool response with the original name', async () => {
    resolve.mockReturnValue(undefined);

    await expect(service.handleToolCall('retired.tool', {})).resolves.toEqual({
      success: false,
      error: { code: 'UNKNOWN_TOOL', message: 'Unknown tool: retired.tool' },
    });
  });

  it('performs central Zod parsing and forwards parsed output', async () => {
    const invoke = jest.fn().mockResolvedValue({ success: true });
    resolve.mockReturnValue({
      paramsSchema: z.object({ count: z.coerce.number(), label: z.string().default('ready') }),
      invoke,
    });

    await service.handleToolCall('devchain_test', { count: '3' });

    expect(invoke).toHaveBeenCalledWith({ count: 3, label: 'ready' });
  });

  it('includes a nested-parameter suggestion in validation errors', async () => {
    resolve.mockReturnValue({ paramsSchema: UpdateEpicParamsSchema, invoke: jest.fn() });

    const response = await service.handleToolCall('devchain_update_epic', {
      sessionId: '12345678',
      id: '00000000-0000-0000-0000-000000000001',
      version: 1,
      agentName: 'Epic Manager',
    });

    expect(response.error?.code).toBe('VALIDATION_ERROR');
    expect(response.error?.data).toMatchObject({
      suggestions: ['Did you mean: assignment.agentName?'],
    });
  });

  it('omits suggestions for unrelated unknown parameters', async () => {
    resolve.mockReturnValue({ paramsSchema: UpdateEpicParamsSchema, invoke: jest.fn() });

    const response = await service.handleToolCall('devchain_update_epic', {
      sessionId: '12345678',
      id: '00000000-0000-0000-0000-000000000001',
      version: 1,
      unrelated: true,
    });

    expect(response.error?.code).toBe('VALIDATION_ERROR');
    expect(response.error?.data).not.toHaveProperty('suggestions');
  });

  describe('moved-text marker guard', () => {
    const marker = '[moved: full text in section «epic.description» below]';
    const updateParams = (description: string) => ({
      sessionId: '12345678',
      id: '00000000-0000-0000-0000-000000000001',
      version: 1,
      description,
    });

    it.each([
      ['a marker', marker],
      ['a marker line plus appended text', `${marker}\n\n## Notes\nAppended.`],
    ])('rejects devchain_update_epic with %s as description', async (_label, description) => {
      const invoke = jest.fn();
      resolve.mockReturnValue({ paramsSchema: UpdateEpicParamsSchema, invoke });

      const response = await service.handleToolCall(
        'devchain_update_epic',
        updateParams(description),
      );

      expect(invoke).not.toHaveBeenCalled();
      expect(response).toEqual({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid parameters supplied to MCP tool.',
          data: {
            issues: [
              expect.objectContaining({
                path: ['description'],
                message: expect.stringContaining(
                  'Send the full text from that section of the tool result.',
                ),
              }),
            ],
          },
        },
      });
    });

    it('accepts a description that mentions the marker inline', async () => {
      const invoke = jest.fn().mockResolvedValue({ success: true });
      resolve.mockReturnValue({ paramsSchema: UpdateEpicParamsSchema, invoke });

      const response = await service.handleToolCall(
        'devchain_update_epic',
        updateParams(`Long strings become \`${marker}\` in tool results.`),
      );

      expect(response).toEqual({ success: true });
      expect(invoke).toHaveBeenCalledTimes(1);
    });
  });

  it('maps unexpected invocation errors to INTERNAL_ERROR', async () => {
    resolve.mockReturnValue({
      paramsSchema: null,
      invoke: jest.fn().mockRejectedValue(new Error('handler failed')),
    });

    await expect(service.handleToolCall('devchain_test', {})).resolves.toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'handler failed' },
    });
  });

  it('maps unexpected resource errors to INTERNAL_ERROR', async () => {
    jest
      .spyOn(ResourceResolver.prototype, 'resolve')
      .mockRejectedValue(new Error('storage failed'));

    await expect(service.handleResourceRequest('prompt://Welcome%20Prompt@2')).resolves.toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'storage failed' },
    });
  });
});
