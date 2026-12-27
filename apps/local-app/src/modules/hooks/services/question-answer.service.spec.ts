import { EventEmitter2 } from '@nestjs/event-emitter';
import { SESSION_LOG_SIGNAL } from '../../events/signals/session-turn-signals';
import { SessionRowStore } from '../../storage/sessions/session-row.store';
import type { OpenCodeHook } from '../dtos/ask-user-question.dto';
import { Test } from '@nestjs/testing';
import { type PostToolUseHookEvent } from '../dtos/hook-event.dto';
import { nativeAnswerBy, PendingAskUserQuestionService } from './pending-ask-user-question.service';
import { QuestionAnswerService } from './question-answer.service';

const sessionId = 'session';
const questions = [
  {
    question: 'Q?',
    header: 'Part',
    multiSelect: false,
    options: [{ label: 'A', description: '' }],
  },
];
const identity = { sessionId, projectId: 'project', agentId: 'agent', claudeSessionId: 'claude' };
const answers = { 'Q?': 'A' };

// The store and receipt deadline share a clock. Advancing it exposes late deliveries without a live provider.
describe('QuestionAnswerService', () => {
  let store: PendingAskUserQuestionService;
  let service: QuestionAnswerService;
  const open = (toolUseId = 'a') => store.set({ ...identity, toolUseId, questions })!;
  const wait = (signal = new AbortController().signal, firedAtMs = Date.now()) =>
    service.wait(
      {
        sessionId,
        claudeSessionId: 'claude',
        firedAtMs,
        toolName: 'AskUserQuestion',
        toolInput: { questions },
      },
      signal,
    );
  const post = (actual: Record<string, string>, toolUseId = 'a'): PostToolUseHookEvent => ({
    ...identity,
    hookEventName: 'PostToolUse',
    tmuxSessionName: 'pane',
    toolName: 'AskUserQuestion',
    toolUseId,
    toolInput: { questions },
    toolResponse: { answers: actual },
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [PendingAskUserQuestionService, QuestionAnswerService],
    }).compile();
    store = module.get(PendingAskUserQuestionService);
    service = module.get(QuestionAnswerService);
    jest.useFakeTimers();
  });
  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  it.each(['turn', 'session', 'replacement', 'log'])(
    'ends the current wait silently on %s',
    async (end) => {
      const entry = open();
      const held = wait();
      jest.advanceTimersByTime(100);
      if (end === 'turn') store.endMainTurn(sessionId, 'hook', Date.now());
      if (end === 'session') store.clearBySession(sessionId);
      if (end === 'replacement') open('b');
      if (end === 'log') store.clearByToolUseId(sessionId, 'a', 'not_open');
      expect(await held).toEqual({});
      await expect(service.answer(entry, answers)).resolves.toEqual({ status: 'failed' });
    },
  );

  it.each(['answer', 'restore'])(
    'rejects a late hook with identical content after %s',
    async (end) => {
      const first = open();
      const oldTime = Date.now();
      jest.advanceTimersByTime(10);
      if (end === 'restore') store.clearBySession(sessionId);
      else store.clearByToolUseId(sessionId, 'a', 'answered');
      jest.advanceTimersByTime(10);
      const next = open('b');
      expect(next.requestId).not.toBe(first.requestId);
      const held = wait();
      expect(await wait(undefined, oldTime)).toEqual({});
      expect(
        await service.wait(
          {
            sessionId,
            claudeSessionId: 'claude',
            toolName: 'AskUserQuestion',
            firedAtMs: Date.now(),
            toolInput: { questions: [{ ...questions[0], question: 'Other?' }] },
          },
          new AbortController().signal,
        ),
      ).toEqual({});
      const delivered = service.answer(next, answers);
      expect(await held).toEqual({ answers });
      const actual = { 'Q?': 'other' };
      service.receive(post(actual, 'b'));
      expect(await delivered).toEqual({ status: 'terminal', answers: actual });
    },
  );

  it('keeps the original deadlines and never restores the old reply path', async () => {
    const entry = open();
    const short = entry.expiresAt;
    const stop = new AbortController();
    const held = wait(stop.signal);
    const long = entry.createdAt + 86400000;
    expect(entry.expiresAt).toBe(long);
    jest.advanceTimersByTime(40 * 60000);
    expect(store.getBySession(sessionId)).toEqual([entry]);
    expect(entry.expiresAt).toBe(long);
    expect(nativeAnswerBy(entry)).toBe('user');
    stop.abort();
    expect(await held).toEqual({});
    expect(entry.expiresAt).toBe(short);
    expect(store.getBySession(sessionId)).toEqual([]);
    expect(store.hasPendingQuestion(sessionId)).toBe(true);
    expect(await wait()).toEqual({});
  });

  it('keeps the claim after a timeout and settles once with the exact late receipt', async () => {
    const entry = open();
    const held = wait();
    const receipt = jest.fn();
    const result = service.answer(entry, answers, receipt);
    expect(await held).toEqual({ answers });
    expect(await wait()).toEqual({});
    expect(nativeAnswerBy(entry)).toBe('terminal');
    service.receive(post(answers, 'another'));
    jest.advanceTimersByTime(4999);
    expect(entry.replyState).toBe('sending');
    jest.advanceTimersByTime(1);
    expect(await result).toEqual({ status: 'uncertain' });
    expect(await wait()).toEqual({});
    expect(await service.answer(entry, answers)).toEqual({ status: 'failed' });
    store.clearByToolUseId(sessionId, 'a', 'answered');
    service.receive(post(answers));
    service.receive(post({ 'Q?': 'changed' }));
    expect(receipt.mock.calls).toEqual([[{ status: 'answered', answers }]]);
    expect(entry.replyState).toBe('answered');
  });
});

