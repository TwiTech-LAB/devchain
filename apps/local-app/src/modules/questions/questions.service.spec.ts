import { QuestionAnswerService } from '../hooks/services/question-answer.service';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { LiveQuestionSchema, type LiveQuestion } from '@devchain/shared';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/error-types';
import { EventLogService } from '../events/services/event-log.service';
import { EventsService } from '../events/services/events.service';
import {
  PendingAskUserQuestionService,
  PENDING_ASK_QUESTION_TTL_MS,
} from '../hooks/services/pending-ask-user-question.service';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { SessionsService } from '../sessions/services/sessions.service';
import { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../storage/write-gate/project-write-gate';
import { HumanPromptStateService } from '../terminal/services/human-prompt-state.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import type { DeliveryOptions } from '../terminal/services/terminal-io/types';
import { QuestionDeliveryService } from './question-delivery.service';
import { QuestionsService, type QuestionCaller } from './questions.service';

const ask = {
  requestKey: 'one',
  text: 'Which checks?',
  choices: [{ id: 'one', label: 'Retry' }],
  recommendedChoiceId: 'one',
};

function target({ sessionId, runId, revision }: LiveQuestion) {
  return { sessionId, runId, revision, actionKey: randomUUID() };
}

function answer(q: LiveQuestion) {
  return { ...target(q), action: 'answer' as const, choiceId: 'one' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

async function setup(inTrack = false, previous?: QuestionCaller) {
  const projectId = previous?.projectId ?? randomUUID();
  const trackId = inTrack ? randomUUID() : null;
  const agent = {
    id: previous?.agentId ?? randomUUID(),
    projectId,
    trackId,
    name: 'Agent',
    disabled: false,
    isProjectOwner: false,
  };
  const main = { ...agent, id: randomUUID(), trackId: null, isProjectOwner: true };
  const copy = { ...agent, id: randomUUID(), trackId: trackId ?? randomUUID() };
  const track = {
    projectId,
    id: copy.trackId,
    name: 'Track',
    status: 'active',
    ownerAgentId: copy.id as string | null,
  };
  const next = { ...agent, id: randomUUID() };
  const agents = [agent, main, copy, next];
  const terminals = new TerminalSessionRegistry();
  const sessions = agents.map(({ id: agentId }) => {
    const id = previous && previous.agentId === agentId ? previous.sessionId : randomUUID();
    const tmuxSessionId = 'test-' + id;
    terminals.create(id, tmuxSessionId);
    return { agentId, id, tmuxSessionId, startedAt: '2026-01-01', status: 'running' };
  });
  const session = sessions[0];
  const caller: QuestionCaller = {
    agentId: agent.id,
    projectId,
    trackId,
    sessionId: session.id,
    startedAt: session.startedAt,
  };
  const deliver = jest.fn(
    async (_pane: { name: string }, _text: string, options: DeliveryOptions) => {
      if (!options.firstMutationGuard?.()) throw new Error('refused');
      return { confirmed: true };
    },
  );
  const storage = {
    getProject: async () => ({ id: projectId, name: 'Project' }),
    getAgentSync: (id: string) => agents.find((a) => a.id === id),
    listTracksSync: () => [track],
    listAgentsSync: () => ({ items: agents }),
  };
  const launch = jest.fn(async (agentId: string) => ({
    sessionId: sessions.find((s) => s.agentId === agentId)!.id,
  }));
  const eventLog = {
    recordPublished: jest
      .fn()
      .mockResolvedValue({ id: randomUUID(), publishedAt: new Date().toISOString() }),
  };
  const module = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot()],
    providers: [
      QuestionAnswerService,
      QuestionsService,
      QuestionDeliveryService,
      ProjectChangeJournal,
      PendingAskUserQuestionService,
      HumanPromptStateService,
      EventsService,
      { provide: EventLogService, useValue: eventLog },
      { provide: STORAGE_SERVICE, useValue: storage },
      ProjectWriteGate,
      {
        provide: SessionsService,
        useValue: {
          getActiveSessionForAgent: (id: string) =>
            sessions.find((s) => s.agentId === id && s.status === 'running'),
        },
      },
      { provide: TerminalSessionRegistry, useValue: terminals },
      { provide: SessionLauncherFacade, useValue: { ensureActiveSession: launch } },
      {
        provide: ProviderAdapterFactory,
        useValue: { getRuntimePromptBehaviorForAgent: async () => ({}) },
      },
      { provide: TerminalIOService, useValue: { deliver } },
    ],
  }).compile();
  const gate = module.get(ProjectWriteGate);
  gate.bindStorage({
    listRemoteProjectBindings: async () => [],
    listFrozenProjects: async () => [],
    getRemote: jest.fn(),
  });
  await module.init();
  const pending = module.get(PendingAskUserQuestionService);
  const service = module.get(QuestionsService);
  const journal = module.get(ProjectChangeJournal);
  const { generation } = journal.readAfter(projectId, null, 0);
  const entries = () => journal.readAfter(projectId, generation, 0).entries;
  const questionEntries = () => entries().filter(({ kind }) => kind === 'question');
  const steps = () =>
    questionEntries().map((entry) => [
      entry.code,
      ...('reason' in entry ? [entry.reason] : []),
      entry.counters?.revision,
    ]);
  const user = (requestId: string) => service.get(projectId, requestId, 'User');
  const native = async () => {
    const entry = pending.set({
      ...caller,
      toolUseId: ask.requestKey,
      claudeSessionId: 'claude',
      questions: [
        {
          question: 'Native?',
          header: 'Native',
          multiSelect: false,
          options: [{ label: 'A', description: '' }],
        },
      ],
    });
    if (entry)
      await module.get(EventsService).publish('claude.hooks.ask_user_question.pending', entry);
  };
  return {
    service,
    gate,
    caller,
    projectId,
    user,
    terminals,
    session,
    agent,
    agents,
    next,
    main,
    copy,
    track,
    deliver,
    launch,
    native,
    pending,
    eventLog,
    entries,
    questionEntries,
    steps,
    prompts: module.get(HumanPromptStateService),
  };
}

