import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFinalAnswerEvidence, type FinalAnswerCursor } from './final-answer-evidence';

const timestamp = '2026-06-26T22:19:50.000Z';
const answer = (turnId: string, text = 'Answer') => ({ turnId, completedAt: timestamp, text });
const lines = (...records: object[]) =>
  records.map((record) => JSON.stringify(record) + '\n').join('');
const event = (type: string, turn_id = 'one', extra = {}) => ({
  type: 'event_msg',
  timestamp,
  payload: { type, turn_id, ...extra },
});
const start = event('task_started');
const end = event('task_complete');
const item = (payload: object) => ({ type: 'response_item', timestamp, payload });
const userImage = (image: string) =>
  item({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + image }],
  });
const final = (text = 'Answer', overrides = {}) =>
  item({
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text }],
    ...overrides,
  });
const textBlock = (text: string) => ({ type: 'text', text });
const claude = (
  id: string,
  content: object[],
  stop_reason: string | null = 'end_turn',
  extra = {},
) => ({
  type: 'assistant',
  timestamp,
  message: { role: 'assistant', id, content, stop_reason },
  ...extra,
});
const round = { interactionId: 'interaction', turnId: '0' };
const copilot = (type: string, data: object) => ({ type, data, timestamp });
const begin = copilot('assistant.turn_start', round);
const message = (extra = {}) =>
  copilot('assistant.message', {
    ...round,
    messageId: 'm',
    content: 'Answer',
    reasoningText: 'hidden',
    toolRequests: [],
    ...extra,
  });
const finish = (extra = {}) => copilot('assistant.turn_end', { turnId: '0', ...extra });
const step = {
  step_index: 42,
  type: 'PLANNER_RESPONSE',
  source: 'MODEL',
  status: 'DONE',
  created_at: timestamp,
  content: 'Answer',
  thinking: 'hidden',
};

