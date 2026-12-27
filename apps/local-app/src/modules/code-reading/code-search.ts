import { z } from 'zod';
import { ValidationError } from '../../common/errors/error-types';
import { splitLines } from './code-file-window';
import { CODE_ANSWER_MAX_BYTES, fitAnswerItems } from './code-reading.outcomes';
import type { CodeFile, CodeFileSet } from './code-reading.service';

export const CODE_SEARCH_TIME_BUDGET_MS = 8_000;
export const CODE_SEARCH_MAX_FILES = 200;
export const CODE_SEARCH_MAX_LINES = 50;
export const CODE_SEARCH_EXCERPT_CHARACTERS = 300;
export const CODE_SEARCH_FILE_TIME_LIMIT_MS = 2_000;

export type CodeSearchOutput = 'files' | 'lines';

/** A matching line: `line` is 1-based, `column` and `length` count UTF-16 code units. */
export interface LineMatch {
  line: number;
  column: number;
  length: number;
}

/**
 * Finds matching lines in the masked text of one file, given as its lines: one entry
 * for each line, at its first match. A matcher that cannot finish within `timeoutMs`
 * rejects with `MatchTimeoutError`.
 */
export interface LineMatcher {
  /** The number of matching lines. */
  count(lines: readonly string[], timeoutMs: number): Promise<number>;
  /** The first `limit` matching lines from line `from` (1-based) on. */
  find(
    lines: readonly string[],
    from: number,
    limit: number,
    timeoutMs: number,
  ): Promise<LineMatch[]>;
  /** Frees what the matcher holds; called once when its search ends. */
  close?(): Promise<void>;
}

export class MatchTimeoutError extends Error {
  constructor() {
    super('The pattern did not finish within its time limit.');
  }
}

export const WORD_CHARACTER = '[\\p{L}\\p{N}_]';

/** The pattern source for `wholeWord`: no word character directly before or after the match. */
export function wholeWordSource(source: string): string {
  return `(?<!${WORD_CHARACTER})(?:${source})(?!${WORD_CHARACTER})`;
}

export function searchFlags(caseSensitive: boolean): string {
  return caseSensitive ? 'u' : 'iu';
}

/** Matches each line with `pattern`, which must have neither the `g` nor the `y` flag. */
export function findMatches(
  pattern: RegExp,
  lines: readonly string[],
  from: number,
  limit: number,
): LineMatch[] {
  const matches: LineMatch[] = [];
  for (let index = from - 1; index < lines.length && matches.length < limit; index++) {
    const found = pattern.exec(lines[index]);
    if (found) matches.push({ line: index + 1, column: found.index, length: found[0].length });
  }
  return matches;
}

