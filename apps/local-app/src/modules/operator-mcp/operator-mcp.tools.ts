import { isOperatorCallTool, OPERATOR_CALL_TOOL_NAMES } from '@devchain/shared';
import type { Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { toOperatorJsonSchema } from './operator-json-schema';

export const operationFindArgs = z
  .object({
    query: z.string().trim().min(1).optional(),
    domain: z.string().trim().min(1).optional(),
    effect: z.enum(['read', 'write', 'destructive', 'dynamic']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().nonnegative().safe().optional(),
  })
  .strict();

export const operationDescribeArgs = z
  .object({ ids: z.array(z.string().min(1)).min(1).max(10) })
  .strict();

const queryValue = z.union([z.string(), z.number().finite(), z.boolean()]);
export const operationCallArgs = z
  .object({
    operation: z.string().min(1),
    target: z
      .object({ projectId: z.string().min(1).optional(), remoteId: z.string().min(1).optional() })
      .strict()
      .optional(),
    params: z.record(z.string().min(1)).optional(),
    query: z.record(z.union([queryValue, z.array(queryValue)])).optional(),
    body: z.unknown().optional(),
    headers: z.record(z.union([z.string(), z.array(z.string())])).optional(),
  })
  .strict();

export const operationReadArgs = operationCallArgs.extend({
  resultId: z.string().min(1).optional(),
  resultOffset: z.number().int().nonnegative().safe().optional(),
});

export const operationContinuationArgs = operationReadArgs
  .pick({ operation: true, resultId: true, resultOffset: true })
  .required();

export type OperationCallArgs = z.infer<typeof operationReadArgs>;

const [readTool, writeTool, destroyTool] = OPERATOR_CALL_TOOL_NAMES;

export const operationEffects = {
  [readTool]: 'read',
  [writeTool]: 'write',
  [destroyTool]: 'destructive',
} as const;

export type OperationTool = keyof typeof operationEffects;

export function isOperationTool(name: string): name is OperationTool {
  return isOperatorCallTool(name);
}

const tool = (
  name: string,
  description: string,
  args: z.ZodTypeAny,
  readOnlyHint: boolean,
  destructiveHint: boolean,
): Tool => ({
  name,
  description,
  inputSchema: toOperatorJsonSchema(args) as Tool['inputSchema'],
  annotations: { readOnlyHint, destructiveHint },
});

const operatorTools = [
  tool(
    'devchain_operations_find',
    'List operation domains and counts, or search for operations by text, domain, and effect. Call with no arguments for the operator briefing in start.',
    operationFindArgs,
    true,
    false,
  ),
  tool(
    'devchain_operations_describe',
    'Read input schemas, required path parameters, and routing for up to 10 operation IDs.',
    operationDescribeArgs,
    true,
    false,
  ),
  tool(
    readTool,
    'Run a read operation. For each additional part, send only operation, the trailer resultId, and nextOffset as resultOffset. Call devchain_operations_find with no arguments for the operator briefing. To explore project code, use the operations code.get-tree, code.list-files, code.search and code.read-file.',
    operationReadArgs,
    true,
    false,
  ),
  tool(
    writeTool,
    'Run an operation that writes data. Use the operation description to supply its wire inputs.',
    operationCallArgs,
    false,
    false,
  ),
  tool(
    destroyTool,
    'Run a destructive operation. Use the operation description to supply its wire inputs.',
    operationCallArgs,
    false,
    true,
  ),
];

const confirmationInstruction =
  'Before each call, tell the user the operation and its target, and ask the user to confirm. Call this tool only after the user agrees.';

export function getOperatorTools(confirmDestructive: boolean, readOnly = false): Tool[] {
  if (readOnly) return operatorTools.filter((tool) => tool.annotations?.readOnlyHint);
  if (!confirmDestructive) return operatorTools;
  return operatorTools.map((entry) =>
    entry.annotations?.destructiveHint
      ? { ...entry, description: `${entry.description} ${confirmationInstruction}` }
      : entry,
  );
}
