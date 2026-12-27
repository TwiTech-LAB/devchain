import {
  appendFileSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devinReader } from './devin';
import type { KnownPrompt } from './types';

// Real log bytes exercise the repeated nodes, split writes and file replacement together.
describe('Devin open prompts', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'devin-prompts-'));
  const path = join(directory.path, 'log.jsonl');
  const meta = join(directory.path, 'meta.json');
  const source = { path, providerSessionId: 'one-colour' };
  const [
    invalid,
    validation,
    multi,
    fruits,
    colour,
    red,
    reply,
    canceled,
    user,
    sub,
    child,
    rejected,
    approved,
    escaped,
  ] = readFileSync(join(__dirname, 'devin.jsonl'), 'utf8').trim().split('\n');
  const blue = red.replace('Red', 'Blue').replace('12:58:43.323', '12:58:49.435');
  const id = JSON.parse(colour).node.message.tool_calls[0].id;
  const lines = (...events: string[]) => events.join('\n') + '\n';
  beforeEach(() => {
    writeFileSync(meta, JSON.stringify({ id: source.providerSessionId }));
    writeFileSync(path, lines(colour));
  });
  afterAll(() => directory.remove());

  it('reads each prefix of a turn, including a failed call, its retry and a multipart answer', async () => {
    writeFileSync(path, '');
    const read = devinReader(source);
    const known: KnownPrompt[] = [];
    for (const [line, index] of [
      [invalid, 0],
      ['{"kind":"live_row"}', 0],
      [invalid, 0],
      [validation, -1],
      [multi, 1],
      [multi, 1],
      [fruits, -1],
      ['{"kind":"tool_call_update"}', -1],
    ] as const) {
      appendFileSync(path, lines(line));
      const snapshot = await read(known);
      expect(snapshot).toEqual(await devinReader(source)(known));
      if (index === -1) {
        expect(snapshot?.open).toEqual([]);
        expect(snapshot?.ended.get('request-0')).toBeNull();
        if (known.length === 2)
          expect(snapshot?.ended.get('request-1')).toEqual([['Apple'], ['Monday']]);
      } else {
        const call = JSON.parse(index ? multi : invalid).node.message.tool_calls[0];
        expect(snapshot?.open).toMatchObject([
          {
            id: JSON.stringify([call.id, 0]),
            kind: 'question',
            subagent: null,
            question: {
              parts: [
                {
                  text: 'Pick a fruit',
                  header: 'Fruit',
                  multiSelect: true,
                  options: [
                    { label: 'Apple', description: index ? 'Red or green apple' : '' },
                    { label: 'Pear' },
                  ],
                },
                { text: 'Pick a day', multiSelect: false },
              ],
            },
          },
        ]);
        known[index] = { ...snapshot!.open[0], requestId: 'request-' + index };
        expect(snapshot!.ended.has(known[index].requestId)).toBe(false);
      }
    }
  });

  it('does not reopen a validation failure when the relay clock is up to one second ahead', async () => {
    const id = JSON.parse(invalid).node.message.tool_calls[0].id;
    const at = 1798289922653;
    const call = { kind: 'question' as const, id, firedAtMs: at + 1000 };
    const read = devinReader({ ...source, devinHooks: () => ({ calls: [call], posts: [] }) });
    writeFileSync(path, lines(invalid));
    const known = [{ ...(await read([]))!.open[0], requestId: 'failed' }];
    appendFileSync(path, lines(validation));
    expect(await read(known)).toEqual({
      open: [],
      ended: new Map([['failed', null]]),
      devinResults: new Map([[id, at]]),
    });
    call.firedAtMs++;
    expect((await read([]))?.open).toMatchObject([
      { id: JSON.stringify([id, 1]), createdAt: call.firedAtMs },
    ]);
  });

  it('uses only a newer pre-hook to reopen after revert and counts results across a restart', async () => {
    const pre = [{ kind: 'question' as const, id, firedAtMs: 1798289922686 }];
    const post: { id: string; firedAtMs: number }[] = [];
    const hooks = { ...source, devinHooks: () => ({ calls: pre, posts: post }) };
    const read = devinReader(hooks);
    const first = { ...(await read([]))!.open[0], requestId: 'first' };
    expect(first).toMatchObject({ id: JSON.stringify([id, 0]), createdAt: 1798289922665 });
    post.push({ id, firedAtMs: 1798289923321 });
    expect(await read([first])).toMatchObject({ open: [], ended: new Map() });
    appendFileSync(path, lines(colour));
    expect(await read([first])).toMatchObject({ open: [], ended: new Map() });
    appendFileSync(path, lines(red, reply));
    expect((await read([first]))?.ended.get('first')).toEqual([['Red']]);
    post[0].firedAtMs = 1798289927000;
    expect((await read([]))?.open).toEqual([]);
    pre[0].firedAtMs = 1798289927930;
    const repeat = { ...(await read([]))!.open[0], requestId: 'second' };
    expect(repeat).toEqual({
      ...first,
      requestId: 'second',
      id: JSON.stringify([id, 1]),
      createdAt: pre[0].firedAtMs,
    });
    appendFileSync(path, lines(colour));
    expect((await devinReader(source)([]))?.open).toEqual([]);
    expect(await devinReader(hooks)([repeat])).toMatchObject({
      open: [{ id: repeat.id }],
      ended: new Map(),
    });
    appendFileSync(path, lines(canceled));
    expect(await read([repeat])).toMatchObject({ open: [], ended: new Map([['second', null]]) });
  });

  it('retains the answer when the request becomes known after the result', async () => {
    const read = devinReader(source);
    const first = { ...(await read([]))!.open[0], requestId: 'first' };
    appendFileSync(path, lines(red));
    const consumed = await read([]);
    const later = await read([first]);
    expect({ time: consumed?.devinResults?.get(id), answer: later?.ended.get('first') }).toEqual({
      time: 1798289923323,
      answer: [['Red']],
    });
  });

  it.each([false, true])(
    'replays each occurrence of a reverted question (oversized append: %s)',
    async (oversized) => {
      const pre = { kind: 'question' as const, id, firedAtMs: 1798289922686 };
      const read = devinReader({ ...source, devinHooks: () => ({ calls: [pre], posts: [] }) });
      const first = { ...(await read([]))!.open[0], requestId: 'first' };
      appendFileSync(path, lines(red));
      await read([first]);
      pre.firedAtMs = 1798289927930;
      const repeat = { ...(await read([]))!.open[0], requestId: 'second' };
      expect(repeat.id).toBe(JSON.stringify([id, 1]));
      expect((await read([repeat]))?.ended.has('second')).toBe(false);
      if (oversized) {
        // The first result now lies outside a fresh tail. A partial line proves nothing.
        appendFileSync(
          path,
          JSON.stringify({ kind: 'live_row', text: 'x'.repeat(5 * 1024 * 1024) }),
        );
        expect(await read([repeat])).toBeNull();
        appendFileSync(path, '\n');
      }
      appendFileSync(path, lines(colour, blue));
      await read([]);
      const replay = await read([first, repeat]);
      pre.firedAtMs += 10000;
      const next = await read([]);
      expect(next?.open[0]?.id).toBe(JSON.stringify([id, 2]));
      expect(replay?.ended).toEqual(
        new Map([
          ['first', [['Red']]],
          ['second', [['Blue']]],
        ]),
      );
    },
  );

  // Real appends put the first result outside a fresh tail. Interpose only at the final file check.
  it.each(['append', 'failed stat'])(
    'preserves the occurrence across a concurrent %s',
    async (change) => {
      const pre = { kind: 'question' as const, id, firedAtMs: 1798289927930 };
      const read = devinReader({ ...source, devinHooks: () => ({ calls: [pre], posts: [] }) });
      appendFileSync(path, lines(red));
      await read([]);
      const padding = JSON.stringify({ kind: 'live_row', text: 'x'.repeat(2 * 1024 * 1024) });
      appendFileSync(path, lines(padding));
      await read([]);
      appendFileSync(path, lines(padding));
      const repeat = { ...(await read([]))!.open[0], requestId: 'second' };
      expect(repeat.id).toBe(JSON.stringify([id, 1]));
      appendFileSync(path, lines(colour, blue));
      const fs = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
      const stat = fs.stat;
      const check = jest.spyOn(fs, 'stat').mockImplementationOnce(async () => {
        if (change === 'failed stat') throw new Error('temporary error');
        appendFileSync(path, lines(reply));
        return stat(path);
      });
      try {
        const reading = await read([repeat]);
        if (change === 'failed stat') expect(reading).toBeNull();
      } finally {
        check.mockRestore();
      }
      const retried = await read([repeat]);
      pre.firedAtMs += 10000;
      const next = await read([]);
      expect({ answer: retried?.ended.get('second'), next: next?.open[0]?.id }).toEqual({
        answer: [['Blue']],
        next: JSON.stringify([id, 2]),
      });
    },
  );

  it('distinguishes identical questions in the same turn', async () => {
    const read = devinReader(source);
    const first = (await read([]))!.open[0];
    appendFileSync(path, lines(colour, red, colour.replace(id, 'second')));
    const snapshot = await read([{ ...first, requestId: 'first' }]);
    expect(snapshot?.open).toEqual([{ ...first, id: '["second",0]' }]);
    expect(snapshot?.ended.get('first')).toEqual([['Red']]);
  });

  it('ignores sub-agent nodes and omits abandoned calls without proving an end', async () => {
    const read = devinReader(source);
    const first = (await read([]))!.open[0];
    const known = [{ ...first, requestId: 'first' }];
    appendFileSync(path, lines(sub, child));
    expect((await read(known))?.open).toEqual([first]);
    appendFileSync(path, lines(user));
    expect(await read(known)).toMatchObject({ open: [], ended: new Map() });
  });

  it.each([
    [fruits.replace('["Monday"]', '["Other"],"custom_text":"Any day"'), [['Apple'], ['Any day']]],
    [fruits.replace('{"question_index":0,"selected":["Apple"]},', ''), [[], ['Monday']]],
    [
      rejected.replace(
        JSON.parse(rejected).node.message.tool_call_id,
        JSON.parse(multi).node.message.tool_calls[0].id,
      ),
      null,
    ],
  ] as const)('reads the ordered receipt for case %#', async (result, expected) => {
    writeFileSync(path, lines(multi));
    const read = devinReader(source);
    const known = [{ ...(await read([]))!.open[0], requestId: 'question' }];
    appendFileSync(path, lines(result));
    expect((await read(known))?.ended.get('question')).toEqual(expected);
  });

  it.each<[string, string, number]>([
    ['command completed', approved, 1798289927438],
    ['Escape', escaped, 1798291873950],
    ['sub-agent denied', rejected, 1798289926730],
  ])(
    'reports only a matching permission result, including after a late hook (%s)',
    async (_, result, firedAtMs) => {
      const { tool_call_id: id, metadata } = JSON.parse(result).node.message;
      const at = Date.parse(metadata.created_at);
      const calls = [{ kind: 'permission' as const, id, firedAtMs }];
      const read = devinReader({ ...source, devinHooks: () => ({ calls, posts: [] }) });
      writeFileSync(path, lines(sub, child, result.replace(id, 'different')));
      expect((await read([]))?.devinResults).toEqual(new Map());
      calls[0].firedAtMs = at + 1001;
      appendFileSync(path, lines(result));
      expect((await read([]))?.devinResults).toEqual(new Map([[id, at]]));
      calls[0].firedAtMs = firedAtMs;
      expect((await read([]))?.devinResults).toEqual(new Map([[id, at]]));
      expect((await devinReader(source)([]))?.devinResults).toEqual(new Map());
    },
  );

  it('reports the result time for a question even when it finished before the first read', async () => {
    writeFileSync(path, lines(colour, red));
    const read = devinReader({
      ...source,
      devinHooks: () => ({
        calls: [{ kind: 'question', id, firedAtMs: 1798289922686 }],
        posts: [],
      }),
    });
    expect(await read([])).toMatchObject({
      open: [],
      devinResults: new Map([[id, 1798289923323]]),
    });
  });

  it('skips a cut first line, waits for the final newline and checks meta on every read', async () => {
    writeFileSync(
      path,
      lines(JSON.stringify({ kind: 'live_row', padding: 'x'.repeat(4 * 1024 * 1024) }), colour),
    );
    const read = devinReader(source);
    const first = (await read([]))!.open[0];
    expect(first.id).toBe(JSON.stringify([id, 0]));
    const known = [{ ...first, requestId: 'first' }];
    appendFileSync(path, red);
    expect(await read(known)).toBeNull();
    appendFileSync(path, '\n');
    writeFileSync(meta, '{"id":"other"}');
    expect(await read(known)).toBeNull();
    writeFileSync(meta, JSON.stringify({ id: source.providerSessionId }));
    expect((await read(known))?.ended.get('first')).toEqual([['Red']]);
  });

  it.each(['truncate', 'replace', 'rewrite'])(
    'does not infer an end after a %s',
    async (change) => {
      const read = devinReader(source);
      const known = [{ ...(await read([]))!.open[0], requestId: 'first' }];
      if (change === 'replace') renameSync(path, path + '.old');
      writeFileSync(path, change === 'truncate' ? lines(user) : lines(user, reply, reply, reply));
      expect(await read(known)).toBeNull();
      expect(await read(known)).toMatchObject({ open: [], ended: new Map() });
    },
  );
});
