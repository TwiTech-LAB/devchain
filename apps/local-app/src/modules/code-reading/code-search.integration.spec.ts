import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import type { ProjectStorage } from '../storage/interfaces/storage.interface';
import type { WorkingFolderStorage } from '../storage/models/agent-working-folder';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { WorktreeGitRunner } from '../worktrees/worktree-git-runner';
import { git, temporaryRepositories, write } from './code-reading.fixture';
import { CODE_ANSWER_MAX_BYTES } from './code-reading.outcomes';
import { CodeReadingService } from './code-reading.service';
import { CodeRegexMatchers } from './code-regex-matcher';
import {
  CODE_SEARCH_EXCERPT_CHARACTERS,
  decodeSearchCursor,
  literalMatcher,
  searchCodeFiles,
  type CodeSearchAnswer,
  type CodeSearchOutput,
} from './code-search';

// The search reads the real file set: only real Git and files show which files it may match.
const { repository, remove } = temporaryRepositories('code-search-');
const lines = (count: number, text: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => text(index + 1)).join('\n') + '\n';

interface Query {
  text: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  output?: CodeSearchOutput;
  contextLines?: number;
  maxPerFile?: number;
  timeBudgetMs?: number;
  now?: () => number;
}

const regexMatchers = new CodeRegexMatchers();

async function search(root: string, query: Query, cursor?: string): Promise<CodeSearchAnswer> {
  const storage = {
    getProject: async () => ({ id: 'p', rootPath: root }),
  } as unknown as ProjectStorage & WorkingFolderStorage;
  const reader = new CodeReadingService(storage, new WorktreeGitRunner(new ChildProcessExecutor()));
  const opened = await reader.open('p', null);
  if (opened.outcome !== 'ok') throw new Error(`Expected a file set, got ${opened.outcome}`);
  const output = query.output ?? 'files';
  const pattern = {
    text: query.text,
    caseSensitive: query.caseSensitive ?? true,
    wholeWord: query.wholeWord ?? false,
  };
  const matcher = query.regex ? regexMatchers.open(pattern) : literalMatcher(pattern);
  if (!matcher) throw new Error('Expected a valid pattern');
  try {
    return await searchCodeFiles(opened.fileSet, opened.fileSet.files, matcher, {
      output,
      contextLines: query.contextLines ?? 0,
      maxPerFile: query.maxPerFile ?? 10,
      cursor: decodeSearchCursor(cursor, output),
      timeBudgetMs: query.timeBudgetMs ?? 8_000,
      now: query.now,
    });
  } finally {
    await matcher.close?.();
  }
}

/** Every page of a search, following the cursor to the end. */
async function allPages(root: string, query: Query): Promise<CodeSearchAnswer[]> {
  const pages = [await search(root, query)];
  while (pages[pages.length - 1].hasMore) {
    pages.push(await search(root, query, pages[pages.length - 1].cursor ?? undefined));
    if (pages.length > 500) throw new Error('The search did not reach its end');
  }
  return pages;
}

const entries = (answer: CodeSearchAnswer) =>
  (answer.files ?? answer.matches ?? '').split('\n').filter((line) => line !== '');
const toolBytes = (answer: unknown) => Buffer.byteLength(formatToolResultText(answer), 'utf8');

afterAll(async () => {
  await regexMatchers.onModuleDestroy();
  remove();
});

describe('literal code search', () => {
  let root: string;

  beforeAll(() => {
    root = repository({
      '.gitignore': '*.log\n',
      '.gitattributes': 'notes.txt -diff\n',
      'src/tracked.ts': 'const needle = 1;\n',
      'notes.txt': 'a needle in notes\n',
      'config.ts': 'const password = "needlesecret";\n',
      'words.ts':
        ['Needle in caps', ' $foo ', 'foox', 'foo_bar', 'a-foo-b', 'xbar'].join('\n') + '\n',
    });
    write(root, 'kept.log', 'needle kept\n');
    git(root, 'add', '-f', 'kept.log');
    git(root, 'commit', '-qm', 'kept');
    write(root, 'src/untracked.ts', 'needle here\nand needle again\n');
    write(root, 'ignored.log', 'needle ignored\n');
    write(root, '.env', 'NEEDLE=needle\n');
    write(root, 'bin.dat', 'needle\0binary');
    symlinkSync(join(root, 'src/tracked.ts'), join(root, 'link.ts'));
  });

  it('finds the text only in files of the set, with counts of matching lines', async () => {
    expect(await search(root, { text: 'needle' })).toEqual({
      outcome: 'ok',
      output: 'files',
      files: [
        'kept.log (1 matching line)',
        'notes.txt (1 matching line)',
        'src/tracked.ts (1 matching line)',
        'src/untracked.ts (2 matching lines)',
      ].join('\n'),
      hasMore: false,
      cursor: null,
    });
  });

  it.each<CodeSearchOutput>(['files', 'lines'])(
    'finds no masked secret in %s output',
    async (output) => {
      const answer = await search(root, { text: 'needlesecret', output });
      expect(answer).toMatchObject({ hasMore: false, cursor: null });
      expect(entries(answer)).toEqual([]);
    },
  );

  it.each([
    ['case-sensitive by default', { text: 'needle' }, []],
    ['case-insensitive', { text: 'NEEDLE', caseSensitive: false }, ['words.ts:1:Needle in caps']],
    ['a whole word that starts with $', { text: '$foo', wholeWord: true }, ['words.ts:2: $foo ']],
    [
      'a whole word, not inside foox or foo_bar',
      { text: 'foo', wholeWord: true },
      ['words.ts:2: $foo ', 'words.ts:5:a-foo-b'],
    ],
  ])('matches %s', async (_label, query, expected) => {
    const found = entries(await search(root, { ...query, output: 'lines' })).filter((line) =>
      line.startsWith('words.ts:'),
    );
    expect(found).toEqual(expected);
  });

  it('adds context lines before and after a result', async () => {
    const answer = await search(root, { text: 'foox', output: 'lines', contextLines: 1 });
    expect(answer.matches).toBe(
      ['words.ts-2- $foo ', 'words.ts:3:foox', 'words.ts-4-foo_bar'].join('\n'),
    );
  });
});

