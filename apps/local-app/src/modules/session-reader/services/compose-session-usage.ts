import type {
  ChildLedger,
  NativeChildUsageReader,
} from '../../session-usage/native-child-usage.reader';
import { NATIVE_CHILD_PROVIDERS } from '../../session-usage/usage-source';
import type { SessionSourceRef } from '../adapters/session-reader-adapter.interface';
import type { NativeChildrenUsage, UnifiedMetrics } from '../dtos/unified-session.types';
import { readClaudeContinuation } from '../parsers/claude-turn-evidence';
import type { TokenSnapshot } from '../parsers/codex-jsonl.parser';

export type ChildUsage = Pick<
  ChildLedger,
  'count' | 'limitations' | 'revision' | 'models' | 'failed'
>;

export async function readChildUsage(
  reader: NativeChildUsageReader | undefined,
  source: SessionSourceRef | undefined,
  continuation: unknown,
): Promise<ChildUsage | undefined> {
  if (!reader || !source || !NATIVE_CHILD_PROVIDERS.includes(source.providerName)) return;
  const codex =
    source.providerName === 'codex' ? (continuation as TokenSnapshot | undefined) : undefined;
  const { count, limitations, revision, models, failed } = await reader.read({
    providerName: source.providerName,
    transcriptPath: source.filePath,
    providerSessionId: codex?.sessionId ?? source.providerSessionId,
    links: codex?.childThreadIds,
    inlineRequests:
      source.providerName === 'claude'
        ? readClaudeContinuation(continuation)?.inlineRequests
        : undefined,
  });
  return { count, limitations, revision, models, ...(failed && { failed }) };
}

export function composeSessionUsage(own: UnifiedMetrics, children?: ChildUsage): UnifiedMetrics {
  if (!children || (!children.count && !children.limitations.length)) return own;
  const { count, limitations } = children;
  const models: NativeChildrenUsage['models'] = children.models.map(
    ({ model, input, output, cacheRead, cacheWrite, costUsd }) => ({
      model,
      input,
      output,
      cacheRead,
      cacheWrite,
      costUsd,
    }),
  );
  const metrics: UnifiedMetrics = {
    ...own,
    nativeChildren: {
      count,
      limitations,
      models,
      state: limitations.length ? 'partial' : 'complete',
    },
  };
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const row of models) {
    input += row.input ?? 0;
    output += row.output ?? 0;
    cacheRead += row.cacheRead ?? 0;
    cacheWrite += row.cacheWrite ?? 0;
    metrics.costUsd += row.costUsd;
  }
  metrics.inputTokens += input;
  metrics.outputTokens += output;
  metrics.cacheReadTokens += cacheRead;
  metrics.cacheCreationTokens += cacheWrite;
  metrics.totalTokens += input + output + cacheRead + cacheWrite;
  return metrics;
}
