import {
  appendFileSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copilotReader } from './copilot';

// Layer: actual bytes and file identity are needed to exercise a split append and rotation.
describe('Copilot open prompts', () => {
  const events = readFileSync(join(__dirname, 'copilot.jsonl'), 'utf8').trimEnd().split('\n');
  const providerSessionId = '2d80d87f-7de1-4803-8e76-7cd37f5e8ca8';
  const directory = mkdtempDisposableSync(join(tmpdir(), 'copilot-log-'));
  const path = join(directory.path, 'events.jsonl');
  const reader = () => {
    const read = copilotReader({ path, providerSessionId });
    return async () => (await read([]))?.open ?? null;
  };
  const through = (index: number) => events.slice(0, index + 1).join('\n') + '\n';
  afterAll(() => directory.remove());

  it.each([
    [1, 'call_ac8f4b128858', 1],
    [3, 'call_520a70cf057d', 2],
    [7, 'call_268d44abe771', 9],
    [9, '788cbaa4-5265-4ffb-8a1c-0102eb3bf97d', 0],
    [11, 'f4ec9c9f-51a7-41ba-a28e-7de527094764', 0],
  ] as const)('reads both snapshots around event %i of the recording', async (index, id, n) => {
    writeFileSync(path, through(index));
    const read = copilotReader({ path, providerSessionId });
    const expected = {
      id,
      createdAt: Date.parse(JSON.parse(events[index === 7 ? 5 : index]).timestamp),
      subagent:
        index === 11 ? { id: '230ac30a-801a-4129-87d1-f3ab982bec23', type: 'Copilot' } : null,
      ...(n
        ? {
            kind: 'question',
            question: {
              parts: [
                {
                  text: 'Which color ' + n + '?',
                  header: 'Color',
                  multiSelect: false,
                  options: ['Red', 'Blue'].map((label) => ({ label: label + n, description: '' })),
                },
              ],
            },
          }
        : { kind: 'permission', tool: 'shell' }),
    };
    const snapshot = await read([]);
    expect(snapshot?.open).toEqual([expected]);
    const known = [{ ...snapshot!.open[0], requestId: 'this-request' }];
    expect((await read(known))?.open).toEqual([expected]);
    appendFileSync(path, events[index + 1] + '\n');
    expect(await read(known)).toEqual({ open: [], ended: new Map([['this-request', null]]) });
    expect(await reader()()).toEqual([]);
  });

  it('resumes at the partial line and resets after resume, truncation and replacement', async () => {
    const read = reader();
    writeFileSync(path, through(1).slice(0, -3));
    expect(await read()).toBeNull();
    appendFileSync(path, through(1).slice(-3));
    expect(await read()).toHaveLength(1);
    appendFileSync(path, '{"type":"session.resume"}\n');
    expect(await read()).toEqual([]);
    expect(await reader()()).toEqual([]);
    writeFileSync(path, through(1));
    expect(await read()).toHaveLength(1);
    writeFileSync(path + '.new', through(9));
    renameSync(path + '.new', path);
    expect(await read()).toMatchObject([{ kind: 'permission' }]);
    expect(await copilotReader({ path, providerSessionId: 'foreign' })([])).toBeNull();
    appendFileSync(path, '{bad}\n');
    expect(await read()).toBeNull();
    appendFileSync(path, '{"type":"session.resume"}\n');
    expect(await read()).toEqual([]);
  });

  it('starts again when the file was rewritten and is longer than before', async () => {
    const read = reader();
    writeFileSync(path, through(1));
    expect(await read()).toHaveLength(1);
    // The old position is now inside this long line.
    const line = JSON.stringify({ type: 'assistant.message', text: 'x'.repeat(65536) }) + '\n';
    writeFileSync(path, through(0) + line + events[9] + '\n');
    expect(await read()).toMatchObject([{ kind: 'permission' }]);
  });

  it('sees another prompt that replaced the known one in the same bytes', async () => {
    writeFileSync(path, through(1));
    const read = copilotReader({ path, providerSessionId });
    const known = [{ ...(await read([]))!.open[0], requestId: 'entry' }];
    const other = 'other'.padEnd(known[0].id.length, '_');
    writeFileSync(path, through(1).replace(known[0].id, other));
    const snapshot = await read(known);
    expect(snapshot).toMatchObject({ open: [{ id: other }] });
    expect(snapshot!.ended.size).toBe(0);
  });

  it.each([
    ['at once', []],
    ['after an empty reading', ['']],
  ])('reads no other session that was written into the same file (%s)', async (_name, before) => {
    const foreign = readFileSync(
      join(__dirname, '../__fixtures__/copilot-events-multiturn.jsonl'),
      'utf8',
    );
    writeFileSync(path, through(1));
    const read = copilotReader({ path, providerSessionId });
    const known = [{ ...(await read([]))!.open[0], requestId: 'entry' }];
    for (const content of before) {
      writeFileSync(path, content);
      expect(await read(known)).toEqual({ open: [], ended: new Map() });
    }
    // Its last resume is later than the known question.
    writeFileSync(path, foreign);
    expect(await read(known)).toBeNull();
    expect(await read(known)).toBeNull();
    writeFileSync(path, through(2));
    expect(await read(known)).toEqual({ open: [], ended: new Map([['entry', null]]) });
  });

  it('keeps simultaneous sub-agent permissions past the main turn and ignores a late end', async () => {
    const other = events[11].replace('230ac30a', '330ac30a').replace('f4ec9c9f', 'a4ec9c9f');
    writeFileSync(
      path,
      through(11) + other + '\n{"type":"assistant.turn_end"}\n' + events[10] + '\n',
    );
    const read = reader();
    expect(await read()).toHaveLength(2);
    appendFileSync(path, events[12] + '\n');
    expect(await read()).toMatchObject([
      { kind: 'permission', subagent: { id: expect.stringMatching(/^330/) } },
    ]);
  });

  it('reads only a bounded tail of a 50 MiB transcript even across a cut record', async () => {
    const line = JSON.stringify({ type: 'assistant.message', text: 'x'.repeat(65536) }) + '\n';
    writeFileSync(path, through(0) + line.repeat(800) + events[1] + '\n');
    expect(await reader()()).toMatchObject([{ id: 'call_ac8f4b128858' }]);
  });
});
