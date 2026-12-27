import {
  appendFileSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexReader } from './codex';

// Layer: only real bytes can exercise a split append, rotation and incremental turn boundaries.
describe('Codex open prompts', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'codex-prompts-'));
  const path = join(directory.path, 'events.jsonl');
  const [header, start, call, output] = readFileSync(join(__dirname, 'codex.jsonl'), 'utf8').split(
    '\n',
  );
  const reader = () => codexReader({ path, providerSessionId: JSON.parse(header).payload.id });
  const lines = (...events: string[]) => events.join('\n') + '\n';
  afterAll(() => directory.remove());

  it('ignores a repeated turn start and an unrelated output before the next turn', async () => {
    writeFileSync(path, lines(header, start, call));
    const read = reader();
    const [opening] = (await read([]))!.open;
    expect(opening).toMatchObject({
      createdAt: Date.parse(JSON.parse(call).timestamp),
      subagent: null,
      kind: 'question',
    });
    const known = [{ ...opening, requestId: 'request' }];
    appendFileSync(path, lines(start, output.replace('call_9fea7d9095e4', 'other')));
    expect((await read(known))?.open).toEqual([opening]);
    appendFileSync(path, lines(start.replace(JSON.parse(start).payload.turn_id, 'next')));
    expect(await read(known)).toEqual({ open: [], ended: new Map([['request', null]]) });
  });

  it('never applies an end from an incomplete or replaced file', async () => {
    const read = reader();
    writeFileSync(path, lines(header, start, call));
    const known = [{ ...(await read([]))!.open[0], requestId: 'request' }];
    appendFileSync(path, output);
    expect(await read(known)).toBeNull();
    renameSync(path, path + '.old');
    expect(await read(known)).toBeNull();
    writeFileSync(path, lines(header, start, call, output));
    expect(await read(known)).toBeNull();
    renameSync(path + '.old', path);
    appendFileSync(path, '\n');
    expect((await read(known))?.ended.get('request')).toEqual([
      ['Blue'],
      ['Pear, green, own, words "x"'],
    ]);
  });

  const later = start.replace(JSON.parse(start).timestamp, JSON.parse(output).timestamp);
  const next = later.replace(JSON.parse(start).payload.turn_id, 'next');

  it.each(['replacement', 'truncation', 'longer rewrite'])(
    'rechecks the session after a %s and keeps a missing call until its own end',
    async (change) => {
      writeFileSync(path, lines(header, start, call));
      const read = reader();
      const known = [{ ...(await read([]))!.open[0], requestId: 'request' }];
      if (change === 'replacement') {
        writeFileSync(path + '.new', lines(header, start));
        renameSync(path + '.new', path);
      } else if (change === 'truncation') writeFileSync(path, lines(header));
      else writeFileSync(path, lines(header, start, JSON.stringify({ text: 'x'.repeat(8192) })));

      expect(await read(known)).toBeNull();
      const missing = { open: [], ended: new Map() };
      expect(await read(known)).toEqual(missing);
      appendFileSync(path, lines(later));
      expect(await read(known)).toEqual(missing);
      if (change === 'replacement') {
        appendFileSync(path, lines(output));
        expect((await read(known))?.ended.get('request')).toEqual([
          ['Blue'],
          ['Pear, green, own, words "x"'],
        ]);
      } else {
        appendFileSync(path, lines(next));
        expect(await read(known)).toEqual({ open: [], ended: new Map([['request', null]]) });
      }
    },
  );

  it('waits through a malformed complete line until a later turn and reads its question', async () => {
    writeFileSync(path, lines(header, start, call));
    const read = reader();
    const known = [{ ...(await read([]))!.open[0], requestId: 'request' }];
    appendFileSync(path, lines('{bad}', later));
    expect(await read(known)).toBeNull();
    expect(await read(known)).toBeNull();
    appendFileSync(path, lines(next, call.replace('call_9fea7d9095e4', 'second')));
    const snapshot = await read(known);
    expect(snapshot?.ended).toEqual(new Map([['request', null]]));
    expect(snapshot?.open).toMatchObject([{ id: 'second' }]);
  });

  it('holds an unreadable form, skips async calls and never invents results between reads', async () => {
    writeFileSync(
      path,
      lines(
        header,
        start,
        call,
        output,
        call.replace('request_user_input', 'request_user_input_async'),
      ),
    );
    const read = reader();
    expect(await read([])).toEqual({ open: [], ended: new Map() });
    const broken = JSON.parse(call);
    broken.payload.arguments = 'unreadable';
    appendFileSync(path, lines(JSON.stringify(broken)));
    expect((await read([]))?.open).toMatchObject([
      { question: { parts: [], text: 'Answer in terminal' } },
    ]);
  });
});
