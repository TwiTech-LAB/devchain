import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import { serializeOperatorResult } from '../operator-mcp/operator-mcp-results';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import { ProcessExecutor } from '../terminal/services/process-executor/process-executor.port';
import { git, temporaryRepositories, write } from './code-reading.fixture';
import { CODE_ANSWER_MAX_BYTES } from './code-reading.outcomes';

// Records every call to a module logger, at any level, while the real loggers stay silent.
jest.mock('../../common/logging/logger', () => {
  const actual = jest.requireActual('../../common/logging/logger');
  const calls: unknown[][] = [];
  const levels = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
  const recorded = (target: object): object =>
    new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (typeof value !== 'function') return value;
        if (key === 'child') return (...args: unknown[]) => recorded(value.apply(object, args));
        if (typeof key === 'string' && levels.has(key)) {
          return (...args: unknown[]) => {
            calls.push(args);
            return value.apply(object, args);
          };
        }
        return value.bind(object);
      },
    });
  return {
    ...actual,
    createLogger: (context: string) => recorded(actual.createLogger(context)),
    calls,
  };
});
const loggedCalls = (jest.requireMock('../../common/logging/logger') as { calls: unknown[][] })
  .calls;

// Routes through the real app with real Git: the file set, the schemas and the budget meet only here.
const { tempDir, repository, remove } = temporaryRepositories('code-routes-');