/** What a matcher looks for: `text` is literal text or a regex source. */
export interface CodeSearchQuery {
  text: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

export function literalMatcher(query: CodeSearchQuery): LineMatcher {
  const literal = query.text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  const pattern = new RegExp(
    query.wholeWord ? wholeWordSource(literal) : literal,
    searchFlags(query.caseSensitive),
  );
  return {
    count: async (lines) => findMatches(pattern, lines, 1, Infinity).length,
    find: async (lines, from, limit) => findMatches(pattern, lines, from, limit),
  };
}

/**
 * Where the next page starts: after the file `path`, or inside it at `nextLine` when
 * `returned` results of that file were already given.
 */
export interface SearchCursor {
  output: CodeSearchOutput;
  path: string;
  nextLine?: number;
  returned?: number;
}

const CursorSchema = z
  .object({
    o: z.enum(['files', 'lines']),
    p: z.string().min(1),
    l: z.number().int().min(1).optional(),
    c: z.number().int().min(0).optional(),
  })
  .strict()
  .refine(({ l, c }) => (l === undefined) === (c === undefined));

function encodeCursor({ output, path, nextLine, returned }: SearchCursor): string {
  const fields = {
    o: output,
    p: path,
    ...(nextLine !== undefined && { l: nextLine, c: returned }),
  };
  return Buffer.from(JSON.stringify(fields)).toString('base64url');
}

/** The cursor of an earlier answer of the same output mode; anything else is a validation error. */
export function decodeSearchCursor(
  cursor: string | undefined,
  output: CodeSearchOutput,
): SearchCursor | null {
  if (cursor === undefined) return null;
  let fields: z.infer<typeof CursorSchema> | undefined;
  try {
    fields = CursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    fields = undefined;
  }
  if (!fields || fields.o !== output) {
    throw new ValidationError(
      'The cursor is not valid for this search. Start again without `cursor`.',
    );
  }
  return {
    output,
    path: fields.p,
    ...(fields.l !== undefined && { nextLine: fields.l, returned: fields.c }),
  };
}

function trimSurrogates(text: string): string {
  return text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}

/** At most 300 characters of `line` around the match; `…` marks each cut side. */
function excerpt(line: string, { column, length }: LineMatch): string {
  const max = CODE_SEARCH_EXCERPT_CHARACTERS;
  if (line.length <= max) return line;
  const room = max - 2;
  const start = Math.max(0, Math.min(column - Math.floor((room - length) / 2), line.length - room));
  const end = start + room;
  const middle = trimSurrogates(line.slice(start, end));
  return `${start > 0 ? '…' : ''}${middle}${end < line.length ? '…' : ''}`;
}

function contextLine(line: string): string {
  const max = CODE_SEARCH_EXCERPT_CHARACTERS;
  return line.length <= max ? line : `${trimSurrogates(line.slice(0, max - 1))}…`;
}

/** One `lines` result: the matching line as `path:line:excerpt`, with its context lines around it. */
function resultBlock(
  path: string,
  lines: readonly string[],
  match: LineMatch,
  contextLines: number,
): string {
  const block: string[] = [];
  const first = Math.max(1, match.line - contextLines);
  const last = Math.min(lines.length, match.line + contextLines);
  for (let line = first; line <= last; line++) {
    block.push(
      line === match.line
        ? `${path}:${line}:${excerpt(lines[line - 1], match)}`
        : `${path}-${line}-${contextLine(lines[line - 1])}`,
    );
  }
  return block.join('\n');
}

export interface CodeSearchOptions {
  output: CodeSearchOutput;
  contextLines: number;
  maxPerFile: number;
  cursor: SearchCursor | null;
  timeBudgetMs: number;
  fileTimeLimitMs?: number;
  now?: () => number;
}

export interface CodeSearchAnswer {
  outcome: 'ok' | 'pattern_timeout';
  output: CodeSearchOutput;
  /** `files`: one line per file with its count of matching lines. */
  files?: string;
  /** `lines`: one `path:line:excerpt` entry per result; `path-line-text` lines are context. */
  matches?: string;
  hasMore: boolean;
  cursor: string | null;
  hint?: string;
}

interface Result {
  text: string;
  after: SearchCursor;
}

const MORE_HINT =
  'More results follow: call again with this `cursor`. To narrow the search, add `glob`, ' +
  '`pathPrefix` or `wholeWord`.';
const TIMEOUT_HINT =
  'The pattern took too long on one file, so the search stopped. The results above come from ' +
  'the files before it. Use a simpler pattern, or narrow the files with `glob` or `pathPrefix`.';

/**
 * One page of a search over `files`, which must be files of `fileSet` in sorted order.
 * Files without served content or without a match use no part of the page. The page ends
 * at its result cap, at the answer budget, or when the time budget runs out. A file that
 * passes its own time limit ends the search with `pattern_timeout`.
 */
export async function searchCodeFiles(
  fileSet: CodeFileSet,
  files: readonly CodeFile[],
  matcher: LineMatcher,
  options: CodeSearchOptions,
): Promise<CodeSearchAnswer> {
  const { output, contextLines, maxPerFile, cursor, timeBudgetMs } = options;
  const fileTimeLimitMs = options.fileTimeLimitMs ?? CODE_SEARCH_FILE_TIME_LIMIT_MS;
  const now = options.now ?? Date.now;
  const started = now();
  const cap = output === 'files' ? CODE_SEARCH_MAX_FILES : CODE_SEARCH_MAX_LINES;
  const results: Result[] = [];
  let bytes = 0;
  let scanned = 0;
  let position: SearchCursor | null = cursor;
  let stop: SearchCursor | null = null;
  let timedOut = false;
  const add = (text: string, after: SearchCursor) => {
    results.push({ text, after });
    bytes += Buffer.byteLength(text, 'utf8') + 1;
  };
  const full = () => results.length >= cap || bytes > CODE_ANSWER_MAX_BYTES;

  scan: for (const { path } of files) {
    // The cursor when this page continues inside this file.
    const resume =
      cursor !== null && path === cursor.path && cursor.nextLine !== undefined ? cursor : null;
    if (cursor !== null && path <= cursor.path && !resume) continue;
    if (full() || (scanned > 0 && now() - started >= timeBudgetMs)) {
      stop = position;
      break;
    }
    let returned = resume?.returned ?? 0;
    const from = resume?.nextLine ?? 1;
    if (output === 'lines' && returned >= maxPerFile) {
      position = { output, path };
      continue;
    }
    scanned++;
    const content = await fileSet.read(path);
    if (content.outcome === 'ok') {
      const lines = splitLines(content.text);
      // The first file of a call always gets its full limit, so every call makes progress.
      const remaining = Math.max(0, timeBudgetMs - (now() - started));
      const timeoutMs = scanned === 1 ? fileTimeLimitMs : Math.min(fileTimeLimitMs, remaining);
      try {
        if (output === 'files') {
          const count = await matcher.count(lines, timeoutMs);
          if (count > 0) {
            add(`${path} (${count} matching line${count === 1 ? '' : 's'})`, { output, path });
          }
        } else {
          const need = Math.min(maxPerFile - returned, cap - results.length);
          const matches = await matcher.find(lines, from, need, timeoutMs);
          for (const match of matches) {
            if (bytes > CODE_ANSWER_MAX_BYTES) {
              stop = { output, path, nextLine: match.line, returned };
              break scan;
            }
            returned++;
            add(resultBlock(path, lines, match, contextLines), {
              output,
              path,
              nextLine: match.line + 1,
              returned,
            });
          }
          // A reply cut by the page cap can leave matches further down this file.
          if (returned < maxPerFile && matches.length === need && results.length >= cap) {
            stop = { output, path, nextLine: matches[matches.length - 1].line + 1, returned };
            break;
          }
        }
      } catch (error) {
        if (!(error instanceof MatchTimeoutError)) throw error;
        // Only the file's own limit marks the pattern as too slow; the call budget only ends the page.
        if (timeoutMs < fileTimeLimitMs) stop = position;
        else timedOut = true;
        break;
      }
    }
    position = { output, path };
  }

  const separator = output === 'lines' && contextLines > 0 ? '\n--\n' : '\n';
  const answer = (kept: readonly Result[], remaining: number): CodeSearchAnswer => {
    const next = timedOut ? null : remaining > 0 ? kept[kept.length - 1].after : stop;
    const text = kept.map((result) => result.text).join(separator);
    return {
      outcome: timedOut ? 'pattern_timeout' : 'ok',
      output,
      ...(output === 'files' ? { files: text } : { matches: text }),
      hasMore: next !== null,
      cursor: next && encodeCursor(next),
      ...(timedOut ? { hint: TIMEOUT_HINT } : next && { hint: MORE_HINT }),
    };
  };
  const fitted = fitAnswerItems(results, answer);
  return answer(fitted.items, fitted.remaining);
}
