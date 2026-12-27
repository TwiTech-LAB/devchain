import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ValidationError } from '../../common/errors/error-types';
import { ApiContract } from '../../common/http/api-contract';
import { createLogger } from '../../common/logging/logger';
import {
  CODE_LIST_DEFAULT_LIMIT,
  CODE_LIST_MAX_LIMIT,
  CODE_READ_DEFAULT_LINES,
  CODE_READ_MAX_LINES,
  CODE_SEARCH_MAX_CONTEXT_LINES,
  CODE_TREE_DEFAULT_DEPTH,
  CODE_TREE_MAX_DEPTH,
  GetCodeTreeSchema,
  ListCodeFilesSchema,
  normalizeRelativePath,
  ReadCodeFileSchema,
  SearchCodeSchema,
} from './code-reading.dto';
import { CODE_LINE_MAX_CHARACTERS, cutLine, splitLines } from './code-file-window';
import {
  fitAnswerItems,
  type CheckoutOutcome,
  type NoContentReason,
} from './code-reading.outcomes';
import {
  CODE_CONTENT_MAX_BYTES,
  CodeReadingService,
  type CodeFile,
  type CodeFileSetResult,
} from './code-reading.service';
import { CodeRegexMatchers, INVALID_PATTERN_REASON } from './code-regex-matcher';
import { buildCodeTree, CODE_TREE_MAX_ENTRIES, findEntryFiles } from './code-tree';
import {
  CODE_SEARCH_EXCERPT_CHARACTERS,
  CODE_SEARCH_FILE_TIME_LIMIT_MS,
  CODE_SEARCH_MAX_FILES,
  CODE_SEARCH_MAX_LINES,
  CODE_SEARCH_TIME_BUDGET_MS,
  decodeSearchCursor,
  literalMatcher,
  searchCodeFiles,
  type CodeSearchAnswer,
} from './code-search';

const logger = createLogger('CodeReadingController');

export type CodeTreeAnswer =
  | {
      outcome: 'ok';
      path: string;
      depth: number;
      tree: string;
      truncated: boolean;
      hint?: string;
      entryFiles?: string[];
    }
  | { outcome: 'unavailable'; path: string }
  | CheckoutOutcome;

export type CodeFileListAnswer =
  | {
      outcome: 'ok';
      files: string;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
    }
  | CheckoutOutcome;

export type CodeFileReadAnswer =
  | {
      outcome: 'ok';
      path: string;
      startLine: number;
      endLine: number | null;
      totalLines: number;
      nextStartLine: number | null;
      version: string;
      content: string;
    }
  | { outcome: 'changed'; path: string; version: string; totalLines: number }
  | { outcome: 'directory'; path: string; hint: string }
  | { outcome: 'no_content'; path: string; reason: NoContentReason; size: number }
  | { outcome: 'unavailable'; path: string }
  | CheckoutOutcome;

export type CodeSearchRouteAnswer =
  | CodeSearchAnswer
  | { outcome: 'invalid_pattern'; reason: string }
  | CheckoutOutcome;

function checkoutOutcome(result: Exclude<CodeFileSetResult, { outcome: 'ok' }>): CheckoutOutcome {
  // The schema refuses every pattern that the file set refuses.
  if (result.outcome === 'invalid_pattern') throw new ValidationError('The glob is not valid.');
  return { outcome: result.outcome };
}

function fileLine({ path, size }: CodeFile): string {
  return `${path} (${size} bytes)`;
}

function underPrefix(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
}

@Controller('api/code')
export class CodeReadingController {
  constructor(
    private readonly codeReading: CodeReadingService,
    private readonly regexMatchers: CodeRegexMatchers,
  ) {}

