import { Injectable } from '@nestjs/common';
import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  AgentReportStore,
  type AgentReportOwner,
  matchesReportBinding,
} from '../../sessions/services/agent-report.store';
import type { SessionSourceRef } from '../adapters/session-reader-adapter.interface';
import { readFinalAnswerEvidence, type FinalAnswerCursor } from '../parsers/final-answer-evidence';
import { AntigravityTranscriptReader } from '../readers/antigravity-transcript.reader';
import { readOpenCodeFinals, type OpenCodeCursor } from '../readers/opencode-final-answers';
import { anchorsEqual, fileIdentityOf, type FileContentAnchors } from './bounded-anchor-proof';
import { TranscriptPathValidator } from './transcript-path-validator.service';

const STOP_WINDOWS = 4;
const SUPPORTED = new Set(['claude', 'codex', 'copilot', 'agy', 'opencode']);

export type ReportPass = 'attach' | 'change' | 'poll' | 'stop';

export interface ReportWatch {
  sessionId: string;
  source: SessionSourceRef;
  owner: AgentReportOwner | null;
  fence: boolean;
  retry: boolean;
  identity?: string;
  boundary?: { path: string; identity: string; size: number; anchors: FileContentAnchors };
  file?: FinalAnswerCursor;
  db?: OpenCodeCursor;
  observedSize?: number;
  observedMtime?: number;
  active?: Promise<void>;
}

function sameOwner(a: AgentReportOwner | null, b: AgentReportOwner | null): boolean {
  if (!a || !b) return a === b;
  return matchesReportBinding(a, b) && a.parentSessionId === b.parentSessionId;
}

