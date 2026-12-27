import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { Test } from '@nestjs/testing';
import { ValidationError } from '../../../common/errors/error-types';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { AgentReportStore, type AgentReportOwner } from './agent-report.store';

const main: AgentReportOwner = {
  projectId: 'p',
  trackId: null,
  agentId: 'a',
  sessionId: 's',
  startedAt: '2026-01-01T00:00:00.000Z',
  parentSessionId: null,
  providerSessionId: 'native',
  transcriptPath: '/synthetic',
};
const track = { ...main, trackId: 'track', agentId: 'b', sessionId: 't' };
const completedAt = '2026-01-01T00:01:00.000Z';
const reply = (turnId: string, text = 'Done') => ({ turnId, completedAt, text });

// A changing row projection isolates the synchronous store. The SQL joins run in SessionRowStore's suite.
describe('AgentReportStore', () => {
  let owners: Map<string, AgentReportOwner>;
  let store: AgentReportStore;
  let journal: ProjectChangeJournal;

  async function createStore(): Promise<AgentReportStore> {
    const module = await Test.createTestingModule({
      providers: [
        AgentReportStore,
        ProjectChangeJournal,
        {
          provide: SessionRowStore,
          useValue: { getAgentReportOwner: (id: string) => owners.get(id) ?? null },
        },
      ],
    }).compile();
    journal = module.get(ProjectChangeJournal);
    return module.get(AgentReportStore);
  }

  beforeEach(async () => {
    owners = new Map([
      ['s', main],
      ['t', track],
    ]);
    store = await createStore();
  });

  it('deduplicates retries by scope and turn, retaining the exact original selection', () => {
    const id = store.capture(main, reply('one'))!;
    expect(store.capture(main, reply('one', 'changed'))).toBe(id);
    store.capture(track, reply('one'));
    store.capture(main, reply('two'));
    expect(store.page('p').items.map((item) => item.sessionId)).toEqual(['s', 't', 's']);
    expect(store.get('p', 's', id)).toStrictEqual({
      projectId: 'p',
      trackId: null,
      agentId: 'a',
      sessionId: 's',
      reportId: id,
      ...reply('one'),
    });
    expect(store.get('other', 's', id)).toBeNull();
    expect(store.get('p', 't', id)).toBeNull();
    expect(store.get('p', 's', 'missing')).toBeNull();
  });

  it.each([
    ['deleted or parked', null],
    ['moved project', { ...main, projectId: 'q' }],
    ['moved track', { ...main, trackId: 'track' }],
    ['reassigned', { ...main, agentId: 'b' }],
    ['replaced session', { ...main, startedAt: completedAt }],
  ] as const)('rejects stale reads and delayed captures when %s', (_, replacement) => {
    const id = store.capture(main, reply('one'))!;
    if (replacement) owners.set('s', replacement);
    else owners.delete('s');
    expect(store.owner('s')).toEqual(replacement);
    expect(store.capture(main, reply('two'))).toBeNull();
    expect(store.page('p').items).toEqual([]);
    expect(store.get('p', 's', id)).toBeNull();
  });

  it('rejects stale provider bindings without losing a previously captured reply', () => {
    const reportId = store.capture(main, reply('one'))!;
    owners.set('s', { ...main, providerSessionId: 'replacement' });
    expect(store.capture(main, reply('two'))).toBeNull();
    owners.set('s', { ...main, transcriptPath: '/replacement' });
    expect(store.capture(main, reply('two'))).toBeNull();
    expect(store.get('p', 's', reportId)?.text).toBe('Done');
  });

  it('journals each new reply once, without its text', () => {
    const { generation } = journal.readAfter('p', null, 0);
    const reportId = store.capture(track, reply('one', 'Private reply'))!;
    store.capture(track, reply('one', 'Private retry'));
    const { entries } = journal.readAfter('p', generation, 0);
    expect(entries).toEqual([
      {
        seq: 1,
        at: expect.any(Number),
        kind: 'report',
        code: 'captured',
        ref: reportId,
        trackId: 'track',
        related: { agentId: 'b', sessionId: 't', turnId: 'one' },
      },
    ]);
  });

  it('keeps project pages and cursor positions independent', () => {
    const other = {
      ...main,
      projectId: 'other',
      sessionId: 'other-session',
      agentId: 'other-agent',
    };
    owners.set(other.sessionId, other);
    const empty = store.page('p');
    store.capture(other, reply('foreign'));
    expect(store.page('p', empty.nextCursor)).toEqual(empty);
    store.capture(main, reply('own'));
    expect(store.page('p').items.map((item) => item.turnId)).toEqual(['own']);
    expect(store.page('other').items.map((item) => item.turnId)).toEqual(['foreign']);
  });

  it('drains independently in observation order, skipping stale rows before the page limit', () => {
    for (let i = 0; i < 12; i++) {
      store.capture(track, reply(String(i)));
      store.capture(main, {
        ...reply(String(i)),
        completedAt: i === 11 ? main.startedAt : completedAt,
      });
    }
    owners.delete('t');
    const first = store.page('p');
    expect(first.hasMore).toBe(true);
    expect(first.items.map((item) => item.turnId)).toEqual(['0', '1', '2', '3', '4']);
    const second = store.page('p', first.nextCursor);
    expect(second.hasMore).toBe(true);
    expect(second.items.map((item) => item.turnId)).toEqual(['5', '6', '7', '8', '9']);
    expect(store.page('p')).toEqual(first);
    expect(store.page('p', first.nextCursor)).toEqual(second);
    const third = store.page('p', second.nextCursor);
    expect(third.items.map((item) => item.turnId)).toEqual(['10', '11']);
    expect(third.hasMore).toBe(false);
    expect(store.page('p', third.nextCursor)).toEqual({
      items: [],
      nextCursor: third.nextCursor,
      hasMore: false,
    });
  });

  it('advances past an entirely stale tail once, then delivers new work', () => {
    store.capture(main, reply('first'));
    const after = store.page('p').nextCursor;
    store.capture(track, reply('stale'));
    owners.delete('t');
    const empty = store.page('p', after);
    expect(empty.items).toEqual([]);
    expect(empty.hasMore).toBe(false);
    expect(empty.nextCursor).not.toBe(after);
    expect(store.page('p', empty.nextCursor)).toEqual(empty);
    store.capture(main, reply('new'));
    expect(store.page('p', empty.nextCursor).items.map((item) => item.turnId)).toEqual(['new']);
  });

  it('rejects foreign, malformed and future cursors, and resets after a restart', async () => {
    const cursor = store.page('p').nextCursor;
    expect(() => store.page('q', cursor)).toThrow(ValidationError);
    for (const invalid of ['', 'bad', cursor + '!', 'a'.repeat(257), cursor.replace(/0$/, '1')]) {
      expect(() => store.page('p', invalid)).toThrow(ValidationError);
    }
    store = await createStore();
    store.capture(main, reply('fresh'));
    expect(store.page('p', cursor)).toEqual({ ...store.page('p'), reset: true });
  });

  it('resets expired history at the oldest retained report after entry eviction', () => {
    const cursor = store.page('p').nextCursor;
    const first = store.capture(main, reply('0'))!;
    for (let i = 1; i <= 257; i++) store.capture(main, reply(String(i)));
    expect(store.get('p', 's', first)).toBeNull();
    const page = store.page('p', cursor);
    expect(page).toEqual({ ...store.page('p'), reset: true });
    expect(page.items[0].turnId).toBe('2');
  });

  it('enforces inclusive UTF-8 limits and evicts whole replies under byte pressure', () => {
    const text = 'é'.repeat(1024 * 1024);
    const turn = 'é'.repeat(256);
    expect(store.capture(main, reply(turn, text + 'x'))).toBeNull();
    expect(store.capture(main, reply(turn + 'x'))).toBeNull();
    const first = store.capture(main, reply(turn, text))!;
    expect(store.get('p', 's', first)?.text.length).toBe(text.length);
    for (let i = 0; i < 8; i++) store.capture(main, reply(String(i), text));
    expect(store.get('p', 's', first)).toBeNull();
    expect(store.page('p').hasMore).toBe(true);
  });

  it('includes the trailing suggestion at character 1,151 and a decision in the middle', () => {
    const text =
      'Result: passed.\n'.padEnd(500, 'x') +
      '\nDecision: postpone release.\n'.padEnd(650, 'y') +
      'Suggestion: check the latest build manually.'.padEnd(45, '!');
    expect(text).toHaveLength(1195);
    const reportId = store.capture(main, reply('one', text));
    const [item] = store.page('p').items;
    expect(item).toStrictEqual({
      projectId: 'p',
      trackId: null,
      agentId: 'a',
      sessionId: 's',
      reportId,
      turnId: 'one',
      completedAt,
      truncated: true,
      summary: expect.any(String),
    });
    expect(item.summary.length).toBeLessThanOrEqual(640);
    expect(item.summary).toContain('Result: passed.');
    expect(item.summary).toContain('Decision: postpone release.');
    expect(item.summary).toContain('Suggestion: check the latest build manually.');
  });

  it('screens credentials before generating a summary and returning selected text', () => {
    const text = [
      'Review https://alice:sensitive@host.test/path?access_token=sensitive',
      'Authorization: Bearer sensitive',
      'Proxy-Authorization: Basic sensitive',
      'API_KEY=sensitive password="sensitive value" token: sensitive',
      'key=hidden,password="another sensitive value"',
      '{"accessToken": "sensitive", "private_key": "sensitive"}',
      'Bearer sensitive x-api-key: sensitive',
      'ghp_sensitive12345678901234567890 sk-proj-sensitive1234567890',
      'github_pat_sensitive1234567890 xoxb-sensitive123456789',
      'dco_sensitive1234567890 eyJabc123.sensitive.signature sk_live_sensitive',
      `dck_${'s'.repeat(43)}`,
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'sensitive',
      '-----END OPENSSH PRIVATE KEY-----',
      'Next step: review results.',
      '-----BEGIN RSA PRIVATE KEY-----',
      'sensitive',
    ].join('\n');
    const id = store.capture(main, reply('one', text))!;
    const safe = store.get('p', 's', id)!.text;
    expect(safe).not.toMatch(/sensitive|alice|PRIVATE KEY|dck_/);
    expect(safe).toContain('host.test/path');
    expect(safe).toContain('Next step: review results.');
    expect(store.page('p').items[0]).toMatchObject({ summary: safe, truncated: false });
  });
});
