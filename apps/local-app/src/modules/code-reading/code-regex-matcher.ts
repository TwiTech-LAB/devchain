import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import { CodeReadingError } from './code-reading.service';
import {
  MatchTimeoutError,
  searchFlags,
  wholeWordSource,
  type CodeSearchQuery,
  type LineMatch,
  type LineMatcher,
} from './code-search';

/*
 * A caller's regular expression runs in a worker thread, so a pattern that backtracks
 * without end can be stopped and the server thread stays free. Accepted risk: each
 * running regex search can use one processor core until its time limit.
 *
 * The worker receives only masked text and the pattern as message data. Its script
 * requires only `node:worker_threads`, so the packed CLI needs nothing more.
 */
const MATCH_LOOP = `
const { parentPort, workerData } = require('node:worker_threads');
const pattern = new RegExp(workerData.source, workerData.flags);
parentPort.on('message', ({ id, lines, from, limit, count }) => {
  const matches = [];
  let found = 0;
  for (let index = from - 1; index < lines.length && found < limit; index++) {
    const match = pattern.exec(lines[index]);
    if (match === null) continue;
    found++;
    if (!count) matches.push([index + 1, match.index, match[0].length]);
  }
  parentPort.postMessage(count ? { id, count: found } : { id, matches });
});
`;

interface MatchRequest {
  lines: readonly string[];
  from: number;
  limit: number;
  count: boolean;
}

type MatchReply =
  | { id: number; count: number }
  | { id: number; matches: [number, number, number][] };

export const INVALID_PATTERN_REASON =
  'The text is not a valid JavaScript regular expression (it is matched with the u flag).';

/** Matches the lines of one file at a time in the worker of one search call. */
class RegexLineMatcher implements LineMatcher {
  #worker: Worker | null = null;
  #next = 0;

  constructor(
    private readonly source: string,
    private readonly flags: string,
    private readonly live: Set<RegexLineMatcher>,
  ) {}

  async count(lines: readonly string[], timeoutMs: number): Promise<number> {
    const reply = await this.request({ lines, from: 1, limit: Infinity, count: true }, timeoutMs);
    return 'count' in reply ? reply.count : 0;
  }

  async find(
    lines: readonly string[],
    from: number,
    limit: number,
    timeoutMs: number,
  ): Promise<LineMatch[]> {
    const reply = await this.request({ lines, from, limit, count: false }, timeoutMs);
    return 'matches' in reply
      ? reply.matches.map(([line, column, length]) => ({ line, column, length }))
      : [];
  }

  async close(): Promise<void> {
    const worker = this.#worker;
    this.#worker = null;
    this.live.delete(this);
    if (worker) await worker.terminate();
  }

  private request(request: MatchRequest, timeoutMs: number): Promise<MatchReply> {
    if (!this.#worker) {
      this.#worker = new Worker(MATCH_LOOP, {
        eval: true,
        // The server's own flags (debuggers, test loaders) can break or slow the worker start.
        execArgv: [],
        workerData: { source: this.source, flags: this.flags },
      });
      // An error while no request waits must not become an unhandled 'error' event.
      this.#worker.on('error', () => undefined);
    }
    const worker = this.#worker;
    const id = ++this.#next;
    return new Promise<MatchReply>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', onFailure);
        worker.off('exit', onFailure);
      };
      // A reply after this point is discarded: the listener is gone and the worker is ended.
      const end = (error: Error) => {
        settle();
        void this.close();
        reject(error);
      };
      const timer = setTimeout(() => end(new MatchTimeoutError()), timeoutMs);
      const onMessage = (reply: MatchReply) => {
        if (reply.id !== id) return;
        settle();
        resolve(reply);
      };
      const onFailure = () => end(new CodeReadingError('The pattern could not be matched.'));
      worker.on('message', onMessage);
      worker.on('error', onFailure);
      worker.on('exit', onFailure);
      worker.postMessage({ id, ...request });
    });
  }
}

@Injectable()
export class CodeRegexMatchers implements OnModuleDestroy {
  private readonly live = new Set<RegexLineMatcher>();

  /**
   * A matcher for the caller's pattern, or null when the pattern does not compile. The
   * caller closes the matcher when its search ends.
   */
  open(query: CodeSearchQuery): RegexLineMatcher | null {
    const flags = searchFlags(query.caseSensitive);
    const source = query.wholeWord ? wholeWordSource(query.text) : query.text;
    try {
      // The raw pattern first: the wrap could make an invalid pattern such as `a)(b` valid.
      new RegExp(query.text, flags);
      new RegExp(source, flags);
    } catch {
      return null;
    }
    const matcher = new RegexLineMatcher(source, flags, this.live);
    this.live.add(matcher);
    return matcher;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.live].map((matcher) => matcher.close()));
  }
}
