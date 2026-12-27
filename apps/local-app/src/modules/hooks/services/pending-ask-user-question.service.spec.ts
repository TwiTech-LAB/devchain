import type { SessionRowStore } from '../../storage/sessions/session-row.store';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import {
  PendingAskUserQuestionService,
  PENDING_ASK_QUESTION_TTL_MS,
  type SetPendingAskUserQuestionInput,
} from './pending-ask-user-question.service';

jest.mock('../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

const SESSION_A = '33333333-3333-3333-3333-333333333333';
const SESSION_B = '44444444-4444-4444-4444-444444444444';

function input(
  overrides: Partial<SetPendingAskUserQuestionInput> = {},
): SetPendingAskUserQuestionInput {
  return {
    projectId: '11111111-1111-1111-1111-111111111111',
    agentId: '22222222-2222-2222-2222-222222222222',
    sessionId: SESSION_A,
    claudeSessionId: 'claude-1',
    toolUseId: 'toolu_1',
    questions: [
      {
        question: 'Q?',
        header: 'H',
        multiSelect: false,
        options: [{ label: 'A', description: '' }],
      },
    ],
    now: 1000,
    ...overrides,
  };
}

describe('PendingAskUserQuestionService', () => {
  let service: PendingAskUserQuestionService;

  let journal: ProjectChangeJournal;
  let hasRow: boolean;

  beforeEach(() => {
    journal = new ProjectChangeJournal();
    hasRow = true;
    const rows: Pick<SessionRowStore, 'getSessionProjectScope'> = {
      getSessionProjectScope: (sessionId) =>
        hasRow ? { sessionId, agentId: 'agent', projectId: 'project', trackId: 'track' } : null,
    };
    service = new PendingAskUserQuestionService(rows as SessionRowStore, journal);
  });

  const changes = (projectId = 'project') => {
    const { generation } = journal.readAfter(projectId, null, 0);
    return journal
      .readAfter(projectId, generation, 0)
      .entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
  };
  const change = (code: string, reason?: string) => ({
    kind: 'native_prompt',
    code,
    ...(reason && { reason }),
    ref: SESSION_A,
    trackId: 'track',
    counters: { revision: 1 },
    related: { agentId: 'agent', requestId: expect.any(String) },
    // The questions of these tests are older than their details.
    details: {
      provider: 'claude',
      promptKind: 'question',
      subagent: false,
      ...(code === 'pending' && { answerBy: 'terminal' }),
    },
  });

  it.each<[string, () => unknown]>([
    ['answered', () => service.clearByToolUseId(SESSION_A, 'toolu_1', 'answered')],
    [
      'replied_by_message',
      () => service.clearByToolUseId(SESSION_A, 'toolu_1', 'replied_by_message'),
    ],
    ['turn_ended', () => service.endMainTurn(SESSION_A, 'hook', Date.now())],
    [
      'session_ended',
      () =>
        service.onSessionStopped({
          sessionId: SESSION_A,
          source: 'web-api',
          reason: 'user-requested',
        }),
    ],
    [
      'session_ended',
      () => service.onSessionCrashed({ sessionId: SESSION_A, sessionName: 'tmux' }),
    ],
  ])('records a prompt and that it was cleared once: %s', (reason, clear) => {
    const firedAtMs = Date.now() - 1000;
    service.set(input({ firedAtMs }));
    service.set(input({ firedAtMs }));
    // The lifetime of the details is over, and the provider still waits.
    expect(service.getBySession(SESSION_A)).toEqual([]);
    expect(changes()).toEqual([change('pending')]);

    clear();
    clear();
    service.clearBySession(SESSION_A);
    expect(changes()).toEqual([change('pending'), change('cleared', reason)]);
  });

  it('records a replaced prompt before its successor and nothing for a late hook', () => {
    service.set(input({ toolUseId: 'a' }));
    service.set(input({ toolUseId: 'b' }));
    service.set(input({ toolUseId: 'a' }));
    service.clearByToolUseId(SESSION_A, 'a', 'answered');
    expect(changes()).toEqual([
      change('pending'),
      change('cleared', 'replaced'),
      change('pending'),
    ]);
  });

  it('records a late clear and a replacement in the track that the prompt started in', () => {
    service.set(input({ toolUseId: 'a' }));
    hasRow = false;
    service.set(input({ toolUseId: 'b' }));
    expect(changes()).toEqual([change('pending'), change('cleared', 'replaced')]);

    hasRow = true;
    service.set(input({ toolUseId: 'c' }));
    hasRow = false;
    service.clearByToolUseId(SESSION_A, 'c', 'answered');
    expect(changes().slice(2)).toEqual([change('pending'), change('cleared', 'answered')]);
  });

  it('keeps the prompt of a session without a row and records nothing for it', () => {
    hasRow = false;
    const prompt = service.set(input({ toolUseId: 'a' }))!;
    expect(service.getBySession(SESSION_A, 2000)).toEqual([prompt]);
    // A row that appears later does not give the prompt a scope.
    hasRow = true;
    expect(service.clearByToolUseId(SESSION_A, 'a', 'answered')).toBe(true);
    expect([...changes(), ...changes(prompt.projectId)]).toEqual([]);
  });

  it('stores and retrieves a pending entry by session', () => {
    const entry = service.set(input())!;
    expect(entry.status).toBe('pending');
    expect(entry.expiresAt).toBe(1000 + PENDING_ASK_QUESTION_TTL_MS);

    const found = service.getBySession(SESSION_A, 2000);
    expect(found).toHaveLength(1);
    expect(found[0].toolUseId).toBe('toolu_1');
    expect(found[0].questions[0].header).toBe('H');
  });

  it('scopes entries by session id', () => {
    service.set(input({ sessionId: SESSION_A, toolUseId: 'a' }));
    service.set(input({ sessionId: SESSION_B, toolUseId: 'b' }));

    expect(service.getBySession(SESSION_A, 2000).map((e) => e.toolUseId)).toEqual(['a']);
    expect(service.getBySession(SESSION_B, 2000).map((e) => e.toolUseId)).toEqual(['b']);
  });

  it('ignores late closes and duplicate opens when a replacement supersedes a missed close', () => {
    service.set(input({ toolUseId: 'a' }));
    service.set(input({ toolUseId: 'b' }));

    service.set(input({ toolUseId: 'a' }));
    expect(service.find(SESSION_A, 'a')).toBeUndefined();
    expect(service.clearByToolUseId(SESSION_A, 'a', 'answered')).toBe(false);
    expect(service.getBySession(SESSION_A, 2000).map((e) => e.toolUseId)).toEqual(['b']);
    expect(service.clearByToolUseId(SESSION_A, 'b', 'answered')).toBe(true);
    expect(service.getBySession(SESSION_A, 2000)).toEqual([]);
    expect(service.hasPendingQuestion(SESSION_A)).toBe(false);
    expect(service.clearByToolUseId(SESSION_A, 'missing', 'answered')).toBe(false);
  });

  it('clears all entries for a session', () => {
    service.set(input({ toolUseId: 'a' }));
    service.set(input({ toolUseId: 'b' }));
    service.set(input({ sessionId: SESSION_B, toolUseId: 'c' }));

    expect(service.clearBySession(SESSION_A)).toBe(1);
    expect(service.getBySession(SESSION_A, 2000)).toHaveLength(0);
    expect(service.getBySession(SESSION_B, 2000)).toHaveLength(1);
  });

  it('hides entries past the TTL from the poll but keeps them for the turn hold', () => {
    service.set(input({ now: 1000 }));
    const justBefore = 1000 + PENDING_ASK_QUESTION_TTL_MS - 1;
    const atExpiry = 1000 + PENDING_ASK_QUESTION_TTL_MS;

    expect(service.getBySession(SESSION_A, justBefore)).toHaveLength(1);
    expect(service.getBySession(SESSION_A, atExpiry)).toHaveLength(0);
    expect(service.hasPendingQuestion(SESSION_A)).toBe(true);
    expect(service.size()).toBe(1);
  });

  it('supersedes even an expired wait when the next picker arrives', () => {
    service.set(input({ toolUseId: 'old', now: 1000 }));
    service.set(input({ toolUseId: 'new', now: 1000 + PENDING_ASK_QUESTION_TTL_MS + 5 }));

    const found = service.getBySession(SESSION_A, 1000 + PENDING_ASK_QUESTION_TTL_MS + 10);
    expect(found.map((e) => e.toolUseId)).toEqual(['new']);
    expect(service.size()).toBe(1);
  });

  it('reports a pending question per session until it is cleared', () => {
    service.set(input({ toolUseId: 'a' }));

    expect(service.hasPendingQuestion(SESSION_A)).toBe(true);
    expect(service.hasPendingQuestion(SESSION_B)).toBe(false);

    service.clearByToolUseId(SESSION_A, 'a', 'answered');
    expect(service.hasPendingQuestion(SESSION_A)).toBe(false);
  });

  it('clears the session on session.stopped', () => {
    service.set(input({ toolUseId: 'a' }));
    service.onSessionStopped({
      sessionId: SESSION_A,
      source: 'web-api',
      reason: 'user-requested',
    });
    expect(service.getBySession(SESSION_A, 2000)).toHaveLength(0);
  });

  it('clears the session on session.crashed', () => {
    service.set(input({ toolUseId: 'a' }));
    service.onSessionCrashed({ sessionId: SESSION_A, sessionName: 'session-a' });
    expect(service.getBySession(SESSION_A, 2000)).toHaveLength(0);
  });

  // The order of late hooks depends on two clocks, which only fake timers can move apart.
  describe('permission prompts', () => {
    const HOUR = 60 * 60 * 1000;

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const pass = (ms: number) => jest.advanceTimersByTime(ms);
    const jump = (ms: number) => jest.setSystemTime(Date.now() + ms);
    /** A hook of the main agent (null) or of a sub-agent that ran `agoMs` before now. */
    const request = (agent: string | null, agoMs = 0, tool = 'Bash') =>
      service.requestPermission({
        sessionId: SESSION_A,
        subagent: agent === null ? null : { id: agent, type: 'Explore' },
        tool,
        firedAtMs: Date.now() - agoMs,
      });
    const open = (agent: string | null, uncertain = false) => {
      const { requestId } = request(agent)!;
      expect(service.openPermission(SESSION_A, requestId, uncertain)).toBe(true);
      return requestId;
    };
    const stop = (agent: string, agoMs = 0) =>
      service.endSubagentPermission(SESSION_A, agent, Date.now() - agoMs);
    const shown = () =>
      service
        .getOpenPermissions(SESSION_A)
        .map(({ requestId, revision }): [string, number] => [requestId, revision]);
    const codes = () =>
      changes().map((entry) => [
        entry.code,
        'reason' in entry ? entry.reason : null,
        entry.related?.requestId,
      ]);

    it('shows a candidate only after it was confirmed, with the time of its hook', () => {
      const firedAt = Date.now() - 300;
      const { requestId, isOpen } = request('sub', 300)!;
      expect([isOpen, shown(), changes()]).toEqual([false, [], []]);
      pass(1000);
      expect(service.openPermission(SESSION_A, requestId)).toBe(true);
      expect(service.openPermission(SESSION_A, requestId)).toBe(false);
      expect(service.getOpenPermissions(SESSION_A)).toEqual([
        expect.objectContaining({ requestId, revision: 1, createdAt: firedAt, uncertain: false }),
      ]);
      expect(codes()).toEqual([['pending', null, requestId]]);
    });

    it('drops a candidate without a trace, and no open prompt', () => {
      const { requestId } = request('sub')!;
      expect(service.dropPermissionCandidate(SESSION_A, requestId)).toBe(true);
      expect(service.openPermission(SESSION_A, requestId)).toBe(false);
      expect(changes()).toEqual([]);
      expect(service.dropPermissionCandidate(SESSION_A, open('sub'))).toBe(false);
      expect(shown()).toHaveLength(1);
    });

    it('counts requests that come close together, and replaces the prompt after that', () => {
      const first = request('sub')!;
      pass(2000);
      expect(request('sub')).toEqual(first);
      service.openPermission(SESSION_A, first.requestId);
      pass(2000);
      expect(request('sub')).toEqual({ ...first, isOpen: true });
      expect(service.getOpenPermissions(SESSION_A)).toMatchObject([{ requests: 3, revision: 2 }]);
      pass(2001);
      const next = request('sub')!;
      expect(next.requestId).not.toBe(first.requestId);
      expect(shown()).toEqual([]);
      // A late hook from before the present candidate changes nothing.
      expect(request('sub', 2100)).toBeUndefined();
      expect(codes()).toEqual([
        ['pending', null, first.requestId],
        ['cleared', 'replaced', first.requestId],
      ]);
    });

    it('ends exactly one of several prompts', () => {
      const [main, one, two] = [open(null), open('one'), open('two')];
      const before = shown();
      expect(before.map(([id]) => id)).toEqual([main, one, two]);
      pass(100);
      expect(stop('one')).toBe(true);
      expect(shown()).toEqual([before[0], before[2]]);
      expect(codes().slice(3)).toEqual([['cleared', 'turn_ended', one]]);
    });

    describe('the order of arrival', () => {
      it('ignores a request that arrives after its own end', () => {
        stop('sub');
        pass(100);
        expect(request('sub', 200)).toBeUndefined();
      });

      it('ends a prompt once when its end comes twice', () => {
        open('sub');
        pass(100);
        expect([stop('sub'), stop('sub')]).toEqual([true, false]);
        expect(request('sub', 50)).toBeUndefined();
        expect(changes()).toHaveLength(2);
      });

      it('ends nothing for an agent that did not ask', () => {
        open('sub');
        const before = shown();
        pass(100);
        expect(stop('other')).toBe(false);
        expect(shown()).toEqual(before);
      });

      it('ignores a late request after the end of the session, also of a restored one', () => {
        open('sub');
        const { requestId } = request(null)!;
        pass(100);
        service.clearBySession(SESSION_A);
        expect(service.openPermission(SESSION_A, requestId)).toBe(false);
        pass(5000);
        expect(request('sub', 5050)).toBeUndefined();
        expect(request(null, 5050)).toBeUndefined();
        expect(service.set(input({ firedAtMs: Date.now() - 5050 }))).toBeUndefined();
        expect(shown()).toEqual([]);
        expect(request('sub')).toBeDefined();
      });

      it('opens a new prompt for a sub-agent that goes on 0.2 s after its stop', () => {
        const old = open('sub');
        pass(100);
        stop('sub');
        pass(200);
        expect(open('sub')).not.toBe(old);
        expect(shown()).toHaveLength(1);
      });

      it('keeps the newer prompt when the end of an older request comes late', () => {
        open('sub');
        pass(3000);
        const newer = open('sub');
        const before = shown();
        pass(500);
        // The sub-agent stopped 1 s before the newer request.
        expect(stop('sub', 1500)).toBe(false);
        expect(shown()).toEqual(before);
        expect(before).toEqual([[newer, 1]]);
      });

      it.each(['hook', 'transcript'] as const)(
        'keeps a newer prompt of the main agent when the end of an older turn comes late: %s',
        (by) => {
          pass(3000);
          open(null);
          pass(500);
          service.endMainTurn(SESSION_A, by, Date.now() - 1500);
          expect(shown()).toHaveLength(1);
          service.endMainTurn(SESSION_A, by, Date.now());
          expect(shown()).toEqual([]);
        },
      );

      it.each([null, 1000])(
        'closes nothing at a transcript line without a real time: %s',
        (ahead) => {
          open(null);
          pass(500);
          service.set(input({ firedAtMs: Date.now() - 600 }));
          const before = service.getOpenEntries(SESSION_A);
          pass(500);
          const atMs = ahead === null ? null : Date.now() + ahead;
          service.endMainTurn(SESSION_A, 'transcript', atMs);
          expect(service.getOpenEntries(SESSION_A)).toEqual(before);
          expect(before).toHaveLength(2);
        },
      );

      it('keeps the newer question when the hook of an older one comes late', () => {
        const newer = service.set(input({ toolUseId: 'newer', firedAtMs: Date.now() }));
        pass(100);
        const late = input({ toolUseId: 'older', firedAtMs: Date.now() - 200 });
        expect(service.set(late)).toBeUndefined();
        expect(service.getOpenQuestion(SESSION_A)).toBe(newer);
        expect(service.set(input({ toolUseId: 'newer' }))).toBe(newer);
      });
    });

    describe.each([HOUR, -HOUR])('when the system clock jumps by %i ms', (ms) => {
      it('opens the new prompt after a stop', () => {
        stop('sub');
        jump(ms);
        pass(200);
        open('sub');
        expect(shown()).toHaveLength(1);
      });

      it('ends the prompt that is older than the stop', () => {
        open('sub');
        jump(ms);
        pass(200);
        expect(stop('sub')).toBe(true);
        expect(shown()).toEqual([]);
      });

      it('takes the arrival when the clock jumped on the way', () => {
        const firedAtMs = Date.now();
        jump(ms);
        pass(50);
        service.endSubagentPermission(SESSION_A, 'sub');
        pass(50);
        const subagent = { id: 'sub', type: 'Explore' };
        expect(
          service.requestPermission({ sessionId: SESSION_A, subagent, tool: 'Bash', firedAtMs }),
        ).toBeDefined();
      });
    });

    it('keeps a prompt whose request and end have the same time', () => {
      const firedAt = Date.now();
      open('sub');
      pass(400);
      expect(stop('sub', Date.now() - firedAt)).toBe(false);
      expect(shown()).toHaveLength(1);
    });

    it('ends by a state only what is 1 s older, and never remembers the state', () => {
      open('old');
      pass(500);
      const recent = open(null);
      pass(500);
      const candidate = request('candidate')!;
      service.endPermissionsByState(SESSION_A, performance.now());
      expect(shown().map(([id]) => id)).toEqual([recent]);
      expect(codes().at(-1)).toEqual(['cleared', 'not_open', expect.any(String)]);
      expect(service.openPermission(SESSION_A, candidate.requestId)).toBe(true);

      // DevChain asked 0.15 s ago, and this hook ran 0.1 s before that.
      const askedAt = performance.now();
      service.endPermissionsByState(SESSION_A, askedAt);
      pass(150);
      expect(request('late', 250)).toMatchObject({ isOpen: false });
    });

    it('marks several prompts as uncertain, and only a single one as certain again', () => {
      const one = open('one');
      expect(shown()).toEqual([[one, 1]]);
      const two = open('two');
      const uncertain = () => service.getOpenPermissions(SESSION_A).map((entry) => entry.uncertain);
      expect([shown(), uncertain()]).toEqual([
        [
          [one, 2],
          [two, 1],
        ],
        [true, true],
      ]);
      service.markPermissions(SESSION_A, false);
      expect(uncertain()).toEqual([true, true]);
      pass(100);
      stop('two');
      expect(shown()).toEqual([[one, 2]]);
      service.markPermissions(SESSION_A, false);
      service.markPermissions(SESSION_A, false);
      expect([shown(), uncertain()]).toEqual([[[one, 3]], [false]]);
      expect(changes()).toHaveLength(3);
    });

    it('makes a certain prompt uncertain before anybody sees the question beside it', () => {
      const sub = open('sub');
      // Its end calls a watcher before the question opens.
      request(null);
      pass(100);
      const views: unknown[] = [];
      const look = () => views.push(shown());
      service.watchPermissions(look);
      service.watchStarts(look);
      service.set(input({ firedAtMs: Date.now() }));
      expect(views).toEqual([[[sub, 2]], [[sub, 2]]]);
      expect(service.getOpenPermissions(SESSION_A)).toMatchObject([{ uncertain: true }]);
    });

    it('keeps the question and the prompt of a sub-agent apart', () => {
      // Claude never confirmed it, so the later question of the same agent ends it.
      const main = open(null, true);
      const sub = open('sub');
      pass(100);
      const question = service.set(input({ now: Date.now() }))!;
      expect(codes().slice(2)).toEqual([
        ['cleared', 'replaced', main],
        ['pending', null, question.requestId],
      ]);
      const [[, revision]] = shown();
      // The state of the session can be the one of the question.
      service.markPermissions(SESSION_A, false);
      expect(shown()).toEqual([[sub, revision]]);
      request('sub');
      expect(service.getOpenQuestion(SESSION_A)).toBe(question);
      service.clearByToolUseId(SESSION_A, question.toolUseId, 'answered');
      expect(shown()).toEqual([[sub, revision + 1]]);
      service.markPermissions(SESSION_A, false);
      expect(shown()).toEqual([[sub, revision + 2]]);

      const next = service.set(input({ toolUseId: 'toolu_2', now: Date.now() }))!;
      expect(shown()).toEqual([[sub, revision + 3]]);
      const ended = jest.fn();
      service.watchEnds(ended);
      pass(100);
      stop('sub');
      expect(service.getOpenEntries(SESSION_A)).toEqual([next]);
      expect(ended).not.toHaveBeenCalled();
    });

    it('cleans the names of the provider and keeps them out of the changes', () => {
      const { requestId } = service.requestPermission({
        sessionId: SESSION_A,
        subagent: { id: 'secret-id', type: `secret\n\u001b[31m${'x'.repeat(100)}` },
        tool: 'mcp__secret\u0000',
      })!;
      service.openPermission(SESSION_A, requestId);
      const [{ subagent, tool }] = service.getOpenPermissions(SESSION_A);
      expect(tool).toBe('mcp__secret');
      expect(subagent!.type).toBe(`secret[31m${'x'.repeat(70)}`);
      expect(changes()).toEqual([
        {
          ...change('pending'),
          related: { agentId: 'agent', requestId },
          details: {
            provider: 'claude',
            promptKind: 'permission',
            subagent: true,
            answerBy: 'terminal',
          },
        },
      ]);
      pass(100);
      service.markPermissions(SESSION_A, true);
      service.endSubagentPermission(SESSION_A, 'secret-id');
      expect(changes().at(-1)!.details).toEqual({
        provider: 'claude',
        promptKind: 'permission',
        subagent: true,
        uncertain: true,
      });
      expect(JSON.stringify(changes())).not.toContain('secret');
    });

    it('ignores a request of a session that it does not know', () => {
      hasRow = false;
      expect(request('sub')).toBeUndefined();
    });
  });
});
