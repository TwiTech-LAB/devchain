import { Injectable } from '@nestjs/common';
import { ValidationError } from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import { OTHER_PROJECT, type ProjectChangeEntry } from './project-change-entry';
import {
  archiveBlockEpics,
  groupChanges,
  isArchivedLabel,
  jsonBytes,
  matchesTrack,
  MAX_STEP_BYTES,
  toStep,
  type ProjectChangeGroup,
} from './project-change-groups';
import { MAX_SCAN, ProjectChangeJournal, type GenerationReason } from './project-change-journal';
import { ProjectChangeLookup } from './project-change-lookup';
import {
  decodeCursor,
  decodeHandle,
  encodeCursor,
  encodeHandle,
  type ChangeTrackFilter,
} from './project-change-tokens';

const logger = createLogger('ProjectChangesReadService');

const UUIDS = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

/** Hard limit of every response, in compact JSON. */
export const MAX_RESPONSE_BYTES = 6 * 1024;
export const MAX_GROUPS = 30;
export const MAX_RANGE_IDS = 200;
/**
 * Where a page is cut, measured without labels. The rest of the response limit is for labels,
 * so a changed title never changes which facts a page holds.
 */
const PAGE_FACT_BYTES = 4 * 1024;
const MAX_LABEL_BYTES = 80;

/**
 * Typed by the kinds, so a new kind does not compile without a domain. Null: the kind reports
 * on the journal itself and covers no part of the project.
 */
const KIND_DOMAINS: Record<ProjectChangeEntry['kind'], string | null> = {
  quiet: null,
  epic: 'epics',
  track: 'tracks',
  session: 'sessions',
  report: 'owner_reports',
  question: 'agent_questions',
  agent: 'roster_and_authority',
  owner: 'roster_and_authority',
  team: 'roster_and_authority',
  activity: 'agent_activity',
  native_prompt: 'native_prompts',
  vault_request: 'vault_requests',
  message: 'message_failures',
  review: 'reviews',
  relation: 'relations',
  ownership: 'ownership_and_availability',
  automation: 'ownership_and_availability',
  review_request: 'review_requests',
  provider_limit: 'provider_limits',
};

const COVERAGE = {
  version: 7,
  domains: [...new Set(Object.values(KIND_DOMAINS).filter((domain) => domain !== null))],
  notCovered: [
    'permission_prompts_of_other_providers',
    'codex_menus_and_missing_log_questions',
    'copilot_plan_limit_trust_login_and_missing_log_prompts',
    'agy_plan_limit_trust_login_and_missing_log_prompts',
    'opencode_permissions_plan_limit_trust_login_and_missing_log_prompts',
    'opencode_v1_prompts',
    // Its hook was lost, or DevChain started after it.
    'claude_prompts_not_seen',
    // Apart from a usage limit, a watcher match is the one signal, and only when the project
    // defines such a watcher.
    'provider_stalls_without_watcher_match',
    'worktrees_and_git_coordinator',
    'project_rename',
    'status_definitions',
    'home_only_sync_state',
    'questions_and_reports_before_restart',
    'review_findings',
    'review_request_derived_states',
    'native_prompts_of_unknown_sessions',
  ],
};

const RECIPE =
  'Keep cursor. Run the recover reads. Then read changes with after=cursor and match them to the baseline by ID. Store a new cursor only after you handled its page.';

export interface ProjectChangesQuery {
  after?: string;
  /** `all` (default), `main` or a track ID. The track does not have to exist any more. */
  track?: ChangeTrackFilter;
  /** Lowers the number of groups of a page. */
  limit?: number;
  /** A handle of an `epic_bulk` group. The other fields have no effect with it. */
  range?: string;
}

export interface ProjectChangesRecoveryRead {
  operation: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
}

export interface ProjectChangesPage {
  outcome: 'changes';
  cursor: string;
  groups: ProjectChangeGroup[];
  hasMore: boolean;
  /** Names of the status and agent IDs in `groups`. Absent when they do not fit. */
  labels?: Record<string, string>;
}

export interface ProjectChangesReset {
  outcome: 'reset';
  reason: 'bootstrap' | 'evicted' | GenerationReason;
  cursor: string;
  coverage: typeof COVERAGE;
  /** ISO time of the last recorded change, or null when unknown. */
  lastChangeAt: string | null;
  recover: ProjectChangesRecoveryRead[];
  recipe?: string;
}

