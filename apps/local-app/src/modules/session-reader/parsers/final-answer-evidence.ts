import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs/promises';
import type { FinalAnswer } from '../../sessions/services/agent-report-text';
import type { SessionSourceRef } from '../adapters/session-reader-adapter.interface';
import {
  anchorsEqual,
  hashFileAnchors,
  toFreshnessSnapshot,
  type FileContentAnchors,
} from '../services/bounded-anchor-proof';
import { FinalAnswerCollector, type AnswerState } from './native-final-answer';

type Source = Pick<SessionSourceRef, 'providerName' | 'providerSessionId' | 'filePath'>;
const WINDOW_BYTES = 4 * 1024 * 1024;
// One 10 MiB upload expands to over 13 MiB of base64 before JSON framing.
const CODEX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 4096;

export interface FinalAnswerCursor extends Source {
  readonly fileIdentity: string;
  readonly offset: number;
  readonly anchors: FileContentAnchors;
  readonly skippingLine: boolean;
  readonly state: AnswerState;
}

interface ReadOptions {
  cursor?: FinalAnswerCursor;
  endExclusive?: number;
  startAtEnd?: boolean;
}

interface EvidenceWindow {
  finals: FinalAnswer[];
  cursor: FinalAnswerCursor;
  hasMore: boolean;
}

async function readBytes(handle: fs.FileHandle, offset: number, buffer: Buffer): Promise<Buffer> {
  let position = 0;
  while (position < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      position,
      buffer.length - position,
      offset + position,
    );
    if (!bytesRead) throw new Error('Incomplete final answer window');
    position += bytesRead;
  }
  return buffer;
}

async function readWindow(
  handle: fs.FileHandle,
  offset: number,
  remaining: number,
  recordLimit: number,
): Promise<Buffer> {
  const first = await readBytes(
    handle,
    offset,
    Buffer.allocUnsafe(Math.min(remaining, WINDOW_BYTES)),
  );
  const limit = Math.min(remaining, recordLimit);
  if (first.length === limit || first.includes(10)) return first;

  // Extend only the first unbroken record. The next pass resumes at its LF boundary.
  const record = Buffer.allocUnsafe(limit);
  first.copy(record);
  let length = first.length;
  while (length < limit) {
    const chunk = record.subarray(length, length + WINDOW_BYTES);
    await readBytes(handle, offset + length, chunk);
    const newline = chunk.indexOf(10);
    if (newline >= 0) return record.subarray(0, length + newline + 1);
    length += chunk.length;
  }
  return record;
}

/**
 * The watcher supplies a validated JSONL path (including the resolved agy log).
 * Commit the returned cursor only after accepting the watcher pass and its captures.
 */
export async function readFinalAnswerEvidence(
  source: Source,
  { cursor, endExclusive, startAtEnd }: ReadOptions = {},
): Promise<EvidenceWindow> {
  const { filePath, providerName, providerSessionId } = source;
  const handle = await fs.open(filePath, 'r');
  try {
    const snapshot = toFreshnessSnapshot(await handle.stat());
    const end = endExclusive ?? snapshot.size;
    if (!Number.isSafeInteger(end) || end < 0 || end > snapshot.size) {
      throw new Error('Invalid final answer window');
    }

    // A replacement may be a restored transcript. Fence its existing history, including
    // any partial last line, instead of treating it as a new sequence of answers.
    const fence =
      startAtEnd ||
      (cursor &&
        (cursor.filePath !== filePath ||
          cursor.providerName !== providerName ||
          cursor.providerSessionId !== providerSessionId ||
          cursor.fileIdentity !== snapshot.fileIdentity ||
          cursor.offset > end ||
          !anchorsEqual(cursor.anchors, await hashFileAnchors(filePath, snapshot, cursor.offset))));
    const collector = new FinalAnswerCollector(
      providerName,
      providerSessionId,
      fence ? undefined : cursor?.state,
    );
    let offset = cursor?.offset ?? 0;
    let skippingLine = cursor?.skippingLine ?? false;
    let hasMore = false;
    if (fence) {
      offset = end;
      skippingLine = end > 0 && (await readBytes(handle, end - 1, Buffer.allocUnsafe(1)))[0] !== 10;
      if (skippingLine) collector.discardRecord();
      else if (providerName === 'claude' && end > 0) {
        const length = Math.min(end, 64 * 1024);
        const tail = await readBytes(handle, end - length, Buffer.allocUnsafe(length));
        collector.fenceClaudeHistory(tail.toString('utf8'), end > length);
      }
    } else {
      const recordLimit =
        providerName === 'codex' && !skippingLine ? CODEX_INPUT_BYTES : WINDOW_BYTES;
      const buffer = await readWindow(handle, offset, end - offset, recordLimit);
      let start = 0;
      let records = 0;
      while (start < buffer.length && records < MAX_RECORDS) {
        const newline = buffer.indexOf(10, start);
        if (newline < 0) {
          // Re-read an unfinished record from its boundary. Once over budget skip through
          // its LF so a JSON-looking suffix can never become evidence.
          if (skippingLine || (start === 0 && buffer.length === recordLimit)) {
            collector.discardRecord();
            skippingLine = true;
            start = buffer.length;
          }
          break;
        }
        if (!skippingLine) {
          const inputOnly = newline - start >= WINDOW_BYTES;
          if (inputOnly && !isUtf8(buffer.subarray(start, newline))) collector.discardRecord();
          else collector.consume(buffer.toString('utf8', start, newline), inputOnly);
        }
        skippingLine = false;
        start = newline + 1;
        records++;
      }
      hasMore = offset + buffer.length < end || (records === MAX_RECORDS && start < buffer.length);
      offset += start;
    }
    const anchors = await hashFileAnchors(filePath, snapshot, offset);
    return {
      finals: collector.finals,
      cursor: {
        filePath,
        providerName,
        providerSessionId,
        fileIdentity: snapshot.fileIdentity,
        offset,
        anchors,
        skippingLine,
        state: collector.state,
      },
      hasMore,
    };
  } finally {
    await handle.close();
  }
}
