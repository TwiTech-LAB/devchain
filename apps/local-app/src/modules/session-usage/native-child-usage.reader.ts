import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { TranscriptPathValidator } from '../session-reader/services/transcript-path-validator.service';
import {
  PRICING_SERVICE,
  type PricingServiceInterface,
} from '../session-reader/services/pricing.interface';
import type { ClaudeContinuationState } from '../session-reader/parsers/claude-turn-evidence';
import { SessionUsageStore } from '../storage/sessions/session-usage.store';
import { NATIVE_CHILD_PROVIDERS, type UsageSource } from './usage-source';
import { USAGE_LIMITATIONS as L } from './usage-limitations';
import { ChildTotals, usageRow, type ChildModelUsage } from './native-child-models';
import {
  claudeChild,
  codexChild,
  type ChildRequest,
  type ChildSummary,
} from './native-child-jsonl';
import { walkOpencodeChildren, MAX_CHILD_DEPTH } from './native-child-opencode';
import {
  filesIn,
  locateCodex,
  remember,
  type CachedMiss,
  type CachedRollout,
} from './native-child-paths';

export interface NativeChildSource extends UsageSource {
  links?: readonly string[];
  inlineRequests?: ClaudeContinuationState['inlineRequests'];
}
interface ChildResult extends Pick<ChildSummary, 'requests' | 'counter' | 'evidence'> {
  key: string;
  models: ChildModelUsage[];
  ok: boolean;
  /** Claude requests copied into the parent transcript that no child file holds. */
  inline?: true;
  /** The Codex thread whose rollout links this child. */
  parent?: string;
}
/** A gap that one child or link explains, keyed by its id. */
export interface ChildGap {
  code: string;
  key: string;
  /** The Codex thread whose rollout holds the unlocated link. */
  parent?: string;
}
export interface ChildLedger {
  ok: boolean;
  /**
   * Discovery failed or the deadline passed. Display keeps its earlier ledger.
   * Strict captures can still use the children discovered before the deadline.
   */
  failed?: true;
  revision: string;
  count: number;
  models: ChildModelUsage[];
  /** Every code: `general` plus the codes of `gaps`. */
  limitations: string[];
  /** Codes that no single child or link explains. */
  general: string[];
  gaps: ChildGap[];
  children: ChildResult[];
}

/** Ledger key of inline Claude requests that carry no `agentId`. */
const UNKNOWN_AGENT = '';

/**
 * Distinct readable agents. One agent can appear twice (its file and its inline records), and
 * inline requests with no agent identity may belong to any known agent, so they count as one
 * agent only when no known agent exists.
 */