export type ProjectChangesRange =
  | { outcome: 'range'; ids: string[]; next?: string }
  | { outcome: 'range'; unavailable: true; recover: ProjectChangesRecoveryRead[] };

export type ProjectChangesResult =
  | { outcome: 'unchanged' }
  | ProjectChangesPage
  | ProjectChangesReset
  | ProjectChangesRange;

function cutLabel(label: string): string {
  // Stream mode leaves out a character that the byte limit splits.
  return new TextDecoder().decode(Buffer.from(label).subarray(0, MAX_LABEL_BYTES), {
    stream: true,
  });
}

function listEpics(projectId: string, track: ChangeTrackFilter): ProjectChangesRecoveryRead {
  return { operation: 'epics.list', query: { projectId, type: 'all', track } };
}

/** Turns the change journal of a project into resumable pages. It keeps no reader state. */
@Injectable()
export class ProjectChangesReadService {
  constructor(
    private readonly journal: ProjectChangeJournal,
    private readonly lookup: ProjectChangeLookup,
  ) {}

  async read(projectId: string, query: ProjectChangesQuery = {}): Promise<ProjectChangesResult> {
    this.journal.markRead(projectId);
    if (query.range !== undefined) return this.readRange(projectId, query.range);
    const track = query.track ?? 'all';
    if (query.after === undefined) return this.reset(projectId, track, 'bootstrap');

    const after = decodeCursor(projectId, track, query.after);
    const scan = this.journal.readAfter(projectId, after.generation, after.seq);
    if (scan.position === 'future') throw new ValidationError('Invalid after cursor.');
    if (scan.position === 'evicted') return this.reset(projectId, track, 'evicted');
    if (scan.position === 'other_generation') return this.reset(projectId, track, scan.reason);
    if (scan.entries.length === 0) return { outcome: 'unchanged' };

    const statuses = await this.lookup.statusLabels(projectId);
    const page = this.cutPage(projectId, track, scan, archivedStatuses(statuses), query.limit);
    return page
      ? this.withLabels(projectId, await this.withoutForeignIds(projectId, page), statuses)
      : this.reset(projectId, track, 'continuity_lost');
  }

  /**
   * Returns a check for a reader that waits at `query.after`: whether a read can now give it a
   * change or a reset. The check is synchronous and examines each entry once, so it can run on
   * every append.
   */
  arrivals(
    projectId: string,
    { after, track = 'all' }: Pick<ProjectChangesQuery, 'track'> & { after: string },
  ): () => boolean {
    const { generation, seq } = decodeCursor(projectId, track, after);
    let examined = seq;
    return () => {
      for (;;) {
        if (!this.journal.hasGeneration(projectId, generation)) return true;
        const scan = this.journal.readAfter(projectId, generation, examined);
        if (scan.floor > seq || scan.entries.some((entry) => matchesTrack(entry, track))) {
          return true;
        }
        examined += scan.entries.length;
        if (examined >= scan.head) return false;
      }
    };
  }

