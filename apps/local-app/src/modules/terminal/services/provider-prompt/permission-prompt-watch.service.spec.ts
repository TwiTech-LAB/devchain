import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { ProjectChangeJournal } from '../../../project-changes/project-change-journal';
import type { SessionRowStore } from '../../../storage/sessions/session-row.store';
import { CliForegroundExecutor } from '../process-executor/fake-process-executor';
import { TerminalSessionRegistry } from '../terminal-session/terminal-session-registry';
import { PermissionPromptWatchService } from './permission-prompt-watch.service';
import { ProviderPromptPort, type ProviderPromptState } from './provider-prompt.port';

const SESSION = 'session';
const PERMISSION: ProviderPromptState = { kind: 'waiting', prompt: 'permission prompt' };
const INPUT: ProviderPromptState = { kind: 'waiting', prompt: 'input needed' };
const IDLE: ProviderPromptState = { kind: 'clear', activity: 'idle' };
const BUSY: ProviderPromptState = { kind: 'clear', activity: 'busy' };
const UNKNOWN: ProviderPromptState = { kind: 'unknown' };

/** Claude: it answers with the state that it has at the start of the request. */
class FakePrompts extends ProviderPromptPort {
  state: ProviderPromptState = PERMISSION;
  delayMs = 0;
  /** When each request started. */
  readonly askedAt: number[] = [];
  running = 0;
  mostRunning = 0;

  async read(): Promise<ProviderPromptState> {
    const { state } = this;
    this.askedAt.push(performance.now());
    this.mostRunning = Math.max(this.mostRunning, ++this.running);
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.running--;
    return state;
  }
  findOpenQuestion = () => undefined;
  closeQuestion = () => undefined;
  watchQuestionEnds = () => undefined;
}