describe('literal code search pages', () => {
  it('continues a lines page inside a file without a gap or a repeat, with maxPerFile across pages', async () => {
    const root = repository({
      'a.ts': lines(30, (n) => `hit a${n}`),
      'b.ts': lines(80, (n) => (n % 2 ? `hit b${n}` : 'miss')),
      'c.ts': lines(5, (n) => `hit c${n}`),
    });
    const expected = [
      ...Array.from({ length: 30 }, (_, i) => `a.ts:${i + 1}:hit a${i + 1}`),
      ...Array.from({ length: 40 }, (_, i) => `b.ts:${2 * i + 1}:hit b${2 * i + 1}`).slice(0, 35),
      ...Array.from({ length: 5 }, (_, i) => `c.ts:${i + 1}:hit c${i + 1}`),
    ];

    const pages = await allPages(root, { text: 'hit', output: 'lines', maxPerFile: 35 });

    expect(pages.length).toBeGreaterThan(1);
    expect(entries(pages[0]).at(-1)).toMatch(/^b\.ts:/);
    expect(pages.flatMap(entries)).toEqual(expected);
  });

  it('does not spend the page on withheld files or files without a match', async () => {
    const files: Record<string, string> = { '.env.local': 'hit\n', 'secrets.json': 'hit\n' };
    for (let i = 0; i < 230; i++) files[`a/${String(i).padStart(3, '0')}.ts`] = 'miss\n';
    files['z.ts'] = 'hit\n';
    const root = repository(files);

    expect(await search(root, { text: 'hit' })).toMatchObject({
      files: 'z.ts (1 matching line)',
      hasMore: false,
    });
  });

  it('ends a page when the time budget runs out and reaches the end with the cursor', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.ts`] = i % 2 ? 'miss\n' : 'hit\n';
    const root = repository(files);

    const pages = await allPages(root, { text: 'hit', timeBudgetMs: 0 });

    expect(pages[0]).toMatchObject({ outcome: 'ok', hasMore: true, cursor: expect.any(String) });
    expect(pages.flatMap(entries)).toEqual(
      ['f0.ts', 'f2.ts', 'f4.ts'].map((path) => `${path} (1 matching line)`),
    );
  });

  it('keeps each page within the answer budget with long lines and three context lines', async () => {
    const long = (n: number) => `${'é'.repeat(700)} hit ${n} ${'ü'.repeat(700)}`;
    const files: Record<string, string> = {};
    for (let i = 0; i < 4; i++) files[`long${i}.ts`] = lines(40, long);
    const root = repository(files);

    const pages = await allPages(root, {
      text: 'hit',
      output: 'lines',
      contextLines: 3,
      maxPerFile: 50,
    });

    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(toolBytes(page)).toBeLessThanOrEqual(CODE_ANSWER_MAX_BYTES);
    const results = pages.flatMap(entries).filter((line) => /^long\d\.ts:\d+:/.test(line));
    expect(results).toHaveLength(160);
    for (const line of results) {
      const excerpt = line.replace(/^long\d\.ts:\d+:/, '');
      expect(excerpt.length).toBeLessThanOrEqual(CODE_SEARCH_EXCERPT_CHARACTERS);
      expect(excerpt).toMatch(/^….* hit \d+ .*…$/);
    }
  });

  it.each([
    ['not base64 JSON', 'nonsense', 'files'],
    ['another output mode', Buffer.from('{"o":"lines","p":"a.ts"}').toString('base64url'), 'files'],
    [
      'a line without a count',
      Buffer.from('{"o":"lines","p":"a.ts","l":3}').toString('base64url'),
      'lines',
    ],
  ] as const)('refuses a cursor that is %s', (_label, cursor, output) => {
    expect(() => decodeSearchCursor(cursor, output)).toThrow('cursor is not valid');
  });
});

describe('regex code search', () => {
  const pagesRoot = () =>
    repository({
      'a.ts': lines(30, (n) => `hit a${n}`),
      'b.ts': lines(80, (n) => (n % 2 ? `hit b${n}` : 'miss')),
      'c.ts': lines(5, (n) => `hit c${n}`),
    });

  it.each<[CodeSearchOutput, number]>([
    ['lines', 35],
    ['files', 10],
  ])('returns the same %s as an equal literal search, over pages', async (output, maxPerFile) => {
    const root = pagesRoot();
    const query = { text: 'hit', output, maxPerFile };

    const regex = await allPages(root, { ...query, regex: true });
    const literal = await allPages(root, query);

    expect(regex.map(entries)).toEqual(literal.map(entries));
    if (output === 'lines') expect(regex.length).toBeGreaterThan(1);
  });

  it.each([
    ['foo|bar', ['words.ts:2: $foo ', 'words.ts:5:a-foo-b']],
    ['\\$foo', ['words.ts:2: $foo ']],
  ])('matches %s as a whole word only', async (text, expected) => {
    const root = repository({
      'words.ts': [' x ', ' $foo ', 'foox', 'foo_bar', 'a-foo-b', 'xbar'].join('\n') + '\n',
    });

    const answer = await search(root, { text, regex: true, wholeWord: true, output: 'lines' });

    expect(entries(answer)).toEqual(expected);
  });

  it.each(['^', 'a*'])('returns each line once for the zero-width pattern %s', async (text) => {
    const root = repository({ 'z.ts': 'one\ntwo\nthree\n' });

    expect(entries(await search(root, { text, regex: true, output: 'lines' }))).toEqual([
      'z.ts:1:one',
      'z.ts:2:two',
      'z.ts:3:three',
    ]);
  });

  it('finds nothing that only the unmasked secret matches', async () => {
    const root = repository({ 'config.ts': 'const password = "hunter2-prod";\n' });

    const answer = await search(root, { text: 'hunter\\d', regex: true, output: 'lines' });

    expect(entries(answer)).toEqual([]);
  });

  it('stops a runaway pattern with pattern_timeout while the server thread keeps running', async () => {
    const root = repository({
      'a.ts': 'match here\n',
      'b.ts': `${'a'.repeat(50)}!\n`,
      'c.ts': 'match there\n',
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const started = Date.now();

    const answer = await search(root, { text: '^(a+)+$|match', regex: true }).finally(() =>
      clearInterval(timer),
    );

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(ticks).toBeGreaterThan(20);
    expect(answer).toEqual({
      outcome: 'pattern_timeout',
      output: 'files',
      files: 'a.ts (1 matching line)',
      hasMore: false,
      cursor: null,
      hint: expect.stringContaining('simpler pattern'),
    });
    expect(await search(root, { text: 'match', regex: true })).toMatchObject({
      outcome: 'ok',
      files: 'a.ts (1 matching line)\nc.ts (1 matching line)',
    });
  });

  it('continues a healthy search over a small call budget without pattern_timeout', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.ts`] = i % 2 ? 'miss\n' : 'hit\n';
    const root = repository(files);

    const pages = await allPages(root, { text: 'h.t', regex: true, timeBudgetMs: 0 });

    expect(pages.length).toBeGreaterThan(1);
    expect(pages.map((page) => page.outcome)).toEqual(pages.map(() => 'ok'));
    expect(pages.flatMap(entries)).toEqual(
      ['f0.ts', 'f2.ts', 'f4.ts'].map((path) => `${path} (1 matching line)`),
    );
  });

  it('ends the page before a slow file when the call budget runs out inside it', async () => {
    // About 300 ms of backtracking: well past the small budget, well within the file limit.
    const slow = `${'a'.repeat(25)}!`;
    const root = repository({ 'a.ts': 'aaa\n', 'slow.ts': `${slow}\n${slow}\naaaa\n` });
    const query = { text: '^(a+)+$', regex: true };

    // A clock that never moves keeps the page open between files, so the budget ends inside slow.ts.
    const first = await search(root, { ...query, timeBudgetMs: 50, now: () => 0 });

    expect(first).toMatchObject({
      outcome: 'ok',
      files: 'a.ts (1 matching line)',
      hasMore: true,
    });
    expect(await search(root, query, first.cursor ?? undefined)).toMatchObject({
      outcome: 'ok',
      files: 'slow.ts (1 matching line)',
      hasMore: false,
    });
  });

  it('refuses a pattern that does not compile', () => {
    expect(
      regexMatchers.open({ text: 'sampleInput(', caseSensitive: true, wholeWord: false }),
    ).toBeNull();
  });
});