  /** The page after the cursor, without labels. Null when its first fact does not fit. */
  private cutPage(
    projectId: string,
    track: ChangeTrackFilter,
    scan: { entries: ProjectChangeEntry[]; generation: string; head: number },
    archived: ReadonlySet<string>,
    limit = MAX_GROUPS,
  ): ProjectChangesPage | null {
    const { entries, generation, head } = scan;
    const visible = entries.filter((entry) => matchesTrack(entry, track));
    const scanned = entries[entries.length - 1].seq;
    const maxGroups = Math.max(1, Math.min(limit, MAX_GROUPS));

    const pageOf = (count: number): ProjectChangesPage => {
      // Skips the entries of other tracks up to the next fact that is not in this page.
      const seq = count < visible.length ? visible[count].seq - 1 : scanned;
      return {
        outcome: 'changes',
        cursor: encodeCursor(projectId, { generation, seq, track }),
        groups: groupChanges(visible.slice(0, count), archived, (block) =>
          encodeHandle(projectId, { generation, ...block, from: block.first }),
        ),
        hasMore: seq < head,
      };
    };
    const fits = (page: ProjectChangesPage) =>
      page.groups.length <= maxGroups && jsonBytes(page) <= PAGE_FACT_BYTES;

    const oversized = visible.findIndex(
      (entry) => entry.kind !== 'quiet' && jsonBytes(toStep(entry)) > MAX_STEP_BYTES,
    );
    if (oversized === 0) return null;
    const all = pageOf(oversized === -1 ? visible.length : oversized);
    if (visible.length === 0 || fits(all)) return all;

    let page = pageOf(1);
    if (!fits(page)) return jsonBytes(page) <= MAX_RESPONSE_BYTES ? page : null;
    // A bulk block can make a longer prefix smaller, so this finds a prefix that fits and whose
    // next one does not. It is not always the longest one.
    let low = 1;
    let high = oversized === -1 ? visible.length : oversized;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      const candidate = pageOf(middle);
      if (fits(candidate)) {
        low = middle;
        page = candidate;
      } else {
        high = middle;
      }
    }
    return page;
  }

  /**
   * The operator result check does not look at the rows of this read, so nothing after this
   * finds an ID that a writer should have left out.
   */
  private async withoutForeignIds(
    projectId: string,
    page: ProjectChangesPage,
  ): Promise<ProjectChangesPage> {
    const foreign = await this.findForeignIds(projectId, page.groups);
    const isForeign = (text: string) => uuidsIn(text).some((id) => foreign.has(id));
    const found = page.groups.filter((group) => isForeign(JSON.stringify(group)));
    if (found.length === 0) return page;
    this.reportForeignIds(projectId, found);
    const groups = JSON.parse(JSON.stringify(page.groups), (_key, value: unknown) =>
      typeof value === 'string' && isForeign(value) ? OTHER_PROJECT : value,
    ) as ProjectChangeGroup[];
    return { ...page, groups };
  }

  /** Fails when the lookup fails: no answer leaves this service without the check. */
  private async findForeignIds(projectId: string, content: unknown): Promise<ReadonlySet<string>> {
    const ids = new Set(uuidsIn(JSON.stringify(content)));
    return ids.size > 0 ? this.lookup.foreignIds(projectId, [...ids]) : ids;
  }

  /** The IDs stay out of the log. The kinds lead to the writer. */
  private reportForeignIds(
    projectId: string,
    groups: ReadonlyArray<Pick<ProjectChangeGroup, 'kind'>>,
  ): void {
    logger.warn(
      {
        code: 'FOREIGN_ID_IN_PROJECT_CHANGES',
        projectId,
        kinds: [...new Set(groups.map(({ kind }) => kind))],
      },
      'Hid the ID of another project in a project change',
    );
  }

  private async withLabels(
    projectId: string,
    page: ProjectChangesPage,
    statuses: ReadonlyMap<string, string>,
  ): Promise<ProjectChangesPage> {
    const epicIds: string[] = [];
    const agentIds = new Set<string>();
    const names = new Map<string, string>();
    const addStatus = (id: string | null | undefined) => {
      const label = id && statuses.get(id);
      if (id && label) names.set(id, cutLabel(label));
    };
    for (const group of page.groups) {
      if (group.kind === 'epic_bulk') {
        for (const { from, to } of group.moves) [from, to].forEach(addStatus);
        continue;
      }
      if (group.kind === 'quiet') continue;
      if (group.kind === 'activity') {
        agentIds.add(group.ref);
        continue;
      }
      if (group.kind === 'epic') epicIds.push(group.ref);
      if (group.kind === 'agent') agentIds.add(group.ref);
      for (const { status, assignee, owner, agentId, sender, recipient } of group.steps) {
        // The status of a track is an enum value, so it has no label.
        if (group.kind === 'epic') [status?.from, status?.to].forEach(addStatus);
        // A marker such as `operator` or `other_project` has no agent row, so it gets no label.
        const ids = [assignee?.from, assignee?.to, owner?.from, owner?.to];
        for (const id of [...ids, agentId, sender, recipient]) if (id) agentIds.add(id);
      }
    }
    const [titles, agents] = await Promise.all([
      epicIds.length > 0 ? this.lookup.epicTitles(projectId, epicIds) : new Map<string, string>(),
      agentIds.size > 0
        ? this.lookup.agentNames(projectId, [...agentIds])
        : new Map<string, string>(),
    ]);
    for (const id of agentIds) {
      const name = agents.get(id);
      if (name) names.set(id, cutLabel(name));
    }
    const labelled: ProjectChangesPage = {
      ...page,
      groups: page.groups.map((group) => {
        const title = group.kind === 'epic' ? titles.get(group.ref) : undefined;
        if (group.kind !== 'epic' || !title) return group;
        const { kind, ref, track, ...content } = group;
        return { kind, ref, track, title: cutLabel(title), ...content };
      }),
      ...(names.size > 0 && { labels: Object.fromEntries(names) }),
    };
    return jsonBytes(labelled) <= MAX_RESPONSE_BYTES ? labelled : page;
  }

  private async readRange(projectId: string, value: string): Promise<ProjectChangesRange> {
    const handle = decodeHandle(projectId, value);
    const { generation, first, last, from, block } = handle;
    // A page never scans more, so no real block is longer.
    if (last - first >= MAX_SCAN) throw new ValidationError('Invalid range handle.');
    const scan = this.journal.readAfter(projectId, generation, first - 1, last - first + 1);
    if (scan.position === 'future' || (scan.position === 'ok' && last > scan.head)) {
      throw new ValidationError('Invalid range handle.');
    }
    const epics =
      scan.position === 'ok'
        ? archiveBlockEpics(
            scan.entries,
            block,
            archivedStatuses(await this.lookup.statusLabels(projectId)),
          )
        : null;
    const unavailable: ProjectChangesRange = {
      outcome: 'range',
      unavailable: true,
      recover: [listEpics(projectId, 'all')],
    };
    if (!epics) return unavailable;

    const answer = async (ids: string[], next?: string): Promise<ProjectChangesRange> => {
      const foreign = await this.findForeignIds(projectId, ids);
      const own = ids.filter((id) => !foreign.has(id));
      if (own.length < ids.length) this.reportForeignIds(projectId, [{ kind: 'epic_bulk' }]);
      return { outcome: 'range', ids: own, ...(next && { next }) };
    };
    const ids: string[] = [];
    const nextAt = (seq: number) => encodeHandle(projectId, { ...handle, from: seq });
    let bytes = jsonBytes({ outcome: 'range', ids, next: nextAt(last) });
    for (const [id, seq] of epics) {
      if (seq < from) continue;
      bytes += jsonBytes(id) + 1;
      if (ids.length === MAX_RANGE_IDS || bytes > MAX_RESPONSE_BYTES) {
        return ids.length > 0 ? answer(ids, nextAt(seq)) : unavailable;
      }
      ids.push(id);
    }
    return answer(ids);
  }

  private async reset(
    projectId: string,
    track: ChangeTrackFilter,
    reason: ProjectChangesReset['reason'],
  ): Promise<ProjectChangesReset> {
    // The epics of a removed track are in Main, and a scoped caller cannot name that track.
    const live =
      track === 'all' || track === 'main' || (await this.lookup.hasTrack(projectId, track));
    const { generation, head } = this.journal.readAfter(projectId, null, 0);
    const recoverable = live ? track : 'main';
    const changedAt = this.journal.lastChangeAt(projectId);
    return {
      outcome: 'reset',
      reason,
      cursor: encodeCursor(projectId, { generation, seq: head, track }),
      coverage: COVERAGE,
      lastChangeAt: changedAt === null ? null : new Date(changedAt).toISOString(),
      recover: [
        { operation: 'projects.get-progress', params: { id: projectId } },
        { operation: 'questions.list', params: { projectId } },
        listEpics(projectId, recoverable),
        {
          operation: 'analytics.list-open-reviews',
          query: { projectId, track: recoverable },
        },
        { operation: 'tracks.list', query: { projectId } },
        { operation: 'sessions.list', query: { projectId } },
      ],
      ...(reason === 'bootstrap' && { recipe: RECIPE }),
    };
  }
}

const uuidsIn = (text: string): string[] => text.match(UUIDS) ?? [];

function archivedStatuses(labels: ReadonlyMap<string, string>): ReadonlySet<string> {
  return new Set([...labels].filter(([, label]) => isArchivedLabel(label)).map(([id]) => id));
}