// Layer: module unit with the real store and the real terminal registry, because the rules are about
// the order between them. Only fake timers can show when DevChain asks, and that it does not.
describe('PermissionPromptWatchService', () => {
  let claude: FakePrompts;
  let store: PendingAskUserQuestionService;
  let terminals: TerminalSessionRegistry;
  let service: PermissionPromptWatchService;
  let journal: ProjectChangeJournal;
  let generation: string;
  let start: number;

  function boot() {
    const rows: Pick<SessionRowStore, 'getSessionProjectScope'> = {
      getSessionProjectScope: (sessionId) => ({
        sessionId,
        agentId: 'agent',
        projectId: 'project',
        trackId: null,
      }),
    };
    journal = new ProjectChangeJournal();
    ({ generation } = journal.readAfter('project', null, 0));
    store = new PendingAskUserQuestionService(rows as SessionRowStore, journal);
    service = new PermissionPromptWatchService(
      new CliForegroundExecutor(),
      claude,
      store,
      terminals,
    );
  }

  beforeEach(() => {
    jest.useFakeTimers();
    start = performance.now();
    claude = new FakePrompts();
    terminals = new TerminalSessionRegistry();
    terminals.create(SESSION, 'pane');
    boot();
  });

  afterEach(() => {
    service.onModuleDestroy();
    terminals.dispose(SESSION);
    expect(claude.mostRunning).toBeLessThanOrEqual(1);
    jest.useRealTimers();
  });

  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  /** The hook of a request that ran `agoMs` before now. */
  const request = (subagentId: string | null = 'sub', { tool = 'Bash', agoMs = 0 } = {}) => {
    service.onHook({ sessionId: SESSION });
    return store.requestPermission({
      sessionId: SESSION,
      subagent: subagentId === null ? null : { id: subagentId, type: 'Explore' },
      tool,
      firedAtMs: Date.now() - agoMs,
    });
  };
  const openQuestion = () => {
    service.onHook({ sessionId: SESSION });
    store.set({
      projectId: 'project',
      agentId: 'agent',
      sessionId: SESSION,
      claudeSessionId: 'claude',
      toolUseId: 'question',
      questions: [],
      firedAtMs: Date.now(),
    });
  };
  it.each([IDLE, INPUT, UNKNOWN, BUSY])(
    'checks a disconnected question once on $kind $activity $prompt',
    async (state) => {
      claude.state = state;
      openQuestion();
      const question = store.getOpenQuestion(SESSION)!;
      store.setHook(question, 'waiting');
      store.setHook(question, 'lost');
      const revision = question.revision;
      expect(question.uncertain).toBe(true);
      await pass(999);
      expect(claude.askedAt).toHaveLength(0);
      await pass(20000);
      expect(claude.askedAt).toEqual([start + 1000]);
      if (state === IDLE) expect(store.getOpenQuestion(SESSION)).toBeUndefined();
      else
        expect(store.getOpenQuestion(SESSION)).toMatchObject({
          hook: 'lost',
          uncertain: state !== INPUT,
          revision: revision + Number(state === INPUT),
        });
    },
  );

  it.each(['replacement', 'shutdown'])('discards an idle read in progress on %s', async (end) => {
    claude.state = IDLE;
    claude.delayMs = 1500;
    openQuestion();
    store.setHook(store.getOpenQuestion(SESSION)!, 'lost');
    await pass(1100);
    expect(claude.running).toBe(1);
    if (end === 'replacement') {
      store.clearBySession(SESSION);
      openQuestion();
    } else service.onModuleDestroy();
    const current = store.getOpenQuestion(SESSION)!;
    await pass(2000);
    expect(store.getOpenQuestion(SESSION)).toBe(current);
  });

  // The prompts that the last reading confirmed. One of them gets an alert.
  const due = () => store.confirmedPermissions(SESSION);

  it('lets one reading confirm an uncertain prompt together with a new one', async () => {
    claude.state = UNKNOWN;
    const first = request('first')!.requestId;
    await pass(9000);
    expect(store.getOpenPermissions(SESSION)).toMatchObject([{ uncertain: true }]);
    expect(due()).toEqual([]);
    claude.state = PERMISSION;
    const second = request('second')!.requestId;
    await pass(1500);
    expect(store.getOpenPermissions(SESSION)).toMatchObject([
      { uncertain: true },
      { uncertain: true },
    ]);
    expect(due()).toEqual([first, second]);
    claude.state = UNKNOWN;
    terminals.get(SESSION)!.stream.emit('frame', { type: 'data' } as never);
    await pass(8000);
    expect(due()).toEqual([]);
  });

  it('keeps the confirmation of a prompt when another agent replaces its own', async () => {
    const first = request('first')!.requestId;
    const second = request('second')!.requestId;
    await pass(5000);
    expect(due()).toEqual([first, second]);
    const replaced = request('first')!.requestId;
    await pass(1500);
    expect(replaced).not.toBe(first);
    expect(due().sort()).toEqual([second, replaced].sort());
  });

  it('asks for no alert for a prompt behind a question', async () => {
    const both = [request('first')!.requestId, request('second')!.requestId];
    await pass(1500);
    expect(due()).toEqual(both);
    openQuestion();
    expect(due()).toEqual([]);
  });

  it('gives no alert for an older reply that arrives after a question came to the front', async () => {
    const { requestId } = request('sub')!;
    await pass(1500);
    expect(due()).toEqual([requestId]);
    claude.delayMs = 1500;
    terminals.get(SESSION)!.stream.emit('frame', { type: 'data' } as never);
    while (!claude.running) await pass(100);
    openQuestion();
    claude.state = INPUT;
    while (claude.running) await pass(100);
    expect(due()).toEqual([]);
    answerQuestion();
    claude.state = PERMISSION;
    terminals.get(SESSION)!.stream.emit('frame', { type: 'data' } as never);
    await pass(9000);
    expect(due()).toEqual([requestId]);
  });

  const answerQuestion = () => {
    service.onHook({ sessionId: SESSION });
    store.clearByToolUseId(SESSION, 'question', 'answered');
  };
  const output = () => terminals.get(SESSION)!.pushFrame('text');
  const activity = (state: 'busy' | 'idle') =>
    service.onActivity({ sessionId: SESSION, state, lastActivityAt: null, busySince: null });
  const listeners = () => terminals.get(SESSION)!.stream.listenerCount('frame');
  const shown = () => store.getOpenPermissions(SESSION);
  const asked = () => claude.askedAt.map((at) => Math.round(at - start) / 1000);
  const changes = () => journal.readAfter('project', generation, 0).entries;

  it('shows the prompt of a sub-agent until it stops, also after more turns of the parent', async () => {
    const { requestId } = request('sub', { agoMs: 100 })!;
    const firedAt = Date.now() - 100;
    await pass(7000);
    expect(shown()).toMatchObject([
      { requestId, createdAt: firedAt, uncertain: false, tool: 'Bash' },
    ]);
    for (let turn = 0; turn < 2; turn++) {
      activity('busy');
      output();
      await pass(60_000);
      service.onHook({ sessionId: SESSION });
      store.endMainTurn(SESSION, 'hook', Date.now());
      activity('idle');
      await pass(90_000);
    }
    expect(shown()).toMatchObject([{ requestId, revision: 1 }]);
    store.endSubagentPermission(SESSION, 'sub', Date.now());
    expect(shown()).toEqual([]);
  });

  it('keeps one prompt for each agent, and a new one for the next command', async () => {
    request(null);
    request('one', { tool: 'Read' });
    request('two');
    await pass(100);
    request('one', { tool: 'Read' });
    await pass(2000);
    const first = shown();
    expect(first.map(({ subagent, requests }) => [subagent?.id ?? null, requests])).toEqual([
      [null, 1],
      ['one', 2],
      ['two', 1],
    ]);
    expect(first.every(({ uncertain }) => uncertain)).toBe(true);
    await pass(5000);
    request('two');
    expect(shown()).toHaveLength(2);
    await pass(1100);
    expect(shown().at(-1)!.requestId).not.toBe(first[2].requestId);
    expect(shown()).toHaveLength(3);
  });

  describe('beside a question of the main agent', () => {
    it('opens as uncertain, and becomes certain after the question', async () => {
      openQuestion();
      claude.state = INPUT;
      const { requestId } = request()!;
      await pass(5900);
      expect(shown()).toEqual([]);
      await pass(200);
      expect(shown()).toMatchObject([{ requestId, uncertain: true, revision: 1 }]);

      claude.state = PERMISSION;
      answerQuestion();
      await pass(5000);
      expect(shown()).toMatchObject([{ requestId, uncertain: false, revision: 2 }]);
    });

    it('stays under its ID and becomes uncertain when the question hides it', async () => {
      const { requestId } = request()!;
      await pass(10_000);
      expect(shown()).toMatchObject([{ requestId, uncertain: false }]);
      claude.state = INPUT;
      openQuestion();
      await pass(1100);
      expect(shown()).toMatchObject([{ requestId, uncertain: true, revision: 2 }]);
    });
  });

  it('ignores a permission reading begun before release and accepts a fresh one', async () => {
    request();
    await pass(1100);
    const marks = store.permissionMarks(SESSION);
    expect(marks).toHaveLength(1);
    claude.delayMs = 1000;
    await pass(1100);
    expect(claude.running).toBe(1);
    expect(store.releasePermissions(SESSION, marks)).toBe(true);
    await pass(1100);
    expect(store.permissionMarks(SESSION)).toEqual([]);
    expect(shown()).toMatchObject([{ uncertain: true }]);
    output();
    await pass(6000);
    expect(store.permissionMarks(SESSION)).toEqual(marks);
  });

  it('invents nothing for a prompt that it never saw, and shows the next request', async () => {
    request();
    await pass(2000);
    // DevChain starts again while the prompt is open.
    service.onModuleDestroy();
    boot();
    claude.askedAt.length = 0;
    service.onHook({ sessionId: SESSION });
    output();
    activity('idle');
    await pass(60_000);
    expect([shown(), changes(), asked()]).toEqual([[], [], []]);
    request();
    await pass(1100);
    expect(shown()).toMatchObject([{ uncertain: false, requests: 1 }]);
  });

  it.each([IDLE, BUSY])('leaves no trace of a request that nobody has to answer: %j', async (s) => {
    claude.state = s;
    request();
    await pass(60_000);
    expect(asked()).toEqual([1, 3, 6]);
    expect([store.listPermissionRequests(SESSION), changes()]).toEqual([[], []]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('counts the time to decide from the last hook of a candidate', async () => {
    claude.state = BUSY;
    request();
    await pass(1500);
    request();
    await pass(10_000);
    expect(asked()).toEqual([1, 2.5, 4.5, 7.5]);
    expect(store.listPermissionRequests(SESSION)).toEqual([]);
  });

  describe('a candidate that comes after all its times for a request', () => {
    /** Bash ended without a person. Its turn end is reported at `endAt`, after Read joined it. */
    const readAfterLateEnd = async (endAt: number) => {
      claude.state = BUSY;
      request(null);
      await pass(1400);
      claude.state = PERMISSION;
      const readAt = Date.now();
      request(null, { tool: 'Read' });
      await pass(3600);
      output();
      await pass(endAt - 5000);
      store.endMainTurn(SESSION, 'transcript', Date.now() - endAt + 400);
      return readAt;
    };

    it('transfers confirmation immediately to the split candidate while the next reading fails', async () => {
      await readAfterLateEnd(15400);
      claude.state = UNKNOWN;
      const [split] = store.listPermissionRequests(SESSION);
      expect(split.isOpen).toBe(false);
      expect(store.permissionMarks(SESSION)).toEqual([{ requestId: split.requestId, requests: 1 }]);
      await pass(1100);
      expect(shown()).toMatchObject([{ requestId: split.requestId, uncertain: true }]);
      expect(store.permissionMarks(SESSION)).toHaveLength(1);
    });

    it('does not pass the mark to a split request newer than the confirming read', async () => {
      request(null);
      await pass(1100);
      claude.state = UNKNOWN;
      request(null, { tool: 'Read' });
      await pass(100);
      store.endMainTurn(SESSION, 'transcript', Date.now() - 700);
      expect(store.listPermissionRequests(SESSION)).toHaveLength(1);
      expect(store.permissionMarks(SESSION)).toEqual([]);
    });

    it.each([5000, 8399, 8401, 15_400, 60_000])(
      'shows it when a turn end reported at %i ms splits it off',
      async (endAt) => {
        const readAt = await readAfterLateEnd(endAt);
        const before = claude.askedAt.length;
        await pass(1100);
        expect(shown()).toMatchObject([
          { tool: 'Read', requests: 1, uncertain: false, createdAt: readAt },
        ]);
        await pass(60_000);
        // At most the decision, and the one request after the opening.
        expect(claude.askedAt.length - before).toBeLessThanOrEqual(2);
        expect(shown()).toHaveLength(1);
      },
    );

    it('drops it without a trace when nobody has to answer', async () => {
      await readAfterLateEnd(15_400);
      claude.state = BUSY;
      const { length } = changes();
      await pass(60_000);
      expect(store.listPermissionRequests(SESSION)).toEqual([]);
      expect(changes()).toHaveLength(length);
      expect(listeners()).toBe(0);
    });

    it('shows it when its hook arrives late beside another open prompt', async () => {
      request('one');
      await pass(9000);
      output();
      await pass(2000);
      request('two', { agoMs: 9000 });
      await pass(100);
      expect(shown().map(({ subagent }) => subagent?.id)).toEqual(['one', 'two']);
    });
  });

  describe('when the answer is unknown', () => {
    it('opens after 6 s as uncertain, and asks no more after the last re-check', async () => {
      claude.state = UNKNOWN;
      const { requestId } = request()!;
      await pass(60 * 60_000);
      expect(asked()).toEqual([1, 3, 6, 7, 12, 22]);
      expect(shown()).toMatchObject([{ requestId, uncertain: true, revision: 1 }]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('ends the prompt when the second answer after an event is idle', async () => {
      request();
      await pass(10_000);
      claude.askedAt.length = 0;
      claude.state = UNKNOWN;
      output();
      await pass(6100);
      expect(asked()).toEqual([11, 16]);
      expect(shown()).toMatchObject([{ uncertain: true }]);
      claude.state = IDLE;
      await pass(10_000);
      expect(asked()).toEqual([11, 16, 26]);
      expect(shown()).toEqual([]);
    });

    it('stops these requests after a clear answer', async () => {
      request();
      await pass(10_000);
      claude.state = UNKNOWN;
      output();
      await pass(1100);
      claude.state = PERMISSION;
      await pass(60_000);
      expect(asked()).toEqual([1, 2, 11, 16]);
      expect(shown()).toMatchObject([{ uncertain: false }]);
    });
  });

  describe('an answer from before a new request', () => {
    it('does not drop the candidate', async () => {
      claude.state = BUSY;
      claude.delayMs = 1500;
      request('other');
      await pass(5900);
      store.endSubagentPermission(SESSION, 'other', Date.now());
      request('other');
      await pass(200);
      claude.state = PERMISSION;
      await pass(3000);
      expect(shown()).toHaveLength(1);
    });

    it('does not end an open prompt', async () => {
      const { requestId } = request()!;
      await pass(6000);
      claude.state = BUSY;
      claude.delayMs = 1500;
      output();
      await pass(1500);
      expect(claude.running).toBe(1);
      request('new');
      claude.state = PERMISSION;
      await pass(1000);
      // The answer `busy` ended what is older than the request for it, and nothing newer.
      expect(shown().map((entry) => entry.requestId)).not.toContain(requestId);
      expect(store.listPermissionRequests(SESSION)).toHaveLength(1);
      await pass(3000);
      expect(shown()).toMatchObject([{ subagent: { id: 'new' } }]);
    });
  });

  it('asks again once when an answer came less than 1 s after a hook', async () => {
    const { requestId } = request()!;
    await pass(1100);
    // The screen changes without a pause, so a request comes in the middle of it.
    for (let ms = 1100; ms < 5900; ms += 100) {
      output();
      await pass(100);
      if (ms % 1500 === 0) request();
    }
    claude.askedAt.length = 0;
    request();
    claude.state = IDLE;
    output();
    await pass(300);
    expect(asked()).toEqual([6]);
    expect(shown()).toMatchObject([{ requestId }]);
    await pass(700);
    expect(asked()).toEqual([6, 6.9]);
    expect(shown()).toEqual([]);
    await pass(60_000);
    expect(asked()).toHaveLength(2);
  });

  it('ends the prompt soon when the person answers directly after a second request', async () => {
    request();
    await pass(1400);
    request();
    await pass(300);
    claude.state = IDLE;
    await pass(50);
    output();
    await pass(1250);
    expect(shown()).toEqual([]);
    await pass(60_000);
    expect(asked()).toEqual([1, 2.75]);
  });

  it('ends the prompt of the main agent after Escape, which has no hook', async () => {
    request(null);
    await pass(10_000);
    claude.state = IDLE;
    activity('idle');
    await pass(1100);
    expect(shown()).toEqual([]);
    expect(changes().at(-1)).toMatchObject({ code: 'cleared', reason: 'not_open' });
  });

  describe('requests for events', () => {
    it('asks once after the opening and then nothing, and hears the terminal only for an open prompt', async () => {
      expect([listeners(), jest.getTimerCount()]).toEqual([0, 0]);
      request();
      expect(listeners()).toBe(0);
      await pass(10 * 60_000);
      expect(asked()).toEqual([1, 2]);
      expect([listeners(), jest.getTimerCount()]).toEqual([1, 0]);
      store.endSubagentPermission(SESSION, 'sub', Date.now());
      expect([listeners(), jest.getTimerCount()]).toEqual([0, 0]);
    });

    it.each<[string, () => unknown]>([
      ['output', () => output()],
      ['hook', () => service.onHook({ sessionId: SESSION })],
      ['change of activity', () => activity('idle')],
    ])('finds a prompt that closed during its confirmation: last %s', async (_name, lastSign) => {
      claude.delayMs = 500;
      request();
      await pass(1200);
      expect([claude.running, listeners()]).toEqual([1, 0]);
      claude.state = IDLE;
      lastSign();
      await pass(400);
      expect(shown()).toHaveLength(1);
      await pass(60_000);
      expect(asked()).toEqual([1, 2.5]);
      expect([shown(), listeners()]).toEqual([[], 0]);
    });

    it('keeps the 5 s over several prompts, and delays no confirmation', async () => {
      request();
      await pass(1300);
      claude.state = IDLE;
      output();
      await pass(1100);
      expect([asked(), shown()]).toEqual([[1, 2.3], []]);
      await pass(300);
      claude.state = PERMISSION;
      request();
      await pass(1300);
      output();
      await pass(60_000);
      expect(asked()).toEqual([1, 2.3, 3.7, 7.3]);
      expect(shown()).toHaveLength(1);
    });

    it.each([100, 2000])(
      'asks at most once in 5 s for an event every %i ms, and once after the last one',
      async (interval) => {
        request();
        await pass(10_000);
        claude.askedAt.length = 0;
        let last = 0;
        for (let ms = 0; ms < 21_000; ms += interval) {
          output();
          last = performance.now();
          await pass(interval);
        }
        await pass(60_000);
        const gaps = claude.askedAt.slice(1).map((at, i) => at - claude.askedAt[i]);
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5000);
        expect(claude.askedAt).toHaveLength(5);
        expect(claude.askedAt.filter((at) => at >= last + 1000)).toHaveLength(1);
      },
    );

    it('keeps the 5 s between requests for events that are spread out', async () => {
      request();
      await pass(10_000);
      claude.askedAt.length = 0;
      output();
      await pass(3000);
      expect(asked()).toEqual([11]);
      claude.state = IDLE;
      output();
      await pass(2900);
      expect(asked()).toEqual([11]);
      expect(shown()).toHaveLength(1);
      await pass(200);
      expect(asked()).toEqual([11, 16]);
      expect(shown()).toEqual([]);
    });
  });

  describe('when the session is restored under the same ID', () => {
    const restore = () => {
      const old = terminals.get(SESSION)!;
      terminals.dispose(SESSION);
      store.clearBySession(SESSION);
      terminals.create(SESSION, 'pane');
      return old;
    };

    it('takes nothing of the old run into the new one', async () => {
      request('open');
      await pass(2000);
      request('candidate');
      claude.delayMs = 1500;
      await pass(1200);
      expect([shown().length, claude.running]).toEqual([1, 1]);
      const old = restore();
      expect(old.stream.listenerCount('frame')).toBe(0);
      expect(request('late', { agoMs: 100 })).toBeUndefined();
      await pass(60_000);
      expect([store.listPermissionRequests(SESSION), listeners()]).toEqual([[], 0]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('takes no limit from the old run into the new one', async () => {
      request();
      await pass(2500);
      expect(asked()).toEqual([1, 2]);
      restore();
      await pass(200);
      request();
      await pass(60_000);
      expect(asked()).toEqual([1, 2, 3.7, 4.7]);
    });

    it('shows a real request of the new run, and ignores an answer for the old one', async () => {
      claude.state = IDLE;
      claude.delayMs = 1500;
      request();
      await pass(1100);
      expect(claude.running).toBe(1);
      restore();
      await pass(100);
      claude.state = PERMISSION;
      const { requestId } = request()!;
      claude.delayMs = 0;
      claude.running = 0;
      await pass(2000);
      expect(shown()).toMatchObject([{ requestId, uncertain: false }]);
    });
  });

  it('drops a request of a session without a terminal', async () => {
    terminals.dispose(SESSION);
    request();
    expect([store.listPermissionRequests(SESSION), jest.getTimerCount()]).toEqual([[], 0]);
    terminals.create(SESSION, 'pane');
  });
});