  @Post('tree')
  @HttpCode(200)
  @ApiContract({
    id: 'code.get-tree',
    summary: 'Show the folder tree of the project code in Main or a track, with file counts.',
    description:
      'Lists the files that Git tracks or would track, without secret files and ignored files. ' +
      'Each folder line shows its recursive file count; each file line shows its size. ' +
      `Depth 1 to ${CODE_TREE_MAX_DEPTH} (default ${CODE_TREE_DEFAULT_DEPTH}), at most ` +
      `${CODE_TREE_MAX_ENTRIES} entries: when there are more, ` +
      'deeper levels collapse and `truncated` is true. Then `hint` tells you how to continue: ' +
      'call again with a folder as `path`, or page the files of a large folder with code.list-files. ' +
      'At the root, `entryFiles` names the README, agent guides and build manifests. ' +
      'Example: {"operation":"code.get-tree","body":{"projectId":"<projectId>","path":"src","depth":3}}',
    effect: 'read',
    routing: 'project',
    body: GetCodeTreeSchema,
  })
  async getTree(@Body() body: unknown): Promise<CodeTreeAnswer> {
    logger.info('POST /api/code/tree');
    const input = GetCodeTreeSchema.parse(body);
    const base = normalizeRelativePath(input.path);
    const opened = await this.codeReading.open(input.projectId, input.trackId);
    if (opened.outcome !== 'ok') return checkoutOutcome(opened);
    const { fileSet } = opened;
    if (base !== '' && fileSet.has(base)) {
      throw new ValidationError('The path is a file. Read it with code.read-file.');
    }
    if (base !== '' && !fileSet.files.some(({ path }) => path.startsWith(`${base}/`))) {
      return { outcome: 'unavailable', path: base };
    }
    const tree = buildCodeTree(fileSet.files, base, input.depth);
    const entryFiles = base === '' ? findEntryFiles(fileSet.files) : undefined;
    const answer = (lines: readonly string[], remaining: number): CodeTreeAnswer => {
      const omitted = tree.omitted + remaining;
      // A folder as `path` shows collapsed levels, but not the entries that one folder left out.
      const hints: string[] = [];
      if (omitted > 0) {
        hints.push(
          `${omitted} more entries are not shown. To list the files, call code.list-files` +
            (base === '' ? '' : ` with \`pathPrefix\` "${base}"`) +
            ' and page with `offset`.',
        );
      }
      if (tree.collapsed) {
        hints.push(
          'Folders keep their file counts. Call code.get-tree again with a folder as `path` to see below it.',
        );
      }
      return {
        outcome: 'ok',
        path: base === '' ? '.' : base,
        depth: tree.depth,
        tree: lines.join('\n'),
        truncated: hints.length > 0,
        ...(hints.length > 0 && { hint: hints.join(' ') }),
        ...(entryFiles && { entryFiles }),
      };
    };
    const fitted = fitAnswerItems(tree.lines, answer);
    return answer(fitted.items, fitted.remaining);
  }

  @Post('files')
  @HttpCode(200)
  @ApiContract({
    id: 'code.list-files',
    summary: 'List project code files by glob or folder in Main or a track, with sizes.',
    description:
      'Returns sorted paths with their sizes, without secret files and ignored files. ' +
      '`glob` is a Git glob (`**` matches across folders); `pathPrefix` keeps paths in one folder. ' +
      'When both are given, a path must match both. ' +
      `Limit 1 to ${CODE_LIST_MAX_LIMIT} (default ${CODE_LIST_DEFAULT_LIMIT}). ` +
      'When `hasMore` is true, call again with `offset` set to `nextOffset`. ' +
      'Example: {"operation":"code.list-files","body":{"projectId":"<projectId>","glob":"**/*.ts","pathPrefix":"src"}}',
    effect: 'read',
    routing: 'project',
    body: ListCodeFilesSchema,
  })
  async listFiles(@Body() body: unknown): Promise<CodeFileListAnswer> {
    logger.info('POST /api/code/files');
    const input = ListCodeFilesSchema.parse(body);
    const prefix = normalizeRelativePath(input.pathPrefix);
    const opened = await this.codeReading.open(input.projectId, input.trackId, {
      pattern: input.glob,
    });
    if (opened.outcome !== 'ok') return checkoutOutcome(opened);
    const matched = opened.fileSet.files.filter(({ path }) => underPrefix(path, prefix));
    const page = matched.slice(input.offset, input.offset + input.limit);
    const answer = (files: readonly CodeFile[]): CodeFileListAnswer => {
      const end = input.offset + files.length;
      const hasMore = end < matched.length;
      return {
        outcome: 'ok',
        files: files.map(fileLine).join('\n'),
        total: matched.length,
        hasMore,
        nextOffset: hasMore ? end : null,
      };
    };
    return answer(fitAnswerItems(page, answer).items);
  }

