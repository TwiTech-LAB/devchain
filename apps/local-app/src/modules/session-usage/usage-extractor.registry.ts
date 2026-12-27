import { NativeChildUsageReader } from './native-child-usage.reader';
import { NATIVE_CHILD_PROVIDERS, type UsageSource } from './usage-source';
import { childMeasures, type CaptureExtract } from './native-child-checkpoint';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractClaudeUsage } from '../session-reader/parsers/claude-jsonl.parser';
import { extractCodexUsage, type CodexUsage } from '../session-reader/parsers/codex-jsonl.parser';
import { extractCopilotUsage } from '../session-reader/parsers/copilot-jsonl.parser';
import { extractDevinUsage } from '../session-reader/parsers/devin-atif.parser';
import { AntigravityMetricsReader } from '../session-reader/readers/antigravity-metrics.reader';
import { readOpencodeUsage } from '../session-reader/readers/opencode-usage';
import {
  TranscriptPathValidator,
  getTranscriptSourceKind,
  PROVIDER_ROOTS,
} from '../session-reader/services/transcript-path-validator.service';
import { failedUsage } from '../session-reader/usage/jsonl-usage';
import type { UsageExtract } from '../session-reader/usage/usage-extract.types';
import { USAGE_LIMITATIONS as L } from './usage-limitations';

const MAX_BUSY_TIMEOUT_MS = 1000;

export type { UsageSource };

/** A provider database read always makes one attempt; its busy wait is capped. */
export interface UsageReadOptions {
  busyTimeoutMs?: number;
  deadline?: number;
}

function sourcePath(source: UsageSource): string {
  const name = source.providerName.toLowerCase();
  const path = source.transcriptPath;
  if (path) return path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(path);
  if (name === 'opencode') return join(homedir(), PROVIDER_ROOTS.opencode[0], 'opencode.db');
  if (name === 'agy' && source.providerSessionId)
    return join(
      homedir(),
      PROVIDER_ROOTS.agy[0],
      'conversations',
      source.providerSessionId + '.db',
    );
  return '';
}

// A single OpenCode container holds many sessions. File providers can acquire
// a provider session ID after binding without changing the source.
export function usageSourceKey(source: UsageSource): string {
  const name = source.providerName.toLowerCase();
  const session = getTranscriptSourceKind(name) === 'db' ? source.providerSessionId : null;
  return createHash('sha256')
    .update(JSON.stringify([name, sourcePath(source), session]))
    .digest('hex');
}

const fileExtractors: ReadonlyMap<string, (raw: string) => UsageExtract> = new Map([
  ['claude', extractClaudeUsage],
  ['codex', extractCodexUsage],
  ['copilot', extractCopilotUsage],
  ['devin', extractDevinUsage],
]);

@Injectable()
export class UsageExtractorRegistry {
  constructor(
    private readonly validator: TranscriptPathValidator,
    private readonly reader: NativeChildUsageReader,
  ) {}

  async read(
    source: UsageSource,
    options: UsageReadOptions & { lastChance?: boolean; baseline?: boolean } = {},
  ): Promise<CaptureExtract> {
    const name = source.providerName.toLowerCase();
    try {
      const path = await this.validator.validateForRead(sourcePath(source), name);
      let result: UsageExtract;
      if (getTranscriptSourceKind(name) === 'db') {
        const id = source.providerSessionId;
        if (!id) return failedUsage();
        const remaining = options.deadline === undefined ? Infinity : options.deadline - Date.now();
        if (remaining <= 0) return failedUsage();
        // The SQLite wait is synchronous and blocks every timer, a capture deadline included.
        const bounded = {
          busyTimeoutMs: Math.min(
            options.busyTimeoutMs ?? Infinity,
            MAX_BUSY_TIMEOUT_MS,
            remaining,
          ),
          openRetries: 0,
        };
        result =
          name === 'agy'
            ? new AntigravityMetricsReader(bounded).readUsage(path, id)
            : readOpencodeUsage(path, id, bounded);
      } else {
        const extract = fileExtractors.get(name);
        if (!extract) return failedUsage();
        result = extract(await readFile(path, 'utf8'));
      }
      if (!result.ok || !NATIVE_CHILD_PROVIDERS.includes(name)) return result;
      const codex = name === 'codex' ? (result as CodexUsage) : undefined;
      // Leave room inside the same hard deadline for the guarded SQLite write.
      const deadline =
        options.deadline === undefined
          ? undefined
          : options.deadline - (options.lastChance ? 100 : 0);
      const ledger = await this.reader.read(
        {
          providerName: name,
          transcriptPath: path,
          providerSessionId: codex?.sessionId ?? source.providerSessionId,
          links: codex?.childThreadIds,
          inlineRequests:
            name === 'claude'
              ? (result as ReturnType<typeof extractClaudeUsage>).inlineRequests
              : undefined,
        },
        'strict',
        deadline,
      );
      if (!ledger.ok && !options.lastChance && !options.baseline) return failedUsage();
      const limitations = result.limitations.filter((code) => code !== L.subagentsNotIncluded);
      // A gap that one child or link explains applies per run boundary (deriveChildren).
      if (!options.baseline) limitations.push(...ledger.general);
      else if (ledger.failed) limitations.push(L.childrenBaselineUnknown);
      return { ...result, limitations, ...childMeasures(ledger) };
    } catch {
      return failedUsage();
    }
  }
}
