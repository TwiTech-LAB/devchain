import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { ValidationError } from '../../../common/errors/error-types';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { SessionRowStore, type AgentReportOwner } from '../../storage/sessions/session-row.store';
import {
  type FinalAnswer,
  isReportIdentifier,
  isReportText,
  redactReportText,
  summarizeReport,
} from './agent-report-text';

export type { AgentReportOwner };

type Scope = Pick<AgentReportOwner, 'projectId' | 'trackId' | 'agentId' | 'sessionId'>;

export type AgentReport = Scope & FinalAnswer & { reportId: string };
export type AgentReportItem = Omit<AgentReport, 'text'> & { summary: string; truncated: boolean };

export interface AgentReportPage {
  items: AgentReportItem[];
  nextCursor: string;
  hasMore: boolean;
  reset?: true;
}

interface Entry {
  report: AgentReport;
  excerpt: ReturnType<typeof summarizeReport>;
  startedAt: string;
  sequence: number;
  bytes: number;
}

const MAX_REPORTS = 256;
const MAX_BYTES = 16 * 1024 * 1024;
const PAGE_SIZE = 5;

function matches(owner: AgentReportOwner | null, scope: Scope, startedAt: string): boolean {
  return (
    owner !== null &&
    owner.projectId === scope.projectId &&
    owner.trackId === scope.trackId &&
    owner.agentId === scope.agentId &&
    owner.sessionId === scope.sessionId &&
    owner.startedAt === startedAt
  );
}

// A live capture must also match its source. Retained replies survive a rollback.
export function matchesReportBinding(
  current: AgentReportOwner | null,
  expected: AgentReportOwner,
): boolean {
  return (
    current !== null &&
    matches(current, expected, expected.startedAt) &&
    current.providerSessionId === expected.providerSessionId &&
    current.transcriptPath === expected.transcriptPath
  );
}

class ProjectHistory {
  private readonly projectKey: string;
  private readonly generation = randomUUID();
  sequence = 0;
  evictedThrough = 0;

  constructor(projectId: string) {
    this.projectKey = createHash('sha256').update(projectId).digest('base64url');
  }

  cursor(sequence: number): string {
    return [this.projectKey, this.generation, sequence].join('.');
  }

  readAfter(cursor?: string): number | null {
    if (cursor === undefined) return 0;
    const match =
      cursor.length <= 256 &&
      /^([\w-]{43})\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.(0|[1-9]\d{0,15})$/.exec(
        cursor,
      );
    if (!match || match[1] !== this.projectKey) {
      throw new ValidationError('Invalid reportsAfter cursor.');
    }
    const after = Number(match[3]);
    if (!Number.isSafeInteger(after)) throw new ValidationError('Invalid reportsAfter cursor.');
    if (match[2] !== this.generation || after < this.evictedThrough) return null;
    if (after > this.sequence) throw new ValidationError('Invalid reportsAfter cursor.');
    return after;
  }
}

@Injectable()
export class AgentReportStore {
  private readonly entries: Entry[] = [];
  private readonly histories = new Map<string, ProjectHistory>();
  private bytes = 0;

  constructor(
    private readonly rows: SessionRowStore,
    private readonly journal: ProjectChangeJournal,
  ) {}

  owner(sessionId: string): AgentReportOwner | null {
    return this.rows.getAgentReportOwner(sessionId);
  }

  capture(owner: AgentReportOwner, { turnId, completedAt, text }: FinalAnswer): string | null {
    const { projectId, trackId, agentId, sessionId, startedAt } = owner;
    if (!matchesReportBinding(this.owner(sessionId), owner)) return null;
    if (!isReportIdentifier(turnId) || !isReportText(text)) return null;
    const time = Date.parse(completedAt);
    if (!Number.isFinite(time)) return null;

    const duplicate = this.entries.find(
      (entry) => entry.report.turnId === turnId && matches(owner, entry.report, entry.startedAt),
    );
    if (duplicate) return duplicate.report.reportId;

    const report: AgentReport = {
      projectId,
      trackId,
      agentId,
      sessionId,
      turnId,
      reportId: randomUUID(),
      completedAt: new Date(time).toISOString(),
      text: redactReportText(text),
    };
    const excerpt = summarizeReport(report.text);
    const bytes = Buffer.byteLength(JSON.stringify({ report, startedAt, excerpt }));
    if (bytes > MAX_BYTES) return null;
    const history = this.history(projectId);
    this.entries.push({ report, startedAt, excerpt, bytes, sequence: ++history.sequence });
    this.bytes += bytes;
    while (this.entries.length > MAX_REPORTS || this.bytes > MAX_BYTES) {
      const oldest = this.entries.shift()!;
      this.bytes -= oldest.bytes;
      this.history(oldest.report.projectId).evictedThrough = oldest.sequence;
    }
    this.journal.append(projectId, {
      kind: 'report',
      code: 'captured',
      ref: report.reportId,
      trackId,
      related: { agentId, sessionId, turnId },
    });
    return report.reportId;
  }

  page(projectId: string, reportsAfter?: string): AgentReportPage {
    const history = this.history(projectId);
    const after = history.readAfter(reportsAfter);
    const items: AgentReportItem[] = [];
    const owners = new Map<string, AgentReportOwner | null>();
    let last = history.sequence;
    let hasMore = false;
    for (const { report, excerpt, startedAt, sequence } of this.entries) {
      if (report.projectId !== projectId || sequence <= (after ?? 0)) continue;
      const { sessionId } = report;
      if (!owners.has(sessionId)) owners.set(sessionId, this.owner(sessionId));
      if (!matches(owners.get(sessionId) ?? null, report, startedAt)) continue;
      if (items.length === PAGE_SIZE) {
        hasMore = true;
        break;
      }
      const { text: _text, ...identity } = report;
      items.push({ ...identity, ...excerpt });
      last = sequence;
    }
    return {
      items,
      hasMore,
      nextCursor: history.cursor(last),
      ...(after === null && { reset: true }),
    };
  }

  get(projectId: string, sessionId: string, reportId: string): AgentReport | null {
    const entry = this.entries.find(
      ({ report }) =>
        report.projectId === projectId &&
        report.sessionId === sessionId &&
        report.reportId === reportId,
    );
    if (!entry || !matches(this.owner(sessionId), entry.report, entry.startedAt)) return null;
    return { ...entry.report };
  }

  private history(projectId: string): ProjectHistory {
    const existing = this.histories.get(projectId);
    if (existing) return existing;
    // Empty projects also issue cursors. Bound their metadata without losing a retained timeline.
    if (this.histories.size > MAX_REPORTS) {
      for (const [id, history] of this.histories) {
        if (history.evictedThrough === history.sequence) {
          this.histories.delete(id);
          break;
        }
      }
    }
    const history = new ProjectHistory(projectId);
    this.histories.set(projectId, history);
    return history;
  }
}