// A controlled clock separates the wait for discovery from the wait for a receipt.
describe('OpenCode plugin call lifetime', () => {
  let store: PendingAskUserQuestionService;
  let calls: QuestionAnswerService;
  let events: EventEmitter2;
  const input = (id: string): OpenCodeHook => ({
    provider: 'opencode',
    sessionId,
    call: { session: 's', message: 'm', id },
    fields: ['string'],
  });
  const wait = (id: string, stop = new AbortController()) => calls.wait(input(id), stop.signal);
  const open = (id: string, ends = new Map<string, null>()) => {
    store.reconcileLog(
      sessionId,
      'opencode',
      's',
      [
        {
          kind: 'question',
          id: JSON.stringify(['s', 'm', id]),
          createdAt: Date.now(),
          subagent: null,
          question: { parts: [{ text: 'Same?', multiSelect: false, options: [] }] },
        },
      ],
      ends,
    );
    const entry = store
      .getLogEntries(sessionId)
      .find((e) => e.id === JSON.stringify(['s', 'm', id]));
    if (!entry || !('receipts' in entry)) throw Error('Expected a provider question');
    return entry;
  };
  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        QuestionAnswerService,
        PendingAskUserQuestionService,
        EventEmitter2,
        {
          provide: SessionRowStore,
          useValue: {
            getSessionProjectScope: () => ({
              projectId: 'project',
              agentId: 'agent',
              trackId: null,
            }),
          },
        },
      ],
    }).compile();
    store = module.get(PendingAskUserQuestionService);
    calls = module.get(QuestionAnswerService);
    events = module.get(EventEmitter2);
    jest.useFakeTimers();
  });
  afterEach(() => {
    calls.onModuleDestroy();
    jest.useRealTimers();
  });

  it('uses the existing log signal once per second and gives up after ten seconds', async () => {
    const reads: number[] = [];
    events.on(SESSION_LOG_SIGNAL, () => reads.push(performance.now()));
    const missing = wait('missing');
    jest.advanceTimersByTime(11000);
    expect(await missing).toEqual({});
    expect(reads).toEqual(Array.from({ length: 10 }, (_, i) => i * 1000));
    expect(nativeAnswerBy(open('missing'))).toBe('terminal');
  });

  it.each(['abort', 'stop', 'restore'])(
    'ends both discovered and undiscovered waits on %s',
    async (end) => {
      const stop = new AbortController();
      open('first');
      const known = wait('first', stop);
      const pending = wait('next', stop);
      if (end === 'abort') stop.abort();
      else if (end === 'restore') store.clearBySession(sessionId);
      else calls.onModuleDestroy();
      expect(await Promise.all([known, pending])).toEqual([{}, {}]);
      expect(nativeAnswerBy(open('next'))).toBe('terminal');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('attaches by call identity and preserves the claim when a full read misses the call', async () => {
    const first = open('A');
    const a = wait('A');
    const b = wait('B');
    const second = open('B', new Map([[first.requestId, null]]));
    expect(await a).toEqual({});
    expect(second.requestId).not.toBe(first.requestId);
    expect(await calls.answer(first, [['old']])).toEqual({ status: 'failed' });
    const claim = calls.answer(second, [['new']]);
    expect(await b).toEqual({ parts: [['new']] });
    store.reconcileLog(sessionId, 'opencode', 's', [], new Map());
    expect(open('B')).toBe(second);
    expect(await wait('B')).toEqual({});
    store.reconcileLog(sessionId, 'opencode', 's', [], new Map([[second.requestId, [['new']]]]));
    expect(await claim).toEqual({ status: 'answered', answers: [['new']] });
  });
  // A slow database read and a slow plugin can each outlive the one delivery deadline.
  it.each([true, false])(
    'keeps a late plugin decision (%s) across all orders of the end and deadline',
    async (accepted) => {
      for (const order of [
        'end report timer',
        'report end timer',
        'end timer report',
        'report timer end',
        'timer report end',
        'timer end report',
      ]) {
        const entry = open(order);
        const hook = wait(order);
        const answers = [['Blue']];
        const received: string[] = [];
        const claim = calls.answer(
          entry,
          answers,
          (result) => received.push(result.status),
          'Operator',
        );
        expect(await hook).toEqual({ parts: answers });
        const report = (won: boolean) =>
          calls.wait(
            { provider: 'opencode', sessionId, call: input(order).call, accepted: won },
            new AbortController().signal,
          );
        const expected = accepted ? 'answered' : 'terminal';
        for (const step of order.split(' ')) {
          if (step === 'report') expect(report(accepted)).toEqual({});
          if (step === 'end')
            store.reconcileLog(
              sessionId,
              'opencode',
              's',
              [],
              new Map([[entry.requestId, answers]]),
            );
          if (step === 'timer') {
            jest.advanceTimersByTime(4999);
            expect(received).not.toContain('unknown');
            jest.advanceTimersByTime(1);
            if (order === 'end timer report') expect(received).toEqual(['unknown']);
          }
        }
        report(!accepted);
        report(accepted);
        expect(received).toEqual(order.endsWith('report') ? ['unknown', expected] : [expected]);
        const first = await claim;
        if (order.startsWith('timer') || (order === 'report timer end' && !accepted))
          expect(first.status).toBe('uncertain');
        else expect(first.status).toBe(order === 'end timer report' ? 'unknown' : expected);
      }
    },
  );

  it.each([null, 'error'] as const)(
    'gives no credit for a rejected plugin reply and an end without answers (%s)',
    async (end) => {
      const entry = open('id');
      const hook = wait('id');
      const received = jest.fn();
      const claim = calls.answer(entry, [['Blue']], received, 'Operator');
      await hook;
      calls.wait(
        { provider: 'opencode', sessionId, call: input('id').call, accepted: false },
        new AbortController().signal,
      );
      store.reconcileLog(sessionId, 'opencode', 's', [], new Map([[entry.requestId, end]]));
      expect((await claim).status).toBe(end === 'error' ? 'failed' : 'uncertain');
      expect(entry.endReason).toBe('not_open');
      expect(received).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['error', 'failed'],
    [null, 'uncertain'],
  ] as const)('does not confirm a delivery from %s', async (end, status) => {
    const entry = open('id');
    const hook = wait('id');
    const result = calls.answer(entry, [['sent']]);
    await hook;
    store.reconcileLog(sessionId, 'opencode', 's', [], new Map([[entry.requestId, end]]));
    expect(await result).toEqual({ status });
    expect(entry.endReason).toBe('not_open');
  });
});