function agentCount(children: ChildResult[]) {
  const keys = new Set(children.filter((c) => c.ok).map((c) => c.key));
  if (keys.size > 1) keys.delete(UNKNOWN_AGENT);
  return keys.size;
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function version(path: string, s: Stats) {
  return [path, s.dev, s.ino, s.size, s.mtimeMs];
}
type Located = { id: string; parent: string; path: string };
type Loaded = { key: string; revision: string; summary?: ChildSummary; modified?: number };
/** Records a child and says whether its summary is usable in this mode. */
type RecordChild = (child: Loaded, source?: Pick<ChildResult, 'inline' | 'parent'>) => boolean;

@Injectable()
export class NativeChildUsageReader {
  private readonly cache = new Map<string, ChildSummary>();
  /** The cached revision of each child: a summary lists every request, so older ones go. */
  private readonly latest = new Map<string, string>();
  private readonly paths = new Map<string, CachedRollout>();
  private readonly misses = new Map<string, CachedMiss>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly validator: TranscriptPathValidator,
    private readonly store: SessionUsageStore,
    @Inject(PRICING_SERVICE) private readonly pricing: PricingServiceInterface,
  ) {}

  private cached(key: string) {
    const hit = this.cache.get(key);
    if (hit) remember(this.cache, key, hit);
    return hit;
  }

  private keep(child: string, revision: string, summary: ChildSummary) {
    const previous = this.latest.get(child);
    if (previous && previous !== revision) this.cache.delete(previous);
    remember(this.cache, revision, summary);
    remember(this.latest, child, revision);
  }

  // The four slots are shared across watcher ticks and concurrent foreground reads.
  private async load(
    file: Located,
    provider: 'claude' | 'codex',
    signal: AbortSignal,
    inline?: ReadonlySet<string>,
    inlineRevision?: string,
  ): Promise<Loaded> {
    if (this.active >= 4) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    const { id: key, parent, path } = file;
    let revision = path;
    try {
      signal.throwIfAborted();
      const snapshot = await this.validator.snapshotForRead(path, provider);
      signal.throwIfAborted();
      if (snapshot.path !== path) throw new Error('Unexpected child file alias');
      revision = digest([provider, parent, key, version(path, snapshot.stat), inlineRevision]);
      const cached = this.cached(revision);
      if (cached) return { key, revision, summary: cached, modified: snapshot.stat.mtimeMs };
      const summary = await (provider === 'claude'
        ? claudeChild(path, snapshot.stat.size, signal, this.pricing, parent, key, inline)
        : codexChild(path, snapshot.stat.size, signal, this.pricing, parent, key));
      this.keep(path, revision, summary);
      return { key, revision, summary, modified: snapshot.stat.mtimeMs };
    } catch {
      return { key, revision };
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  // Reserve every discovered key before awaiting I/O. A deadline leaves unread files
  // as gaps so a restore can defer their baselines until the first successful read.
  private async loadBatch(
    files: Located[],
    provider: 'claude' | 'codex',
    signal: AbortSignal,
    expired: Promise<void>,
    keys?: ReadonlySet<string>,
  ): Promise<Loaded[]> {
    const revision = keys ? digest([...keys]) : undefined;
    const slots: Loaded[] = files.map(({ id, path }) => ({ key: id, revision: path }));
    const reads = files.map(async (file, index) => {
      const loaded = await this.load(file, provider, signal, keys, revision);
      if (!signal.aborted) slots[index] = loaded;
    });
    await Promise.race([Promise.all(reads), expired]);
    return slots;
  }

  /** Absolute epoch-ms deadline, shared by discovery and all descendants. */
  async read(
    source: NativeChildSource,
    mode: 'display' | 'strict' = 'display',
    deadline = Date.now() + 2500,
  ): Promise<ChildLedger> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(0, Math.min(2147483647, deadline - Date.now())),
    );
    try {
      const expired = new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return await this.collect(source, mode, deadline, controller.signal, expired);
    } finally {
      clearTimeout(timer);
    }
  }

  private async collect(
    source: NativeChildSource,
    mode: 'display' | 'strict',
    deadline: number,
    signal: AbortSignal,
    expired: Promise<void>,
  ): Promise<ChildLedger> {
    const provider = source.providerName.toLowerCase();
    const limitations = new Set<string>();
    const gaps: ChildGap[] = [];
    const children: ChildResult[] = [];
    const revisions: unknown[] = [];
    const total = new ChildTotals(this.pricing);
    const add: RecordChild = ({ key, summary, revision }, from) => {
      revisions.push([key, revision, !!summary]);
      if (summary?.ignored) return false;
      if (mode === 'strict' && summary?.torn) summary = undefined;
      if (!summary) limitations.add(L.childUnreadable);
      // A Codex child's own records explain its gap. An OpenCode depth gap hides
      // descendants that can grow while this child does not.
      if (summary?.partial && provider === 'codex') gaps.push({ code: L.childrenPartial, key });
      else if (summary?.partial) limitations.add(L.childrenPartial);
      const models = summary?.models.map((row) => ({ ...row })) ?? [];
      for (const row of models) total.merge(row);
      // Only a capture credits requests by identity; display keeps its per-model ledger.
      const { requests, counter, evidence } = mode === 'strict' ? (summary ?? {}) : {};
      children.push({ key, models, ok: !!summary, requests, counter, evidence, ...from });
      return !!summary;
    };
    const finish = (failed = false): ChildLedger => ({
      ...(failed && { failed: true }),
      ok: mode === 'display' || !limitations.has(L.childUnreadable),
      revision: digest([revisions, [...limitations], gaps]),
      count: agentCount(children),
      models: total.models(),
      limitations: [...new Set([...limitations, ...gaps.map((gap) => gap.code)])],
      general: [...limitations],
      gaps,
      children,
    });
    if (
      !source.transcriptPath ||
      !NATIVE_CHILD_PROVIDERS.includes(provider) ||
      (provider === 'codex' && !source.links?.length)
    )
      return finish();
    // Inline request keys that a loaded Claude file holds.
    const held = new Set<string>();
    let discoveryFailed = false;
    try {
      if (Date.now() >= deadline) throw new Error('Child read deadline');
      const snapshot = await Promise.race([
        this.validator.snapshotForRead(source.transcriptPath, provider),
        expired,
      ]);
      if (!snapshot) throw new Error('Child read deadline');
      const { path, stat } = snapshot;
      if (provider === 'claude') {
        await this.readClaude(path, source.inlineRequests, signal, add, expired, held);
      } else if (provider === 'codex') {
        await this.readCodex(
          path,
          stat.mtimeMs,
          source,
          signal,
          add,
          expired,
          (reason, id, parent) => {
            if (reason === L.childUnlocated) gaps.push({ code: reason, key: id, parent });
            else limitations.add(reason);
            revisions.push([id, reason]);
          },
        );
      } else if (source.providerSessionId) {
        walkOpencodeChildren(
          path,
          source.providerSessionId,
          deadline,
          this.pricing,
          (key, token, read) => {
            const revision = digest([version(path, stat), token]);
            try {
              const cached = this.cached(revision);
              const summary = cached ?? read();
              if (!cached) this.keep(digest([path, key]), revision, summary);
              add({ key, revision, summary });
            } catch {
              add({ key, revision });
            }
          },
        );
      }
      // Strict reads keep a complete list with gaps when only file loads timed out.
      // Display retains its previous snapshot on any timeout.
      if (mode === 'display') signal.throwIfAborted();
    } catch {
      limitations.add(L.childUnreadable);
      discoveryFailed = true;
    }
    // Inline copies come from the parent's own read, so a failed discovery keeps them.
    if (provider === 'claude') this.addInline(source.inlineRequests, held, add);
    return finish(discoveryFailed);
  }

  private async readClaude(
    path: string,
    inline: NativeChildSource['inlineRequests'],
    signal: AbortSignal,
    add: RecordChild,
    expired: Promise<void>,
    held: Set<string>,
  ) {
    const session = basename(path, '.jsonl');
    if (!session || session === '.' || session === '..') throw new Error('Invalid Claude session');
    const folder = join(dirname(path), session, 'subagents');
    // Without the .jsonl suffix the session directory would be the transcript file itself.
    const names = path.endsWith('.jsonl') ? await Promise.race([filesIn(folder), expired]) : [];
    if (!names) throw new Error('Child read deadline');
    const files = names
      .filter((name) => /^agent-.+\.jsonl$/.test(name))
      .map((name) => ({ path: join(folder, name), parent: session, id: name.slice(6, -6) }));
    signal.throwIfAborted();
    const bound = files.length
      ? this.store.boundTranscriptPathsSync(files.map((f) => f.path))
      : new Set<string>();
    const keys = inline?.size
      ? new Set([...inline.values()].map((r) => r.key).filter(Boolean))
      : undefined;
    const loaded = await this.loadBatch(
      files.filter((f) => !bound.has(f.path)),
      'claude',
      signal,
      expired,
      keys,
    );
    // A file that fails the read cannot show which inline copies it holds, so they stay.
    for (const child of loaded)
      if (add(child)) for (const key of child.summary?.matchedInline ?? []) held.add(key);
  }

  /** Adds the inline requests that no loaded file holds, grouped by the agent that made them. */
  private addInline(
    inline: NativeChildSource['inlineRequests'],
    held: ReadonlySet<string>,
    add: RecordChild,
  ) {
    if (!inline?.size) return;
    const rest = new Map<string, { totals: ChildTotals; requests: ChildRequest[] }>();
    for (const [index, row] of inline) {
      if (row.key && held.has(row.key)) continue;
      const agent = row.agent ?? UNKNOWN_AGENT;
      if (!rest.has(agent))
        rest.set(agent, { totals: new ChildTotals(this.pricing), requests: [] });
      const group = rest.get(agent)!;
      group.totals.add(row.model, row.counts, row.at);
      group.requests.push({
        id: row.key || 'inline#' + index,
        row: usageRow(row.model, row.counts, row.at),
        copy: true,
      });
    }
    for (const [key, { totals, requests }] of rest) {
      const models = totals.models();
      if (models.length)
        add(
          { key, revision: digest([key, models]), summary: { models, requests } },
          { inline: true },
        );
    }
  }

  private async readCodex(
    path: string,
    modified: number,
    source: NativeChildSource,
    signal: AbortSignal,
    add: RecordChild,
    expired: Promise<void>,
    gap: (reason: string, id: string, parent?: string) => void,
  ) {
    const root = source.providerSessionId;
    if (!root) throw new Error('Missing parent identity');
    const seen = new Set([root]);
    const queue = [{ path, modified, parent: root, links: source.links ?? [], depth: 1 }];
    for (const node of queue) {
      signal.throwIfAborted();
      const ids = [...new Set(node.links)].filter((id) => !seen.has(id));
      if (!ids.length) continue;
      if (node.depth > MAX_CHILD_DEPTH) {
        gap(L.childrenPartial, node.parent);
        continue;
      }
      const paths = await Promise.race([
        locateCodex(node.path, node.modified, ids, this.paths, this.misses, signal),
        expired,
      ]);
      if (!paths) throw new Error('Child read deadline');
      const files: Located[] = [];
      for (const id of ids) {
        const childPath = paths.get(id);
        if (!childPath) gap(L.childUnlocated, id, node.parent);
        else files.push({ parent: node.parent, id, path: childPath });
      }
      const loaded = await this.loadBatch(files, 'codex', signal, expired);
      for (const child of loaded) {
        add(child, { parent: node.parent });
        if (child.summary?.ignored) continue;
        seen.add(child.key);
        if (child.summary?.links?.length && child.modified !== undefined) {
          queue.push({
            parent: child.key,
            links: child.summary.links,
            modified: child.modified,
            path: paths.get(child.key)!,
            depth: node.depth + 1,
          });
        }
      }
    }
  }
}