// Raw JSONL in a disposable file exercises native markers and real byte boundaries before folding.
describe('readFinalAnswerEvidence', () => {
  let directory: string;
  let filePath: string;
  const source = (providerName = 'codex') => ({
    providerName,
    filePath,
    providerSessionId: 'session',
  });
  const read = async (provider: string, ...records: object[]) => {
    await writeFile(filePath, lines(...records));
    return (await readFinalAnswerEvidence(source(provider))).finals;
  };
  const drainCodex = async (cursor?: FinalAnswerCursor) => {
    let pass = await readFinalAnswerEvidence(source(), { cursor });
    const finals = [...pass.finals];
    for (let i = 0; i < 10 && pass.hasMore; i++) {
      pass = await readFinalAnswerEvidence(source(), { cursor: pass.cursor });
      finals.push(...pass.finals);
    }
    expect(pass.hasMore).toBe(false);
    return { finals, cursor: pass.cursor };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'final-evidence-'));
    filePath = join(directory, 'events.jsonl');
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  it('pairs each explicit Codex final once, with or without a repeated completion message', async () => {
    expect(
      await read(
        'codex',
        start,
        final('progress', { phase: 'commentary' }),
        item({ type: 'function_call' }),
        item({ type: 'function_call_output', output: 'hidden' }),
        item({ type: 'reasoning' }),
        final(),
        event('token_count'),
        event('task_complete', 'one', { last_agent_message: 'Answer' }),
        end,
        event('turn_started', 'two'),
        final('Next'),
        event('turn_complete', 'two'),
      ),
    ).toEqual([answer('one'), answer('two', 'Next')]);
  });

  it('keeps Codex turns across large image records, usage and a later turn', async () => {
    const image = 'A'.repeat(5_254_308 - lines(userImage('')).length);
    const input = lines(userImage(image));
    const prefix = lines(start);
    await writeFile(filePath, prefix + input.slice(0, -1));
    const partial = await drainCodex();
    expect(partial.finals).toEqual([]);
    expect(partial.cursor.offset).toBe(Buffer.byteLength(prefix));
    expect(JSON.stringify(partial.cursor).length).toBeLessThan(2048);
    await appendFile(
      filePath,
      '\n' +
        lines(
          event('user_message', 'one', {
            message: 'Inspect',
            images: ['A'.repeat(4 * Math.ceil((10 * 1024 * 1024) / 3))],
          }),
          final(),
          { type: 'token_usage_record', timestamp, payload: { turn_id: 'one', usage: {} } },
          end,
          event('task_started', 'two'),
          final('Later'),
          event('task_complete', 'two'),
        ),
    );
    await rename(filePath, filePath + '.away');
    await expect(
      readFinalAnswerEvidence(source(), { cursor: partial.cursor }),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rename(filePath + '.away', filePath);
    const complete = await drainCodex(partial.cursor);
    expect(complete.finals).toEqual([answer('one'), answer('two', 'Later')]);
    expect((await drainCodex(complete.cursor)).finals).toEqual([]);
  });

  it.each([
    ['garbage', (data: string) => lines(start) + data + lines(userImage('fake'), final(), end)],
    [
      'a tool record',
      (data: string) =>
        lines(start, item({ type: 'function_call_output', output: data }), final(), end),
    ],
    [
      'a conflicting role',
      (data: string) =>
        lines(
          start,
          event('user_message', 'one', { role: 'assistant', message: data }),
          final(),
          end,
        ),
    ],
    [
      'a different session',
      (data: string) => lines(start, { ...userImage(data), sessionId: 'other' }, final(), end),
    ],
    [
      'a different turn',
      (data: string) => lines(start, event('user_message', 'two', { message: data }), final(), end),
    ],
    [
      'an oversized answer',
      (data: string) =>
        lines(start, userImage(data), final(data.slice(0, 2 * 1024 * 1024 + 1)), end),
    ],
    [
      'an over-budget image',
      (data: string) => lines(start, userImage(data.repeat(4)), final(), end),
    ],
    ['an over-budget suffix', (data: string) => data.repeat(4) + lines(start, final(), end)],
    [
      'an abort',
      (data: string) => lines(start, userImage(data), event('turn_aborted'), final(), end),
    ],
    [
      'a trailing tool',
      (data: string) =>
        lines(start, userImage(data), final(), item({ type: 'function_call' }), end),
    ],
    [
      'a completion alone',
      (data: string) =>
        lines(
          start,
          userImage(data),
          event('task_complete', 'one', { last_agent_message: 'Answer' }),
        ),
    ],
  ] as const)(
    'rejects large Codex evidence with %s and accepts the next turn',
    async (_, records) => {
      await writeFile(
        filePath,
        records('A'.repeat(4 * 1024 * 1024)) +
          lines(event('task_started', 'two'), final('Later'), event('task_complete', 'two')),
      );
      expect((await drainCodex()).finals).toEqual([answer('two', 'Later')]);
    },
  );

  it('fences a replacement while waiting for the end of a large Codex input', async () => {
    const prefix = lines(start, userImage('A'.repeat(4 * 1024 * 1024)));
    await writeFile(filePath, prefix.slice(0, -1));
    const { cursor } = await drainCodex();
    await rename(filePath, filePath + '.old');
    await writeFile(filePath, prefix + lines(final(), end));
    expect((await drainCodex(cursor)).finals).toEqual([]);
  });

  it('keeps an explicit final across a matching Codex usage record in the next slice', async () => {
    await writeFile(filePath, lines(start, final()));
    const first = await readFinalAnswerEvidence(source());
    expect(first.finals).toEqual([]);
    await appendFile(
      filePath,
      lines(
        { type: 'token_usage_record', timestamp, payload: { turn_id: 'one', usage: {} } },
        event('token_count'),
        event('task_complete', 'one', { last_agent_message: 'Answer' }),
      ),
    );
    const next = await readFinalAnswerEvidence(source(), { cursor: first.cursor });
    expect(next.finals).toEqual([answer('one')]);
  });

  it.each([
    ['no start', [final(), end]],
    [
      'usage from another turn',
      [start, final(), { type: 'token_usage_record', payload: { turn_id: 'two' } }, end],
    ],
    [
      'last message alone',
      [start, event('task_complete', 'one', { last_agent_message: 'Answer' })],
    ],
    ['conflicting finals', [start, final(), final('other'), end]],
    [
      'conflicting completion',
      [start, final(), event('task_complete', 'one', { last_agent_message: 'other' })],
    ],
    [
      'missing completion ID',
      [start, final(), event('task_complete', 'one', { turn_id: undefined })],
    ],
    ['failed start', [event('task_started', 'one', { success: false }), final(), end]],
    ['cancelled completion', [start, final(), event('task_complete', 'one', { cancelled: true })]],
    [
      'commentary only',
      [
        start,
        final('progress', { phase: 'commentary' }),
        event('task_complete', 'one', { last_agent_message: 'progress' }),
      ],
    ],
    ['missing phase', [start, final('hidden', { phase: undefined }), end]],
    ['wrong role', [start, final('hidden', { role: 'user' }), end]],
    ['wrong turn on response', [start, final('hidden', { turn_id: 'two' }), end]],
    ['wrong completion', [start, final(), event('task_complete', 'two'), end]],
    ['aborted', [start, final(), event('turn_aborted'), end]],
    ['failed', [start, final(), event('task_complete', 'one', { status: 'failed' })]],
    ['later tool', [start, final(), item({ type: 'custom_tool_call' }), end]],
    ['new turn', [start, final(), event('task_started', 'two'), event('task_complete', 'two')]],
    ['invalid date', [start, final(), { ...end, timestamp: 'invalid' }]],
  ] as const)('rejects Codex evidence with %s', async (_label, records) => {
    expect(await read('codex', ...records)).toEqual([]);
  });

  it('only accepts bounded turn IDs and output_text, preserving the completion time', async () => {
    const id = 'é'.repeat(256);
    const tooLong = id + 'x';
    const content = [
      { type: 'reasoning', text: 'hidden' },
      { type: 'output_text', text: 'Answer' },
      { type: 'output_text', text: 'Conclusion' },
    ];
    expect(
      await read(
        'codex',
        event('task_started', tooLong),
        final(),
        event('task_complete', tooLong),
        event('task_started', id),
        final('', { content }),
        { ...event('turn_complete', id), timestamp: '2026-06-27T00:19:50+02:00' },
      ),
    ).toEqual([answer(id, 'Answer\nConclusion')]);
  });

  it.each([
    ['codex', [{ type: 'session_meta', payload: { id: 'other' } }, start, final(), end]],
    ['copilot', [copilot('session.start', { sessionId: 'other' }), begin, message(), finish()]],
    ['claude', [claude('a', [textBlock('hidden')], 'end_turn', { sessionId: 'other' })]],
    ['devin', [step, start, final(), end]],
  ] as const)('skips an unproven %s source', async (provider, records) => {
    expect(await read(provider, ...records)).toEqual([]);
  });

  it('continues a budget-limited turn on an unchanged file', async () => {
    await writeFile(filePath, '\n'.repeat(4095) + lines(start, final(), end));
    const first = await readFinalAnswerEvidence(source());
    expect(first.hasMore).toBe(true);
    expect(first.finals).toEqual([]);
    const next = await readFinalAnswerEvidence(source(), { cursor: first.cursor });
    expect(next.finals).toEqual([answer('one')]);
    expect(next.hasMore).toBe(false);
  });

  it('holds back partial UTF-8 lines and reuses the same cursor after a failed read', async () => {
    const prefix = lines(start);
    const bytes = Buffer.from(prefix + lines(final('👌'), end));
    await writeFile(filePath, bytes);
    const first = await readFinalAnswerEvidence(source(), {
      endExclusive: bytes.indexOf('👌') + 1,
    });
    expect(first.finals).toEqual([]);
    expect(first.cursor.offset).toBe(Buffer.byteLength(prefix));
    const second = await readFinalAnswerEvidence(source(), {
      cursor: first.cursor,
      endExclusive: bytes.length - 1,
    });
    expect(second.finals).toEqual([]);
    await rename(filePath, filePath + '.away');
    await expect(
      readFinalAnswerEvidence(source(), { cursor: second.cursor }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await rename(filePath + '.away', filePath);
    const complete = await readFinalAnswerEvidence(source(), { cursor: second.cursor });
    expect(complete.finals).toEqual([answer('one', '👌')]);
    expect(complete.cursor.offset).toBe(bytes.length);
    expect(complete.hasMore).toBe(false);
  });

  it.each(['provider session', 'inode', 'rewritten prefix'])(
    'drops pending text on a changed %s',
    async (kind) => {
      await writeFile(filePath, lines(start, final()));
      const { cursor } = await readFinalAnswerEvidence(source());
      const next = source();
      if (kind === 'provider session') next.providerSessionId = 'new';
      if (kind === 'inode') await rename(filePath, filePath + '.old');
      if (kind !== 'provider session') await writeFile(filePath, lines(start, final('edited')));
      await appendFile(filePath, lines(end));
      expect((await readFinalAnswerEvidence(next, { cursor })).finals).toEqual([]);
    },
  );

  it('fences history through an unfinished line when starting at EOF', async () => {
    await writeFile(filePath, lines(step).slice(0, -2));
    const { cursor, finals } = await readFinalAnswerEvidence(source('agy'), { startAtEnd: true });
    expect(finals).toEqual([]);
    await appendFile(filePath, '}\n' + lines({ ...step, step_index: 43, content: 'Next' }));
    expect((await readFinalAnswerEvidence(source('agy'), { cursor })).finals).toEqual([
      answer(expect.any(String), 'Next'),
    ]);
  });

  it('advances past an oversized record without treating its suffix as a fresh line', async () => {
    await writeFile(
      filePath,
      'x'.repeat(8 * 1024 * 1024) + lines(step, { ...step, step_index: 43, content: 'Next' }),
    );
    let pass = await readFinalAnswerEvidence(source('agy'));
    expect(pass.hasMore).toBe(true);
    for (let i = 0; i < 10 && pass.hasMore; i++) {
      expect(pass.finals).toEqual([]);
      pass = await readFinalAnswerEvidence(source('agy'), { cursor: pass.cursor });
    }
    expect(pass.finals).toEqual([answer(expect.any(String), 'Next')]);
  });

  it('assembles only visible text from the same Claude message across appends', async () => {
    const first = claude(
      'a',
      [textBlock('First'), { type: 'thinking', thinking: 'hidden' }],
      null,
      { uuid: 'entry' },
    );
    await writeFile(filePath, lines(claude('old', [textBlock('stale')], null), first));
    const { cursor, finals } = await readFinalAnswerEvidence(source('claude'));
    expect(finals).toEqual([]);
    const last = claude('a', [{ type: 'redacted_thinking' }, textBlock('Last')]);
    await appendFile(filePath, lines(first, last, last));
    expect((await readFinalAnswerEvidence(source('claude'), { cursor })).finals).toEqual([
      answer('a', 'First\nLast'),
    ]);
  });

  it('never promotes Claude tool, internal, interrupted or non-main text', async () => {
    const content = [textBlock('hidden')];
    expect(
      await read(
        'claude',
        claude('t', content, 'tool_use'),
        claude('limit', content, 'max_tokens'),
        claude('side', content, 'end_turn', { isSidechain: true }),
        claude('meta', content, 'end_turn', { isMeta: true }),
        claude('error', content, 'end_turn', { isApiErrorMessage: true }),
        claude('synthetic', content, 'end_turn', {
          message: { ...claude('s', content).message, model: '<synthetic>' },
        }),
        claude('tools', [...content, { type: 'tool_use' }], null),
        claude('tools', content),
        claude('internal', [{ type: 'thinking', text: 'hidden' }]),
        claude('unfinished', content, null),
        { type: 'user' },
        claude('unfinished', []),
        claude('', content),
        claude('open', content, null),
      ),
    ).toEqual([]);
  });

  it('counts UTF-8 bytes and discards all of an oversized message, including later fragments', async () => {
    const limit = 'é'.repeat(1024 * 1024);
    await writeFile(
      filePath,
      lines(claude('big', [textBlock(limit)], null), claude('big', [textBlock('overflow')], null)),
    );
    const { cursor } = await readFinalAnswerEvidence(source('claude'));
    await appendFile(
      filePath,
      lines(claude('big', [textBlock('suffix')]), claude('ok', [textBlock(limit)])),
    );
    expect((await readFinalAnswerEvidence(source('claude'), { cursor })).finals).toEqual([
      answer('ok', limit),
    ]);
  });

  it('discards the suffix of a Claude message whose first record exceeded the window', async () => {
    const oversized = claude('a', [textBlock('x'.repeat(4 * 1024 * 1024))], null);
    await writeFile(filePath, lines(oversized, { type: 'progress' }));
    const first = await readFinalAnswerEvidence(source('claude'));
    expect(first.hasMore).toBe(true);
    const second = await readFinalAnswerEvidence(source('claude'), { cursor: first.cursor });
    expect(second.finals).toEqual([]);
    await appendFile(
      filePath,
      lines(
        claude('a', [textBlock('suffix')]),
        claude('b', [textBlock('Answer')]),
        oversized,
        { type: 'user' },
        claude('c', [textBlock('Answer')]),
      ),
    );
    let pass = await readFinalAnswerEvidence(source('claude'), { cursor: second.cursor });
    const finals = [...pass.finals];
    for (let i = 0; i < 3 && pass.hasMore; i++) {
      pass = await readFinalAnswerEvidence(source('claude'), { cursor: pass.cursor });
      finals.push(...pass.finals);
    }
    expect(finals).toEqual([answer('b'), answer('c')]);
  });

  it('pairs visible Copilot messages to the right interaction and round, even when round IDs repeat', async () => {
    const next = { ...round, interactionId: 'second' };
    expect(
      await read(
        'copilot',
        begin,
        message(),
        finish(),
        copilot('assistant.turn_start', next),
        message({ ...next, messageId: 'another' }),
        finish(),
      ),
    ).toEqual([answer('interaction'), answer('second')]);
  });

  it.each([
    [message({ toolRequests: [{ name: 'tool' }] }), finish()],
    [message({ turnId: '1' }), finish()],
    [message({ interactionId: 'other' }), finish()],
    [message({ parentToolCallId: 'sub' }), finish()],
    [message({ isFinal: false }), finish()],
    [message({ toolRequests: undefined }), finish()],
    [message(), finish({ interactionId: 'other' })],
    [message(), finish({ turnId: '1' })],
    [message(), finish({ success: false })],
    [message(), copilot('abort', {})],
  ])('skips ambiguous or failed Copilot round %#', async (msg, ending) => {
    expect(await read('copilot', begin, msg, ending, finish())).toEqual([]);
  });

  it('requires a completed agy model planner step with a stable index and no tool calls', async () => {
    expect(
      await read(
        'agy',
        { ...step, status: 'RUNNING' },
        { ...step, source: 'USER_EXPLICIT' },
        { ...step, tool_calls: [{ name: 'read' }] },
        { ...step, step_index: undefined },
        { ...step, type: 'CHECKPOINT' },
        { ...step, content: '' },
        step,
        step,
      ),
    ).toEqual([answer(expect.any(String))]);
  });

  it('scopes agy turn IDs to the conversation and step across rereads and moves', async () => {
    const [original, next] = await read('agy', step, { ...step, step_index: 43 });
    expect(next.turnId).not.toBe(original.turnId);
    const moved = join(directory, 'moved.jsonl');
    await writeFile(
      moved,
      lines({ ...step, content: 'Edited', created_at: '2026-07-01T00:00:00Z' }),
    );
    const retry = await readFinalAnswerEvidence({ ...source('agy'), filePath: moved });
    expect(retry.finals[0].turnId).toBe(original.turnId);
    const other = await readFinalAnswerEvidence({
      ...source('agy'),
      providerSessionId: 'other-conversation',
    });
    expect(other.finals[0].turnId).not.toBe(original.turnId);
    for (const { turnId } of [original, other.finals[0]]) {
      expect(turnId).not.toMatch(/session|other-conversation|jsonl/);
      expect(Buffer.byteLength(turnId)).toBeLessThanOrEqual(512);
    }
  });

  it('refuses agy evidence without a native conversation ID', async () => {
    await writeFile(filePath, lines(step));
    const result = await readFinalAnswerEvidence({ providerName: 'agy', filePath });
    expect(result.finals).toEqual([]);
  });
});
