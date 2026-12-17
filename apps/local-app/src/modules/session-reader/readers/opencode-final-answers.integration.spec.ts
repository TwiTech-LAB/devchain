import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOpencodeV2FixtureDb,
  V2_FIXTURE_PROJECT,
  V2_FIXTURE_SESSION,
} from '../__fixtures__/opencode-v2-fixture-db';
import { readOpenCodeFinals } from './opencode-final-answers';

const text = (value: string) => ({ type: 'text', text: value });
const tool = (status: string) => ({
  type: 'tool',
  state: { status, content: [text('tool result')] },
});
const completed = tool('completed');
const progress = text('Checking');
const answer = text('Answer');

// A disposable SQLite file exercises native part order, row filtering and cursor advancement.
describe('readOpenCodeFinals', () => {
  let directory: string;
  let file: string;
  const { id, timeCreated } = V2_FIXTURE_SESSION;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'opencode-finals-'));
    file = join(directory, 'fixture.db');
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('reads only the final sentence after a completed tool in the native v2 session', () => {
    createOpencodeV2FixtureDb(file, {
      projects: [V2_FIXTURE_PROJECT],
      sessions: [V2_FIXTURE_SESSION],
    });
    const page = readOpenCodeFinals(file, id, timeCreated, undefined, false);
    expect(page.finals).toEqual([
      {
        turnId: V2_FIXTURE_SESSION.messages[1].id,
        completedAt: new Date(1_800).toISOString(),
        text: 'The note.txt file contains the single line "hello fixture".',
      },
    ]);
    expect(readOpenCodeFinals(file, id, timeCreated, page.cursor, false).finals).toEqual([]);
  });

  it.each([
    [
      'two tools',
      [progress, completed, text('Checking again'), completed, answer, text('Done')],
      ['Answer\nDone'],
    ],
    ['no answer after the last tool', [progress, completed, answer, completed], []],
    [
      'hidden text only',
      [
        progress,
        completed,
        { ...answer, synthetic: true },
        { ...answer, ignored: true },
        { type: 'reasoning', text: 'hidden' },
      ],
      [],
    ],
    ['an unresolved call before a completed one', [tool('running'), completed, answer], []],
    ['missing tool state', [{ type: 'tool' }, answer], []],
    ['a failed tool', [tool('error'), answer], []],
    ['compaction', [{ type: 'compaction' }, completed, answer], []],
    ['too many parts', [...Array(127).fill(progress), completed, answer], []],
    ['too much answer text', [completed, text('x'.repeat(2 * 1024 * 1024 + 1))], []],
  ] as const)('selects only proven trailing text with %s', (_, content, expected) => {
    createOpencodeV2FixtureDb(file, {
      projects: [V2_FIXTURE_PROJECT],
      sessions: [
        {
          ...V2_FIXTURE_SESSION,
          messages: [
            {
              id: 'mixed',
              seq: 1,
              type: 'assistant',
              timeCreated,
              data: { finish: 'stop', time: { completed: timeCreated }, content },
            },
          ],
        },
      ],
    });
    const page = readOpenCodeFinals(file, id, timeCreated, undefined, false);
    expect(page.finals.map((item) => item.text)).toEqual(expected);
  });
});
