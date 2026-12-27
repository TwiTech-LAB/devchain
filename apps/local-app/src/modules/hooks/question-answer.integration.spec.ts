import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { EventLogService } from '../events/services/event-log.service';
import { EventsService } from '../events/services/events.service';
import { RuntimeContextCaptureService } from '../runtime-context-capture/runtime-context-capture.service';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { HooksController } from './controllers/hooks.controller';
import { CLAUDE_HOOKS_ROOT, HooksConfigService } from './services/hooks-config.service';
import { HooksService } from './services/hooks.service';
import {
  nativeAnswerBy,
  PendingAskUserQuestionService,
} from './services/pending-ask-user-question.service';
import { QuestionAnswerService } from './services/question-answer.service';

const projectId = randomUUID();
const agentId = randomUUID();
const questions = ['Color?', 'Which?', 'Comment?'].map((question, i) => ({
  question,
  header: 'Part ' + i,
  multiSelect: i === 1,
  options: [
    { label: 'Red', description: '' },
    { label: 'Blue, green', description: '' },
  ],
}));
const toolInput = { questions, metadata: { source: 'original' } };
const answers = {
  'Color?': 'Red',
  'Which?': 'Red, Blue, green',
  'Comment?': '"quoted" $HOME `pwd` ü\nline two',
};
const hook = {
  hook_event_name: 'PermissionRequest',
  session_id: 'claude',
  tool_name: 'AskUserQuestion',
  tool_input: toolInput,
};

async function until(check: () => boolean) {
  const end = Date.now() + 1000;
  while (!check() && Date.now() < end) await delay(10);
  expect(check()).toBe(true);
}