// Service tests keep the real lifetime registry, event listener and delivery guards. The
// terminal boundary can pause exactly before a write, without racing a real provider.
describe('QuestionsService', () => {
  // The registry and actual action records exercise the bounded web read across run lifetimes.
  it('limits receipts to the most recent ten web answers in the current session scope', async () => {
    const { service, caller, projectId, session, terminals } = await setup();
    const clock = jest.spyOn(Date, 'now');
    try {
      for (let index = 0; index < 11; index++) {
        clock.mockReturnValue(1700000000000 + index);
        const q = await service.ask(caller, { ...ask, requestKey: String(index) });
        const grant = await service.act(projectId, q.requestId, 'Web', {
          ...target(q),
          action: 'delegate',
        });
        await service.act(projectId, q.requestId, 'Operator', answer(grant));
      }
      const result = await service.list(projectId, 'Web', session.id);
      expect(result.items).toEqual([]);
      expect(result.operatorAnswers?.map((q) => q.operatorAnswer?.at)).toEqual(
        Array.from({ length: 10 }, (_, i) => 1700000000010 - i),
      );
      expect(await service.list(projectId, 'Web', randomUUID())).toEqual({ items: [] });
      expect(await service.list(projectId, 'User')).toEqual({ items: [] });
      expect(await service.list(projectId, 'Operator')).toEqual({ items: [] });
      terminals.dispose(session.id);
      expect(await service.list(projectId, 'Web')).toEqual({ items: [] });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the first human read out of requester and Operator views and decision state', async () => {
    const { service, caller, projectId, user, deliver, gate, track } = await setup(true);
    const q = await service.ask(caller, ask);
    const initial = await user(q.requestId);
    expect(initial.readAt).toBeNull();
    expect(q).not.toHaveProperty('readAt');
    const read = () => service.markRead(q, 'web');
    await gate.withProjectDeletion(projectId, async () => {
      expect(read).toThrow('Project is being deleted');
    });
    track.status = 'archived';
    expect(read).toThrow(ConflictError);
    track.status = 'active';
    expect((await user(q.requestId)).readAt).toBeNull();
    jest.useFakeTimers();
    try {
      const readAt = Date.now();
      expect(read()).toEqual({ readAt });
      jest.advanceTimersByTime(1000);
      expect(service.markRead(q, { agentId: caller.agentId })).toEqual({ readAt });
      expect(await user(q.requestId)).toEqual({ ...initial, readAt });
      expect(await service.status(caller, q.requestId)).toEqual(q);
      expect(await service.get(projectId, q.requestId, 'Operator')).not.toHaveProperty('readAt');
      expect(deliver).not.toHaveBeenCalled();
      const answered = await service.act(projectId, q.requestId, 'User', answer(initial));
      expect(answered).toMatchObject({ state: 'answered', revision: 2, readAt, notice: 'sent' });
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('claims a retry key once per run and preserves the closed request after discussion', async () => {
    const { service, caller, projectId, deliver } = await setup();
    const [q, duplicate] = await Promise.all([service.ask(caller, ask), service.ask(caller, ask)]);
    expect(duplicate).toEqual(q);
    expect(LiveQuestionSchema.parse(q)).toMatchObject({
      agentName: 'Agent',
      trackName: 'Main',
      projectName: 'Project',
    });
    await expect(service.ask(caller, { ...ask, text: 'changed' })).rejects.toThrow(ConflictError);
    const { runId, revision, actionKey } = target(q);
    const input = { runId, revision, actionKey, action: 'resolve' as const };
    service.markRead(q, 'web');
    const resolved = await service.resolve(caller, q.requestId, input);
    expect(() => service.markRead(q, 'web')).toThrow(ConflictError);
    expect(resolved).toMatchObject({ state: 'resolved', result: null });
    expect(await service.resolve(caller, q.requestId, input)).toEqual(resolved);
    expect(await service.ask(caller, ask)).toEqual(resolved);
    expect(await service.list(projectId, 'User')).toEqual({ items: [] });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('validates choices, caller identity, session, project, revision and retry payload', async () => {
    const { service, caller, projectId } = await setup();
    await expect(service.ask(caller, { ...ask, recommendedChoiceId: 'bad' })).rejects.toThrow(
      ValidationError,
    );
    await expect(
      service.ask(caller, { ...ask, choices: [...ask.choices, ...ask.choices] }),
    ).rejects.toThrow(ValidationError);
    const q = await service.ask(caller, ask);
    await expect(service.status({ ...caller, trackId: randomUUID() }, q.requestId)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(service.get(randomUUID(), q.requestId, 'User')).rejects.toThrow(NotFoundError);
    const act = (data: Parameters<typeof service.act>[3]) =>
      service.act(projectId, q.requestId, 'User', data);
    await expect(act({ ...answer(q), sessionId: randomUUID() })).rejects.toThrow(ConflictError);
    await expect(act({ ...answer(q), runId: randomUUID() })).rejects.toThrow(ConflictError);
    await expect(act({ ...answer(q), choiceId: 'bad' })).rejects.toThrow(ValidationError);
    const grant = { ...target(q), action: 'delegate' as const };
    const delegated = await act(grant);
    await expect(act({ ...grant, action: 'revoke' })).rejects.toThrow(ConflictError);
    await expect(act(answer(q))).rejects.toThrow(ConflictError);
    const revoked = await act({ ...target(delegated), action: 'revoke' });
    await expect(service.act(projectId, q.requestId, 'Operator', answer(revoked))).rejects.toThrow(
      ForbiddenError,
    );
    expect((await act(grant)).delegated).toBe(false);
  });

  it('accepts one attributed decision before notification even with two responders and a duplicate in flight', async () => {
    const { service, caller, projectId, deliver } = await setup();
    const q = await service.ask(caller, ask);
    const action = (actor: 'User' | 'Operator', input: Parameters<typeof service.act>[3]) =>
      service.act(projectId, q.requestId, actor, input);
    await expect(action('Operator', { ...target(q), action: 'delegate' })).rejects.toThrow(
      ForbiddenError,
    );
    const delegated = await action('User', { ...target(q), action: 'delegate' });
    const input = answer(delegated);
    const started = deferred<void>();
    const finish = deferred<{ confirmed: boolean }>();
    deliver.mockImplementationOnce(async () => {
      started.resolve();
      return finish.promise;
    });
    const winner = action('Operator', input);
    const loser = expect(action('User', answer(delegated))).rejects.toThrow(ConflictError);
    await started.promise;
    const status = await service.status(caller, q.requestId);
    expect(status).toMatchObject({
      state: 'answered',
      notice: 'sending',
      result: { responder: 'Operator', choiceId: 'one', text: 'Retry', actionKey: input.actionKey },
    });
    expect(await action('Operator', input)).toEqual(status);
    finish.resolve({ confirmed: true });
    expect(await winner).toMatchObject({ notice: 'sent', revision: delegated.revision + 1 });
    await loser;
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1]).toContain(q.requestId);
    expect(deliver.mock.calls[0][1]).not.toContain('Retry');
  });

  it('keeps personal questions human-only and accepts a text decision without choices', async () => {
    const { service, caller, projectId, user } = await setup();
    const q = await service.ask(caller, {
      requestKey: 'private',
      text: 'Pick a date',
      userOnly: true,
    });
    expect((await user(q.requestId)).actions).toEqual(['answer']);
    await expect(
      service.act(projectId, q.requestId, 'User', { ...target(q), action: 'delegate' }),
    ).rejects.toThrow(ForbiddenError);
    const text = { ...target(q), action: 'answer' as const, text: 'Friday' };
    await expect(service.act(projectId, q.requestId, 'Operator', text)).rejects.toThrow(
      ForbiddenError,
    );
    expect((await service.act(projectId, q.requestId, 'User', text)).result).toMatchObject({
      text: 'Friday',
      choiceId: null,
      responder: 'User',
    });
  });

  it.each([false, true])(
    'forwards exactly once to the current scoped owner, track=%s',
    async (inTrack) => {
      const { service, caller, projectId, user, main, track, next, deliver, launch } =
        await setup(inTrack);
      const q = await service.ask(caller, ask);
      expect((await user(q.requestId)).actions).toContain('escalate');
      // Change the owner after rendering the action.
      if (inTrack) track.ownerAgentId = next.id;
      else {
        main.isProjectOwner = false;
        next.isProjectOwner = true;
      }
      const input = { ...target(q), action: 'escalate' as const };
      const act = (a: typeof input) => service.act(projectId, q.requestId, 'User', a);
      const [first, second] = await Promise.all([act(input), act(input)]);
      expect(second).toMatchObject({ escalation: 'sending', readAt: null });
      expect(first).toMatchObject({
        state: 'open',
        result: null,
        escalation: 'sent',
        readAt: expect.any(Number),
      });
      expect((await act(input)).actions).not.toContain('escalate');
      await expect(act({ ...target(first), action: 'escalate' })).rejects.toThrow(ForbiddenError);
      expect(launch).toHaveBeenCalledWith(next.id, projectId);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0][1]).toContain(ask.text);
      expect(deliver.mock.calls[0][1]).toContain(q.requestId);
    },
  );

  it.each(['freeze', 'replace', 'withdraw', 'read'])(
    'preserves a confirmed owner delivery across an in-flight %s',
    async (change) => {
      const { service, caller, projectId, gate, deliver, terminals, session } = await setup();
      const q = await service.ask(caller, ask);
      const started = deferred<boolean | undefined>();
      const finish = deferred<{ confirmed: boolean }>();
      deliver.mockImplementationOnce(async (_pane, _text, options) => {
        started.resolve(options.firstMutationGuard?.());
        return finish.promise;
      });
      const forward = service.act(projectId, q.requestId, 'User', {
        ...target(q),
        action: 'escalate',
      });
      expect(await started.promise).toBe(true);
      let readAt: number | null = null;
      if (change === 'freeze') gate.markFrozen(projectId, new Date().toISOString());
      if (change === 'replace') {
        terminals.dispose(session.id);
        terminals.create(session.id, session.tmuxSessionId);
        await service.ask(caller, ask);
      }
      if (change === 'withdraw') {
        await service.resolve(caller, q.requestId, {
          action: 'withdraw',
          actionKey: randomUUID(),
          revision: q.revision + 1,
          runId: q.runId,
        });
      }
      if (change === 'read') {
        const clock = jest.spyOn(Date, 'now').mockReturnValue(123);
        try {
          readAt = service.markRead(q, 'web').readAt;
        } finally {
          clock.mockRestore();
        }
      }
      finish.resolve({ confirmed: true });
      expect(await forward).toMatchObject({ requestId: q.requestId, escalation: 'sent', readAt });
      if (change === 'replace') {
        expect((await service.list(projectId, 'User')).items).toMatchObject([{ readAt: null }]);
      }
    },
  );

  it.each([
    'self',
    'missing',
    'ambiguous',
    'disabled',
    'wrong-project',
    'track-copy-disabled',
    'track-owner-missing',
    'other-track',
    'track-self',
  ])('omits and rejects escalation for %s', async (reason) => {
    const f = await setup(reason.includes('track'));
    const { service, caller, projectId, user, main, copy, track, agent, agents, launch } = f;
    const q = await service.ask(caller, ask);
    switch (reason) {
      case 'self':
        main.isProjectOwner = false;
        agent.isProjectOwner = true;
        break;
      case 'missing':
        main.isProjectOwner = false;
        break;
      case 'ambiguous':
        agents.push({ ...main, id: randomUUID() });
        break;
      case 'disabled':
        main.disabled = true;
        break;
      case 'wrong-project':
        main.projectId = randomUUID();
        break;
      case 'track-copy-disabled':
        copy.disabled = true;
        break;
      case 'track-owner-missing':
        track.ownerAgentId = null;
        break;
      case 'other-track':
        copy.trackId = randomUUID();
        break;
      case 'track-self':
        track.ownerAgentId = agent.id;
        break;
    }
    expect((await user(q.requestId)).actions).not.toContain('escalate');
    await expect(
      service.act(projectId, q.requestId, 'User', { ...target(q), action: 'escalate' }),
    ).rejects.toThrow(ForbiddenError);
    expect(launch).not.toHaveBeenCalled();
  });

  it('retries only a failed pre-write notice, preserving the original decision', async () => {
    const { service, caller, projectId, deliver } = await setup();
    const q = await service.ask(caller, ask);
    deliver.mockRejectedValueOnce(new Error('No input'));
    const input = answer(q);
    const failed = await service.act(projectId, q.requestId, 'User', input);
    expect(failed).toMatchObject({ state: 'answered', notice: 'failed', actions: ['retryNotice'] });
    expect(await service.act(projectId, q.requestId, 'User', input)).toEqual(failed);
    const retried = await service.act(projectId, q.requestId, 'User', {
      ...target(failed),
      action: 'retryNotice',
    });
    expect(retried).toMatchObject({ result: failed.result, notice: 'sent', actions: [] });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each(['answer', 'escalate'] as const)(
    'does not retry a possible write for %s',
    async (action) => {
      const { service, caller, projectId, deliver } = await setup();
      const q = await service.ask(caller, ask);
      deliver.mockImplementationOnce(async (_pane, _text, options) => {
        options.firstMutationGuard?.();
        throw new Error('lost acknowledgement');
      });
      const data = action === 'answer' ? answer(q) : { ...target(q), action };
      const result = await service.act(projectId, q.requestId, 'User', data);
      expect(action === 'answer' ? result.notice : result.escalation).toBe('uncertain');
      expect(result.readAt).toBeNull();
      const retry = action === 'answer' ? 'retryNotice' : 'escalate';
      await expect(
        service.act(projectId, q.requestId, 'User', { ...target(result), action: retry }),
      ).rejects.toThrow(ForbiddenError);
      expect(deliver).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['stop', 'replace', 'restore', 'restart'])(
    'rejects stale clients after %s',
    async (change) => {
      const { service, caller, projectId, terminals, session, deliver } = await setup();
      const q = await service.ask(caller, ask);
      let server = service;
      if (change === 'stop') session.status = 'stopped';
      if (change === 'replace') session.id = randomUUID();
      if (change === 'restore') {
        terminals.dispose(session.id);
        terminals.create(session.id, session.tmuxSessionId);
        const fresh = await service.ask(caller, ask);
        expect(fresh.runId).not.toBe(q.runId);
        expect(fresh.requestId).not.toBe(q.requestId);
        await expect(service.act(projectId, fresh.requestId, 'User', answer(q))).rejects.toThrow(
          ConflictError,
        );
      } else {
        if (change === 'restart') server = (await setup(false, caller)).service;
        expect((await server.list(projectId, 'User')).items).toEqual([]);
      }
      await expect(server.act(projectId, q.requestId, 'User', answer(q))).rejects.toThrow(
        change === 'replace' || change === 'stop' ? ConflictError : NotFoundError,
      );
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  it('fences a prepared notice if the terminal is restored under identical session and tmux IDs', async () => {
    const { service, caller, projectId, terminals, session, deliver } = await setup();
    const q = await service.ask(caller, ask);
    let authorized: boolean | undefined;
    deliver.mockImplementationOnce(async (_pane, _text, options) => {
      terminals.dispose(session.id);
      terminals.create(session.id, session.tmuxSessionId);
      authorized = options.firstMutationGuard?.();
      return { confirmed: false };
    });
    await expect(service.act(projectId, q.requestId, 'User', answer(q))).rejects.toThrow(
      ConflictError,
    );
    expect(authorized).toBe(false);
    expect((await service.list(projectId, 'User')).items).toEqual([]);
  });

  it('does not forward a withdrawn question while waiting for the owner terminal', async () => {
    const { service, caller, projectId, launch, deliver } = await setup();
    const q = await service.ask(caller, ask);
    const started = deferred<void>();
    const ready = deferred<void>();
    const open = launch.getMockImplementation()!;
    launch.mockImplementationOnce(async (id) => {
      started.resolve();
      await ready.promise;
      return open(id);
    });
    const forward = service.act(projectId, q.requestId, 'User', {
      ...target(q),
      action: 'escalate',
    });
    await started.promise;
    const { revision, runId } = await service.status(caller, q.requestId);
    await service.resolve(caller, q.requestId, {
      revision,
      runId,
      actionKey: randomUUID(),
      action: 'withdraw',
    });
    ready.resolve();
    expect(await forward).toMatchObject({ state: 'withdrawn', escalation: 'failed', readAt: null });
    expect(() => service.markRead(q, 'web')).toThrow(ConflictError);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('journals each decision with its revision and run, and no question or answer text', async () => {
    const { service, caller, projectId, native, entries, questionEntries, steps } =
      await setup(true);
    await native();
    const q = await service.ask(caller, ask);
    await service.ask(caller, ask);
    const act = (input: Parameters<typeof service.act>[3]) =>
      service.act(projectId, q.requestId, 'User', input);
    const delegated = await act({ ...target(q), action: 'delegate' });
    const revoked = await act({ ...target(delegated), action: 'revoke' });
    expect(steps()).toEqual([
      ['opened', 1],
      ['delegated', 2],
      ['revoked', 3],
    ]);
    const { runId, revision, actionKey } = target(revoked);
    const input = { runId, revision, actionKey, action: 'withdraw' as const };
    await service.resolve(caller, q.requestId, input);
    await service.resolve(caller, q.requestId, input);
    expect(steps().slice(3)).toEqual([['withdrawn', 4]]);
    const second = await service.ask(caller, { ...ask, requestKey: 'two' });
    await service.act(projectId, second.requestId, 'User', {
      ...target(second),
      action: 'answer',
      text: 'Private answer',
    });
    expect(steps().slice(4)).toEqual([
      ['opened', 1],
      ['answered', 2],
      // The pending native question blocks the notice.
      ['delivery', 'failed', 2],
    ]);
    const { agentId, sessionId, trackId } = caller;
    for (const entry of questionEntries()) {
      expect(entry).toMatchObject({
        trackId,
        related: { agentId, sessionId, runId },
      });
    }
    expect(JSON.stringify(entries())).not.toMatch(/Which checks|Retry|Private answer|Native/);
  });

  it('journals a notice outcome against the answer after its terminal is gone', async () => {
    const { service, caller, projectId, terminals, session, deliver, steps } = await setup();
    const settled = await service.ask(caller, { ...ask, requestKey: 'settled' });
    await service.act(projectId, settled.requestId, 'User', answer(settled));
    const before = steps().length;
    const q = await service.ask(caller, ask);
    const started = deferred<void>();
    const finish = deferred<{ confirmed: boolean }>();
    deliver.mockImplementationOnce(async (_pane, _text, options) => {
      options.firstMutationGuard?.();
      started.resolve();
      return finish.promise;
    });
    const answering = expect(
      service.act(projectId, q.requestId, 'User', answer(q)),
    ).rejects.toThrow(ConflictError);
    await started.promise;
    terminals.dispose(session.id);
    finish.resolve({ confirmed: true });
    await answering;
    expect(steps().slice(before)).toEqual([
      ['opened', 1],
      ['answered', 2],
      ['gone', 2],
      ['delivery', 'sent', 2],
    ]);
  });

  it('journals a resolution during an escalation and a retried notice with their own revisions', async () => {
    const { service, caller, projectId, deliver, steps } = await setup();
    const q = await service.ask(caller, ask);
    const started = deferred<void>();
    const finish = deferred<{ confirmed: boolean }>();
    deliver.mockImplementationOnce(async (_pane, _text, options) => {
      options.firstMutationGuard?.();
      started.resolve();
      return finish.promise;
    });
    const forward = service.act(projectId, q.requestId, 'User', {
      ...target(q),
      action: 'escalate',
    });
    await started.promise;
    await service.resolve(caller, q.requestId, {
      action: 'resolve',
      actionKey: randomUUID(),
      revision: 2,
      runId: q.runId,
    });
    finish.resolve({ confirmed: false });
    await forward;
    expect(steps()).toEqual([
      ['opened', 1],
      ['escalated', 2],
      ['resolved', 3],
      ['delivery', 'uncertain', 2],
    ]);

    const second = await service.ask(caller, { ...ask, requestKey: 'two' });
    deliver.mockRejectedValueOnce(new Error('No input'));
    const failed = await service.act(projectId, second.requestId, 'User', answer(second));
    await service.act(projectId, second.requestId, 'User', {
      ...target(failed),
      action: 'retryNotice',
    });
    expect(steps().slice(5)).toEqual([
      ['answered', 2],
      ['delivery', 'failed', 2],
      ['delivery', 'sent', 3],
    ]);
  });

  it('avoids submitting a human draft', async () => {
    const { service, caller, projectId, prompts, session, deliver } = await setup();
    const q = await service.ask(caller, ask);
    prompts.recordPromptText(session.tmuxSessionId);
    expect((await service.act(projectId, q.requestId, 'User', answer(q))).notice).toBe('failed');
    expect(deliver).not.toHaveBeenCalled();
  });

  it('projects one native tool use without persistence, hides expired details and waits for the real picker', async () => {
    const { service, caller, projectId, pending, native, eventLog, deliver } = await setup();
    jest.useFakeTimers();
    try {
      const q = await service.ask(caller, ask);
      await native();
      jest.advanceTimersByTime(PENDING_ASK_QUESTION_TTL_MS - 1);
      await native();
      const { items } = await service.list(projectId, 'User');
      expect(items).toHaveLength(2);
      const picker = items.find((item) => item.source === 'native')!;
      expect(picker).toMatchObject({
        text: 'Native?',
        toolUseId: ask.requestKey,
        actions: [],
        choices: [],
        userOnly: true,
      });
      await expect(
        service.act(projectId, picker.requestId, 'User', answer(picker)),
      ).rejects.toThrow(ForbiddenError);
      expect(eventLog.recordPublished).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(service.markRead(picker, { agentId: caller.agentId })).toEqual({ readAt: Date.now() });
      expect((await service.get(projectId, picker.requestId, 'User')).readAt).toBe(Date.now());
      expect(service.markRead(picker, 'web')).toEqual({ readAt: Date.now() });
      expect((await service.get(projectId, picker.requestId, 'User')).text).toBe(
        'Answer in terminal',
      );
      expect((await service.act(projectId, q.requestId, 'User', answer(q))).notice).toBe('failed');
      await expect(deliver.mock.results[0].value).rejects.toThrow('refused');
      pending.clearByToolUseId(caller.sessionId, ask.requestKey, 'answered');
      expect(() => service.markRead(picker, 'web')).toThrow(ConflictError);
      await native();
      expect(pending.hasPendingQuestion(caller.sessionId)).toBe(false);
      expect((await service.list(projectId, 'User')).items).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});
