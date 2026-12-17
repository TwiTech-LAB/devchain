import type { CallToolResult } from '@modelcontextprotocol/server';
import { createHash } from 'node:crypto';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import { OperationError } from './operator-mcp.error';
import { isRecord, redactAndScrubOperatorResult } from './operator-mcp-secrets';

export const OPERATOR_RESULT_PART_BYTES = 80_000;

interface ResultOptions {
  secretPaths?: readonly string[];
  error?: { status: number; includeBody?: boolean };
}

export interface OperationResultBytes {
  bytes: Buffer;
  resultHash: string;
}

/**
 * Formats catalog metadata (find, describe). It comes from the route declarations and holds no
 * data, so the data scrub does not run: the scrub masks by key name, and a JSON Schema uses the
 * field names as its keys (`properties.env` would become a marker).
 */
export function formatCatalogResult(metadata: unknown): CallToolResult {
  return { content: [{ type: 'text', text: formatToolResultText(metadata) }] };
}

export function formatOperatorResult(data: unknown, options: ResultOptions = {}): CallToolResult {
  return {
    content: [{ type: 'text', text: serializeOperatorResult(data, options) }],
    ...(options.error ? { isError: true } : {}),
  };
}

export function serializeOperatorResult(
  data: unknown,
  { secretPaths, error }: ResultOptions = {},
): string {
  const scrubbed = redactAndScrubOperatorResult(data, secretPaths);
  return formatToolResultText(error ? formatErrorBody(scrubbed, error) : scrubbed);
}

export function encodeOperatorResult(text: string): OperationResultBytes {
  const bytes = Buffer.from(text);
  return { bytes, resultHash: createHash('sha256').update(bytes).digest('hex') };
}

function formatErrorBody(
  data: unknown,
  { status, includeBody }: NonNullable<ResultOptions['error']>,
) {
  const body = isRecord(data) ? data : undefined;
  return {
    ...(includeBody ? body : undefined),
    status,
    code: typeof body?.code === 'string' ? body.code : 'HTTP_ERROR',
    message:
      typeof body?.message === 'string' ? body.message : `The operation returned HTTP ${status}.`,
    details: body?.details ?? (includeBody && Array.isArray(data) ? data : null),
  };
}

export function formatOperationPart(
  { bytes, resultHash, resultId }: OperationResultBytes & { resultId?: string },
  offset: number,
): CallToolResult {
  if (offset > bytes.length || (offset > 0 && (bytes[offset] & 0xc0) === 0x80)) {
    throw new OperationError(400, 'VALIDATION_ERROR', 'Use a nextOffset from the result trailer.');
  }

  let end = Math.min(offset + OPERATOR_RESULT_PART_BYTES, bytes.length);
  if (end < bytes.length) {
    const lineEnd = bytes.lastIndexOf(0x0a, end - 1);
    if (lineEnd >= offset) {
      end = lineEnd + 1;
    } else {
      // A single oversized line still needs to fit. Preserve its UTF-8 characters.
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
  }

  const trailer = {
    ...(resultId && { resultId }),
    nextOffset: resultId && end < bytes.length ? end : null,
    totalBytes: bytes.length,
    resultHash,
    ...(!resultId && end < bytes.length
      ? { instruction: 'Use a read operation to retrieve the entity.' }
      : {}),
  };
  const text = `${bytes.toString('utf8', offset, end)}\n===== result part =====\n${JSON.stringify(trailer)}`;
  return { content: [{ type: 'text', text }] };
}