// Only the generated scripts over real HTTP exercise curl cancellation, shell quoting and Nest shutdown.
describe('Claude question hook', () => {
  let app: NestFastifyApplication;
  let store: PendingAskUserQuestionService;
  let service: QuestionAnswerService;
  let directory: ReturnType<typeof mkdtempDisposableSync>;
  let url: string;
  const hints = jest.fn();
  const pending = jest.fn();

  beforeEach(async () => {
    hints.mockClear();
    pending.mockClear();
    directory = mkdtempDisposableSync(join(tmpdir(), 'question-hooks-'));
    const module = await Test.createTestingModule({
      controllers: [HooksController],
      providers: [
        HooksService,
        HooksConfigService,
        { provide: CLAUDE_HOOKS_ROOT, useValue: join(directory.path, 'claude-hooks') },
        PendingAskUserQuestionService,
        QuestionAnswerService,
        EventEmitter2,
        EventsService,
        { provide: EventLogService, useValue: {} },
        { provide: STORAGE_SERVICE, useValue: {} },
        { provide: RuntimeContextCaptureService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    store = app.get(PendingAskUserQuestionService);
    service = app.get(QuestionAnswerService);
    await app.get(HooksConfigService).ensureHooksConfig(directory.path);
    app.get(EventEmitter2).on('claude.hooks.ask_user_question.resolved', hints);
    app.get(EventEmitter2).on('claude.hooks.ask_user_question.pending', pending);
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  afterEach(async () => {
    await app.close();
    directory.remove();
  });

  function launch(sessionId: string, input: object = hook, relay = false, api = url) {
    const script = relay
      ? '.claude/hooks/devchain-relay.sh'
      : 'claude-hooks/devchain-question-answer.sh';
    const child = spawn(join(directory.path, script), [], {
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: directory.path,
        DEVCHAIN_TMUX_SESSION_NAME: 'test',
        DEVCHAIN_SESSION_ID: sessionId,
        DEVCHAIN_AGENT_ID: agentId,
        DEVCHAIN_PROJECT_ID: projectId,
        DEVCHAIN_API_URL: api,
      },
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    const done = new Promise<string>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) =>
        code === 0 || signal === 'SIGTERM'
          ? resolve(stdout)
          : reject(new Error('hook exit ' + code)),
      );
    });
    child.stdin.end(JSON.stringify(input));
    return { done, cancel: () => process.kill(-child.pid!, 'SIGTERM') };
  }

  async function open(sessionId = randomUUID()) {
    await launch(sessionId, { ...hook, hook_event_name: 'PreToolUse', tool_use_id: 'A' }, true)
      .done;
    const entry = store.getOpenQuestion(sessionId)!;
    const script = launch(sessionId);
    await until(() => entry.hook === 'waiting');
    return { entry, script, sessionId };
  }

  it('round trips the original input and a long answer even when the log arrives first', async () => {
    const { entry, script, sessionId } = await open();
    expect(pending).toHaveBeenCalledTimes(1);
    expect(hints.mock.calls).toEqual([[{ sessionId, projectId, toolUseId: 'A' }]]);
    const long = { ...answers, 'Comment?': answers['Comment?'] + 'x'.repeat(24000) };
    const result = service.answer(entry, long);
    expect(JSON.parse(await script.done)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...toolInput, answers: long } },
      },
    });
    store.clearByToolUseId(sessionId, 'A', 'answered');
    const before = hints.mock.calls.length;
    expect(before).toBe(3);
    await launch(
      sessionId,
      {
        ...hook,
        hook_event_name: 'PostToolUse',
        tool_use_id: 'A',
        tool_response: { answers: long, ignored: 'private' },
      },
      true,
    ).done;
    await expect(result).resolves.toEqual({ status: 'answered', answers: long });
    expect(hints).toHaveBeenCalledTimes(before);
  });

  it('keeps only the latest hook and stops it silently on a terminal answer', async () => {
    const { script, sessionId } = await open();
    const before = hints.mock.calls.length;
    const next = launch(sessionId);
    expect(await script.done).toBe('');
    expect(hints).toHaveBeenCalledTimes(before);
    await launch(
      sessionId,
      { ...hook, hook_event_name: 'PostToolUse', tool_use_id: 'A', tool_response: { answers } },
      true,
    ).done;
    expect(await next.done).toBe('');
    expect(hints).toHaveBeenCalledTimes(before + 1);
    expect(store.hasPendingQuestion(sessionId)).toBe(false);
  });

  it('observes Escape at the response socket before deciding whether the picker ended', async () => {
    const { entry, script, sessionId } = await open();
    const before = hints.mock.calls.length;
    script.cancel();
    await until(() => entry.uncertain === true);
    expect(await script.done).toBe('');
    expect(hints).toHaveBeenCalledTimes(before + 1);
    expect(nativeAnswerBy(entry)).toBe('terminal');
    expect(store.getOpenQuestion(sessionId)).toBe(entry);
    await expect(service.answer(entry, answers)).resolves.toEqual({ status: 'failed' });
    store.clearBySession(sessionId);
  });

  it('ends a waiting script on restore and fences a late request from the same runtime', async () => {
    const { script, sessionId } = await open();
    const firedAtMs = Date.now();
    await delay(5);
    app.get(HooksService).fenceRuntime(sessionId);
    expect(await script.done).toBe('');
    const next = await open(sessionId);
    const late = await app.inject({
      method: 'POST',
      url: '/api/hooks/question-answer',
      payload: {
        sessionId,
        claudeSessionId: 'claude',
        toolName: 'AskUserQuestion',
        toolInput,
        firedAtMs,
      },
    });
    expect(late.json()).toEqual({});
    store.clearBySession(sessionId);
    expect(await next.script.done).toBe('');
  });

  it('fails silently on an absent session, missing time or unreachable server', async () => {
    const sessionId = randomUUID();
    expect(await launch(sessionId).done).toBe('');
    const { entry, script } = await open(sessionId);
    const payload = {
      sessionId,
      claudeSessionId: 'claude',
      toolName: 'AskUserQuestion',
      toolInput,
    };
    for (const firedAtMs of [undefined, Date.now() + 10000, Date.now() - 10001]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/hooks/question-answer',
        payload: { ...payload, firedAtMs },
      });
      expect(res.json()).toEqual({});
    }
    expect(await launch(sessionId, hook, false, 'http://127.0.0.1:0').done).toBe('');
    expect(entry.hook).toBe('waiting');
    store.clearBySession(sessionId);
    expect(await script.done).toBe('');
  });

  it('contacts no endpoint for other tools and prints nothing on invalid HTTP replies', async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      request.resume();
      switch (requests.length) {
        case 1:
          response.writeHead(500).end(JSON.stringify({ answers }));
          break;
        case 2:
          response.end(JSON.stringify({ answers }) + 'broken');
          break;
        case 3:
          response.end('{}');
          break;
        case 4:
          response.end('{"answers":{}}');
          break;
        default:
          response.destroy();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      const api = 'http://127.0.0.1:' + address.port;
      const run = (input: object) => launch(randomUUID(), input, false, api).done;
      expect(await run({ ...hook, tool_name: 'Read', tool_input: { answers, questions } })).toBe(
        '',
      );
      expect(requests).toEqual([]);
      for (let i = 0; i < 5; i++) expect(await run(hook)).toBe('');
      expect(requests).toEqual(Array(5).fill('/api/hooks/question-answer'));
    } finally {
      server.close();
    }
  });

  it('drains three live HTTP requests and an unconfirmed answer at shutdown', async () => {
    const [one, two, three, sent] = await Promise.all([open(), open(), open(), open()]);
    const result = service.answer(sent.entry, answers);
    await sent.script.done;
    const start = Date.now();
    await app.close();
    expect(await Promise.all([one.script.done, two.script.done, three.script.done])).toEqual([
      '',
      '',
      '',
    ]);
    expect(await result).toEqual({ status: 'uncertain' });
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