function sameFileSnapshot(a: Stats, b: Stats): boolean {
  return fileIdentityOf(a) === fileIdentityOf(b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

@Injectable()
export class TranscriptReportCapture {
  private readonly agy = new AntigravityTranscriptReader();

  constructor(
    private readonly reports: AgentReportStore,
    private readonly paths: TranscriptPathValidator,
  ) {}

  begin(sessionId: string, source: SessionSourceRef, history: boolean): ReportWatch | undefined {
    if (!SUPPORTED.has(source.providerName)) return;
    if (
      (source.providerName === 'opencode' || source.providerName === 'agy') &&
      !source.providerSessionId
    )
      return;
    let owner: AgentReportOwner | null;
    try {
      owner = this.boundOwner(sessionId, source);
    } catch {
      // An unavailable owner lookup must not prevent the transcript watcher starting.
      owner = null;
    }
    return {
      sessionId,
      source,
      owner,
      fence: history || !owner || !!owner.parentSessionId,
      retry: true,
    };
  }

  private boundOwner(sessionId: string, source: SessionSourceRef): AgentReportOwner | null {
    const owner = this.reports.owner(sessionId);
    if (
      !owner ||
      owner.transcriptPath !== source.filePath ||
      (source.providerSessionId && source.providerSessionId !== owner.providerSessionId) ||
      !Number.isFinite(Date.parse(owner.startedAt))
    ) {
      return null;
    }
    return owner;
  }

  async capture(
    watch: ReportWatch,
    current: () => boolean,
    accepted: Stats | undefined,
    mode: ReportPass = 'change',
  ): Promise<void> {
    while (watch.active) await watch.active;
    if (!current()) return;
    const pass = this.read(watch, current, accepted, mode).catch(() => {
      // The next existing poll retries a transient read even if no provider writes again.
      watch.retry = true;
    });
    watch.active = pass;
    await pass;
    if (watch.active === pass) watch.active = undefined;
  }

  private agyPath(path: string, id: string | undefined): string {
    if (!id || !/^[\w-]+$/.test(id) || basename(path) !== id + '.db') {
      throw new Error('Unbound Antigravity conversation');
    }
    return this.agy.resolveJsonlPath(path, id);
  }

  private async pinHistory(
    watch: ReportWatch,
    owner: AgentReportOwner,
    live: () => boolean,
  ): Promise<void> {
    const { providerName, filePath, kind } = watch.source;
    const container = await this.paths.snapshotForRead(filePath, providerName, kind === 'file');
    if (!live()) return;
    const identity = fileIdentityOf(container.stat);
    const id = owner.providerSessionId ?? undefined;
    if (providerName === 'opencode') {
      if (!id) return;
      const { cursor } = readOpenCodeFinals(
        container.path,
        id,
        Date.parse(owner.startedAt),
        undefined,
        true,
      );
      if (fileIdentityOf(await stat(filePath)) !== identity || !live()) return;
      watch.db = cursor;
      watch.fence = false;
    } else {
      const log =
        providerName === 'agy'
          ? await this.paths.snapshotForRead(this.agyPath(container.path, id), providerName, true)
          : container;
      if (!log.anchors || !live()) return;
      watch.boundary = {
        path: log.path,
        identity: fileIdentityOf(log.stat),
        size: log.stat.size,
        anchors: log.anchors,
      };
      watch.observedSize = log.stat.size;
      watch.observedMtime = log.stat.mtimeMs;
    }
    watch.identity = identity;
  }

  private async read(
    watch: ReportWatch,
    current: () => boolean,
    accepted: Stats | undefined,
    mode: ReportPass,
  ): Promise<void> {
    const { source, sessionId } = watch;
    const { providerName, filePath } = source;
    if (accepted && !watch.identity) {
      // Keep the accepted generation even if the first validation or read fails.
      watch.identity = fileIdentityOf(accepted);
      if (source.kind === 'file') {
        watch.observedSize = accepted.size;
        watch.observedMtime = accepted.mtimeMs;
      }
    }
    const owner = this.boundOwner(sessionId, source);
    if (!sameOwner(watch.owner, owner)) {
      watch.owner = owner;
      watch.fence = true;
      watch.boundary = undefined;
      watch.file = undefined;
      watch.db = undefined;
      watch.retry = true;
    }
    if (!owner || (mode === 'poll' && !watch.retry)) return;
    const live = () => current() && sameOwner(owner, this.boundOwner(sessionId, source));
    const providerSessionId = owner.providerSessionId ?? undefined;
    watch.retry = true;
    if (watch.fence && !watch.boundary) {
      await this.pinHistory(watch, owner, live);
      if (!live()) return;
    }
    // Attachment never publishes. A fresh transcript stays unread until the
    // watcher accepts its first summary or body, including a retried seed.
    if (mode === 'attach') return;

    const path = await this.paths.validateForRead(filePath, providerName);
    if (!current()) return;
    const snapshot = await stat(path);
    if (!current()) return;
    if (accepted && source.kind === 'file' && !sameFileSnapshot(snapshot, accepted)) return;
    const identity = fileIdentityOf(snapshot);
    const logPath =
      providerName === 'agy'
        ? await this.paths.validateForRead(this.agyPath(path, providerSessionId), providerName)
        : path;
    const log = logPath === path ? snapshot : await stat(logPath);
    if (!live()) return;
    const replaced =
      (watch.identity !== undefined && watch.identity !== identity) ||
      (providerName !== 'opencode' &&
        watch.observedSize !== undefined &&
        (log.size < watch.observedSize ||
          (log.size === watch.observedSize && log.mtimeMs !== watch.observedMtime)));

    // Reconstruct the provider's partial-line and message-ID guards at the original
    // cutoff. An unproven prefix instead fences the current generation below.
    const logSource = { providerName, providerSessionId, filePath: logPath };
    const boundary = watch.boundary;
    if (
      !replaced &&
      boundary &&
      boundary.path === logPath &&
      boundary.identity === fileIdentityOf(log) &&
      boundary.size <= log.size
    ) {
      const { cursor } = await readFinalAnswerEvidence(logSource, {
        startAtEnd: true,
        endExclusive: boundary.size,
      });
      if (!live()) return;
      if (
        cursor.fileIdentity === boundary.identity &&
        anchorsEqual(cursor.anchors, boundary.anchors)
      ) {
        watch.file = cursor;
        watch.fence = false;
        watch.boundary = undefined;
      }
    }
    if (replaced) watch.fence = true;

    const startedAt = Date.parse(owner.startedAt);
    for (let i = 0; i < (mode === 'stop' ? STOP_WINDOWS : 1); i++) {
      let result;
      if (providerName === 'opencode') {
        if (!providerSessionId) return;
        result = readOpenCodeFinals(path, providerSessionId, startedAt, watch.db, watch.fence);
      } else {
        result = await readFinalAnswerEvidence(logSource, {
          cursor: watch.file,
          startAtEnd: watch.fence,
          endExclusive: log.size,
        });
      }
      if (!current()) return;
      if (fileIdentityOf(await stat(filePath)) !== identity) return;
      if (providerName !== 'opencode' && !sameFileSnapshot(await stat(logPath), log)) return;
      if (!live()) return;
      for (const final of result.finals) {
        if (Date.parse(final.completedAt) < startedAt) continue;
        if (
          this.reports.capture(owner, final) === null &&
          !sameOwner(owner, this.boundOwner(sessionId, source))
        ) {
          return;
        }
      }
      if (result.cursor && 'offset' in result.cursor) watch.file = result.cursor;
      else watch.db = result.cursor;
      watch.fence = false;
      watch.boundary = undefined;
      watch.identity = identity;
      watch.observedSize = log.size;
      watch.observedMtime = log.mtimeMs;
      watch.retry = result.hasMore;
      if (!result.hasMore) break;
    }
  }
}