describe('code reading routes', () => {
  let api: ApiTestApp;
  let projectId: string;
  let manyId: string;

  const project = async (rootPath: string) =>
    (
      await api.storage.createProject({
        rootPath,
        name: rootPath,
        description: null,
        isTemplate: false,
      })
    ).id;
  const post = async (route: 'tree' | 'files' | 'read' | 'search', payload: object) => {
    const response = await api.app.inject({ method: 'POST', url: `/api/code/${route}`, payload });
    return { status: response.statusCode, body: response.json() };
  };
  const toolBytes = (body: unknown) => Buffer.byteLength(formatToolResultText(body), 'utf8');

  beforeAll(async () => {
    api = await createApiTestApp((builder) =>
      builder.overrideProvider(ProcessExecutor).useValue(new ChildProcessExecutor()),
    );
    const root = repository({
      '.gitignore': 'node_modules/\n',
      'README.md': '# Fixture\n',
      'package.json': '{}\n',
      'docs/AGENTS.md': 'guide\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/b/c.ts': 'export const c = 3;\n',
      'src/notes.md': 'notes\n',
      'src-old/x.ts': 'old\n',
      'conflict.ts': 'base\n',
    });
    git(root, 'checkout', '-qb', 'other');
    write(root, 'conflict.ts', 'other\n');
    git(root, 'commit', '-qam', 'other');
    git(root, 'checkout', '-q', 'main');
    write(root, 'conflict.ts', 'main\n');
    git(root, 'commit', '-qam', 'main');
    expect(() => git(root, 'merge', 'other')).toThrow();
    write(root, '.aws/config', '[default]\n');
    write(root, 'node_modules/dep/index.js', 'module.exports = 1;\n');
    projectId = await project(root);

    const long = 'a-rather-long-file-name-that-fills-the-answer-budget-quickly'.repeat(2);
    const many: Record<string, string> = {};
    for (let index = 0; index < 400; index++) {
      many[`flat/${String(index).padStart(3, '0')}-${long}.ts`] = `${index}\n`;
    }
    for (let index = 0; index < 120; index++) many[`nested/d${index}/file.ts`] = `${index}\n`;
    manyId = await project(repository(many));
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    remove();
  });

  it('lists the root tree with counts, sizes and entry files, and the conflicted path once', async () => {
    const { status, body } = await post('tree', { projectId });
    expect(status).toBe(200);
    expect(body).toEqual({
      outcome: 'ok',
      path: '.',
      depth: 2,
      truncated: false,
      tree: [
        'docs/ (1 file)',
        '  AGENTS.md (6 bytes)',
        'src/ (3 files)',
        '  b/ (1 file)',
        '  a.ts (20 bytes)',
        '  notes.md (6 bytes)',
        'src-old/ (1 file)',
        '  x.ts (4 bytes)',
        '.gitignore (14 bytes)',
        'README.md (10 bytes)',
        'conflict.ts (46 bytes)',
        'package.json (3 bytes)',
      ].join('\n'),
      entryFiles: ['README.md', 'docs/AGENTS.md', 'package.json'],
    });
  });

  it.each(['.aws', 'node_modules', 'missing'])(
    'answers a hidden or missing folder %s as unavailable',
    async (path) => {
      expect(await post('tree', { projectId, path })).toEqual({
        status: 200,
        body: { outcome: 'unavailable', path },
      });
    },
  );

  it('refuses a file path and names the read operation', async () => {
    const { status, body } = await post('tree', { projectId, path: 'src/a.ts' });
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toContain('code.read-file');
  });

  it('answers a project root without its own repository as not_a_git_repository', async () => {
    const plain = tempDir('code-plain-');
    expect(await post('files', { projectId: await project(plain) })).toEqual({
      status: 200,
      body: { outcome: 'not_a_git_repository' },
    });
  });

  it('collapses deeper levels past the entry cap and stays within the answer budget', async () => {
    const { status, body } = await post('tree', { projectId: manyId, depth: 3 });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      outcome: 'ok',
      depth: 1,
      truncated: true,
      tree: 'flat/ (400 files)\nnested/ (120 files)',
      hint: 'Folders keep their file counts. Call code.get-tree again with a folder as `path` to see below it.',
    });
  });

  it('counts the entries that a large flat folder leaves out and points to the file list', async () => {
    // The entry cap and the answer budget both cut this folder: 400 long names.
    const flat = await post('tree', { projectId: manyId, path: 'flat', depth: 4 });
    expect(flat.body).toMatchObject({ outcome: 'ok', depth: 1, truncated: true });
    const shown = flat.body.tree.split('\n').length;
    expect(shown).toBeLessThan(300);
    expect(flat.body.hint).toBe(
      `${400 - shown} more entries are not shown. To list the files, call code.list-files ` +
        'with `pathPrefix` "flat" and page with `offset`.',
    );
    expect(toolBytes(flat.body)).toBeLessThanOrEqual(CODE_ANSWER_MAX_BYTES);

    // Only the entry cap cuts this root: 320 short names.
    const names = Array.from({ length: 320 }, (_, index) => `${String(index).padStart(3, '0')}.ts`);
    const wide = await project(repository(Object.fromEntries(names.map((name) => [name, '\n']))));
    const { body } = await post('tree', { projectId: wide });
    expect(body.tree.split('\n')).toHaveLength(300);
    expect(body).toMatchObject({
      truncated: true,
      hint: '20 more entries are not shown. To list the files, call code.list-files and page with `offset`.',
    });
  });

  it('lists only files that match both the glob and the folder prefix, the conflict once', async () => {
    expect(await post('files', { projectId, glob: '**/*.ts', pathPrefix: 'src' })).toEqual({
      status: 200,
      body: {
        outcome: 'ok',
        files: 'src/a.ts (20 bytes)\nsrc/b/c.ts (20 bytes)',
        total: 2,
        hasMore: false,
        nextOffset: null,
      },
    });
    const all = await post('files', { projectId });
    expect(all.body.files.match(/^conflict\.ts /gm)).toHaveLength(1);
    expect(all.body.files).not.toMatch(/\.aws|node_modules/);
  });

  it.each([
    ['an empty glob', { glob: '' }],
    ['a glob with a leading colon', { glob: ':(top)*.ts' }],
    ['a glob with a leading slash', { glob: '/src/*.ts' }],
    ['a glob with ..', { glob: 'src/../*.ts' }],
    ['a prefix with ..', { pathPrefix: 'src/..' }],
    ['an absolute prefix', { pathPrefix: '/etc' }],
  ])('refuses %s', async (_label, input) => {
    expect((await post('files', { projectId, ...input })).status).toBe(400);
  });

  it('pages a list over the byte budget without a gap or a repeat', async () => {
    const expected = Array.from({ length: 400 }, (_, index) => String(index).padStart(3, '0'));
    const seen: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const { status, body } = await post('files', {
        projectId: manyId,
        pathPrefix: 'flat',
        limit: 500,
        offset,
      });
      expect(status).toBe(200);
      expect(toolBytes(body)).toBeLessThanOrEqual(CODE_ANSWER_MAX_BYTES);
      expect(body.hasMore).toBe(body.nextOffset !== null);
      seen.push(...body.files.split('\n').map((line: string) => line.slice('flat/'.length, 8)));
      offset = body.nextOffset;
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(expected);
  });
  it('searches only files that match both the glob and the folder prefix', async () => {
    expect(
      await post('search', { projectId, text: 'o', glob: '**/*.ts', pathPrefix: 'src' }),
    ).toEqual({
      status: 200,
      body: {
        outcome: 'ok',
        output: 'files',
        files: 'src/a.ts (1 matching line)\nsrc/b/c.ts (1 matching line)',
        hasMore: false,
        cursor: null,
      },
    });
  });

  it('answers a regex that does not compile with a fixed reason, and logs no pattern', async () => {
    loggedCalls.length = 0;

    const answer = await post('search', { projectId, text: 'sampleInput(', regex: true });

    expect(answer).toEqual({
      status: 200,
      body: { outcome: 'invalid_pattern', reason: expect.stringContaining('regular expression') },
    });
    expect(loggedCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify([answer, loggedCalls])).not.toContain('sampleInput');
  });

  it('searches with a regex through the route', async () => {
    expect(
      (await post('search', { projectId, text: 'const [ac] =', regex: true, output: 'lines' }))
        .body,
    ).toEqual({
      outcome: 'ok',
      output: 'lines',
      matches: 'src/a.ts:1:export const a = 1;\nsrc/b/c.ts:1:export const c = 3;',
      hasMore: false,
      cursor: null,
    });
  });

  it.each([
    ['an unreadable cursor', { text: 'a', cursor: 'nonsense' }],
    ['text with a line break', { text: 'a\nb' }],
    ['more than three context lines', { text: 'a', output: 'lines', contextLines: 4 }],
    ['a caller-controlled flag', { text: 'a', regex: true, flags: 'g' }],
  ])('refuses a search with %s', async (_label, input) => {
    expect((await post('search', { projectId, ...input })).status).toBe(400);
  });

  describe('file read', () => {
    let root: string;
    let readId: string;
    const read = (input: object) => post('read', { projectId: readId, ...input });
    const numbered = (from: number, lines: string[]) =>
      lines.map((line, index) => `${from + index}\t${line}`).join('\n');
    const longLine = 'x'.repeat(3000);
    const key = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAx1234abcdEFGHijklMNOPqrst',
      'QWERTYUIOPasdfghjkl0987654321zxcvbnm+/AB',
      'ZXCVBNMlkjhgfdsa1234567890qwertyuiopAS==',
      '-----END RSA PRIVATE KEY-----',
    ];

    beforeAll(async () => {
      root = repository({
        '.gitignore': '*.log\n',
        '.env': 'TOKEN=1\n',
        'src/lines.ts': Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
        'src/main.ts': 'main\n',
        'key.txt': ['intro', 'more', ...key, 'outro'].join('\n') + '\n',
        'long.txt': Array.from({ length: 30 }, () => longLine).join('\n') + '\n',
        'changing.ts': 'first\n',
        'empty.txt': '',
      });
      write(root, 'debug.log', 'ignored\n');
      write(root, 'bin.dat', 'a\0b');
      write(root, 'big.txt', 'a'.repeat(1024 * 1024 + 1));
      symlinkSync(join(root, 'src/main.ts'), join(root, 'link.ts'));
      readId = await project(root);
    });

    it('pages numbered lines without a gap or a repeat', async () => {
      const first = await read({ path: 'src/lines.ts' });
      expect(first).toEqual({
        status: 200,
        body: {
          outcome: 'ok',
          path: 'src/lines.ts',
          startLine: 1,
          endLine: 200,
          totalLines: 250,
          nextStartLine: 201,
          version: expect.stringMatching(/^[0-9a-f]{16}$/),
          content: numbered(
            1,
            Array.from({ length: 200 }, (_, i) => `line ${i + 1}`),
          ),
        },
      });
      const second = await read({ path: 'src/lines.ts', startLine: 201, endLine: 900 });
      expect(second.body).toMatchObject({
        startLine: 201,
        endLine: 250,
        nextStartLine: null,
        version: first.body.version,
        content: numbered(
          201,
          Array.from({ length: 50 }, (_, i) => `line ${i + 201}`),
        ),
      });
    });

    it('masks a private key block that crosses a page boundary on both pages', async () => {
      const first = await read({ path: 'key.txt', endLine: 4 });
      const second = await read({ path: 'key.txt', startLine: 5 });
      expect(first.body.content).toBe(numbered(1, ['intro', 'more', '[secret]', '[secret]']));
      expect(second.body.content).toBe(numbered(5, ['[secret]', '[secret]', '[secret]', 'outro']));
    });

    it('cuts long lines and moves endLine back to fit the answer budget', async () => {
      const { body } = await read({ path: 'long.txt' });
      expect(toolBytes(body)).toBeLessThanOrEqual(CODE_ANSWER_MAX_BYTES);
      expect(body.endLine).toBeGreaterThanOrEqual(1);
      expect(body.endLine).toBeLessThan(30);
      expect(body.nextStartLine).toBe(body.endLine + 1);
      expect(body.content.split('\n')[0]).toBe(
        `1\t${'x'.repeat(1000)} [line cut: 1000 of 3000 characters shown]`,
      );
    });

    it('answers an old expectedVersion with changed after the file changes', async () => {
      const before = await read({ path: 'changing.ts' });
      write(root, 'changing.ts', 'second\nthird\n');
      const after = await read({ path: 'changing.ts', expectedVersion: before.body.version });
      expect(after).toEqual({
        status: 200,
        body: {
          outcome: 'changed',
          path: 'changing.ts',
          version: expect.not.stringMatching(before.body.version),
          totalLines: 2,
        },
      });
    });

    it.each(['.env', 'debug.log', 'link.ts', 'missing.ts'])(
      'answers %s as unavailable',
      async (path) => {
        expect(await read({ path })).toEqual({
          status: 200,
          body: { outcome: 'unavailable', path },
        });
      },
    );

    it.each([
      ['a folder', 'src', { outcome: 'directory', hint: expect.stringContaining('code.get-tree') }],
      ['a binary file', 'bin.dat', { outcome: 'no_content', reason: 'binary', size: 3 }],
      ['a file over 1 MiB', 'big.txt', { outcome: 'no_content', reason: 'too_large' }],
      [
        'an empty file',
        'empty.txt',
        { outcome: 'ok', totalLines: 0, content: '', endLine: null, nextStartLine: null },
      ],
    ])('answers %s', async (_label, path, expected) => {
      expect(await read({ path })).toMatchObject({ status: 200, body: { path, ...expected } });
    });

    it('answers a startLine beyond the end with no content and the true total', async () => {
      expect((await read({ path: 'src/main.ts', startLine: 9 })).body).toMatchObject({
        outcome: 'ok',
        startLine: 9,
        totalLines: 1,
        content: '',
        nextStartLine: null,
      });
    });

    it.each(['/etc/passwd', '../outside.ts', 'src/../main.ts'])(
      'refuses the path %s',
      async (path) => {
        expect((await read({ path })).status).toBe(400);
      },
    );

    it('reads the file of a track checkout, not of Main', async () => {
      const track = await api.storage.createTrack(createTrackInput(readId));
      const checkout = join(tempDir('code-track-'), 'track');
      git(root, 'worktree', 'add', '-q', '-b', track.branch, checkout);
      write(checkout, 'src/main.ts', 'track\n');
      await api.storage.createWorktree({
        projectId: readId,
        trackId: track.id,
        name: track.slug,
        path: checkout,
        branch: track.branch,
        baseBranch: track.baseBranch,
        baseSha: track.baseSha,
        createdByType: 'user',
      });
      const answer = await read({ path: 'src/main.ts', trackId: track.id });
      expect(answer.body).toMatchObject({ outcome: 'ok', content: '1\ttrack' });
    });
  });

  describe('masked URL user information at the operator boundary', () => {
    let maskedId: string;
    const masked = 'src/remote.ts:1:const remote = \\"ssh://[secret]@example.test/repo\\";';

    beforeAll(async () => {
      maskedId = await project(
        repository({ 'src/remote.ts': 'const remote = "ssh://git@example.test/repo";\n' }),
      );
    });

    it('keeps the marker in the content of read-file', async () => {
      const { body } = await post('read', { projectId: maskedId, path: 'src/remote.ts' });
      expect(serializeOperatorResult(body)).toContain('ssh://[secret]@example.test/repo');
    });

    it.each([{}, { regex: true }])(
      'keeps the marker in the matched lines of search with %j',
      async (mode) => {
        const { body } = await post('search', {
          projectId: maskedId,
          text: 'secret',
          output: 'lines',
          ...mode,
        });
        expect(serializeOperatorResult(body)).toContain(masked);
      },
    );
  });
});