  @Post('read')
  @HttpCode(200)
  @ApiContract({
    id: 'code.read-file',
    summary: 'Read numbered lines of a project code file in Main or a track, with secrets masked.',
    description:
      `Lines are 1-based and inclusive: ${CODE_READ_DEFAULT_LINES} lines by default, at most ` +
      `${CODE_READ_MAX_LINES}. Each content line is "<line number><TAB><text>"; a line over ` +
      `${CODE_LINE_MAX_CHARACTERS} characters is cut with a marker. When the answer would pass ` +
      'its size limit, `endLine` moves back; continue with `startLine` set to `nextStartLine` ' +
      '(null at the end). Pass `version` from an earlier page as `expectedVersion`: the outcome ' +
      '`changed` tells you the file changed. Secret files, ignored files and links are ' +
      `\`unavailable\`; binary files and files over ${CODE_CONTENT_MAX_BYTES / 1024 / 1024} MiB ` +
      'are `no_content`. ' +
      'Example: {"operation":"code.read-file","body":{"projectId":"<projectId>","path":"src/main.ts","startLine":1,"endLine":200}}',
    effect: 'read',
    routing: 'project',
    body: ReadCodeFileSchema,
  })
  async readFile(@Body() body: unknown): Promise<CodeFileReadAnswer> {
    logger.info('POST /api/code/read');
    const input = ReadCodeFileSchema.parse(body);
    const path = normalizeRelativePath(input.path);
    const opened = await this.codeReading.open(input.projectId, input.trackId);
    if (opened.outcome !== 'ok') return checkoutOutcome(opened);
    const { fileSet } = opened;
    if (!fileSet.has(path)) {
      return fileSet.files.some((file) => file.path.startsWith(`${path}/`))
        ? { outcome: 'directory', path, hint: 'This is a folder. List it with code.get-tree.' }
        : { outcome: 'unavailable', path };
    }
    const file = await fileSet.read(path);
    if (file.outcome !== 'ok') return file;
    const { version, lineCount: totalLines } = file;
    if (input.expectedVersion !== undefined && input.expectedVersion !== version) {
      return { outcome: 'changed', path, version, totalLines };
    }
    const { startLine } = input;
    const lastLine = Math.min(
      totalLines,
      input.endLine ?? startLine + CODE_READ_DEFAULT_LINES - 1,
      startLine + CODE_READ_MAX_LINES - 1,
    );
    const numbered = splitLines(file.text)
      .slice(startLine - 1, lastLine)
      .map((line, index) => `${startLine + index}\t${cutLine(line)}`);
    const answer = (lines: readonly string[]): CodeFileReadAnswer => {
      const endLine = lines.length === 0 ? null : startLine + lines.length - 1;
      return {
        outcome: 'ok',
        path,
        startLine,
        endLine,
        totalLines,
        nextStartLine: endLine !== null && endLine < totalLines ? endLine + 1 : null,
        version,
        content: lines.join('\n'),
      };
    };
    return answer(fitAnswerItems(numbered, answer).items);
  }

  @Post('search')
  @HttpCode(200)
  @ApiContract({
    id: 'code.search',
    summary: 'Search the text of project code files in Main or a track for a string or a regex.',
    description:
      'Finds `text` (one line) in the masked text of the files code.list-files lists. ' +
      '`regex: true` makes `text` a JavaScript regex with the u flag: one that does not compile ' +
      `gives \`invalid_pattern\`; one that runs over ${CODE_SEARCH_FILE_TIME_LIMIT_MS / 1000} s on ` +
      'a file ends with `pattern_timeout` and ' +
      'the results before that file. `caseSensitive` defaults to true; `wholeWord` needs a ' +
      'non-word character or the line edge on both sides. `glob` and `pathPrefix` work as in ' +
      `code.list-files. \`files\` output (default): up to ${CODE_SEARCH_MAX_FILES} files with their ` +
      `count of matching lines. \`lines\` output: up to ${CODE_SEARCH_MAX_LINES} ` +
      '`path:line:excerpt` results (at most `maxPerFile` for each file), excerpts of at most ' +
      `${CODE_SEARCH_EXCERPT_CHARACTERS} characters, \`contextLines\` 0 to ` +
      `${CODE_SEARCH_MAX_CONTEXT_LINES} as \`path-line-text\`. ` +
      'No total: while `hasMore` is true, call again with the same input and `cursor`. ' +
      'Example: {"operation":"code.search","body":{"projectId":"<projectId>","text":"createLogger","glob":"**/*.ts"}} ' +
      'Example: {"operation":"code.search","body":{"projectId":"<projectId>","text":"TODO|FIXME","regex":true,"output":"lines","contextLines":1}}',
    effect: 'read',
    routing: 'project',
    body: SearchCodeSchema,
  })
  async search(@Body() body: unknown): Promise<CodeSearchRouteAnswer> {
    logger.info('POST /api/code/search');
    const input = SearchCodeSchema.parse(body);
    const cursor = decodeSearchCursor(input.cursor, input.output);
    const matcher = input.regex ? this.regexMatchers.open(input) : literalMatcher(input);
    if (!matcher) return { outcome: 'invalid_pattern', reason: INVALID_PATTERN_REASON };
    try {
      const prefix = normalizeRelativePath(input.pathPrefix);
      const opened = await this.codeReading.open(input.projectId, input.trackId, {
        pattern: input.glob,
      });
      if (opened.outcome !== 'ok') return checkoutOutcome(opened);
      const files = opened.fileSet.files.filter(({ path }) => underPrefix(path, prefix));
      return await searchCodeFiles(opened.fileSet, files, matcher, {
        output: input.output,
        contextLines: input.contextLines,
        maxPerFile: input.maxPerFile,
        cursor,
        timeBudgetMs: CODE_SEARCH_TIME_BUDGET_MS,
      });
    } finally {
      await matcher.close?.();
    }
  }
}
