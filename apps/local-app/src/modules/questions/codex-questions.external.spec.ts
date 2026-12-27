import { appendFileSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LiveQuestion } from '@devchain/shared';
import {
  compileHoldModule,
  FakePane,
  makeSession,
  PROJECT,
} from '../sessions/services/__test-utils__/prompt-hold-harness';
import { SessionRowStore } from '../storage/sessions/session-row.store';
import { SessionLogPromptsService } from '../terminal/services/provider-prompt/session-log-prompts.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { QuestionsService } from './questions.service';

// Layer: replay recorded events through the reader and real question store to check the public result.
const captures = process.env.CODEX_PROMPT_FIXTURES;
const external = captures ? describe : describe.skip;
external.each(['0.156.1', '0.179.0', '0.180.0'])('Codex %s', (version) => {
  const cases: [string, (string | null)[]][] = [
    ['answer', ['Blue']],
    ['ctx', ['Red']],
    ['two', ['Color → Blue; Fruit → Pear, green, own, words "x"']],
    ['seq', ['Red', 'Red']],
    ['par', ['Red']],
    ['defmode', [null]],
    ['escape', [null, 'Red']],
    ['kill', [null]],
    ['kill9', [null]],
  ];
  it.each(cases)('replays %s', async (name, expected) => {
    const lines = readFileSync(join(captures!, 'codex-' + version + '.' + name + '.jsonl'), 'utf8')
      .trimEnd()
      .split('\n');
    const directory = mkdtempDisposableSync(join(tmpdir(), 'codex-replay-'));
    const session = {
      ...makeSession(),
      providerNameAtLaunch: 'codex',
      providerSessionId: JSON.parse(lines[0]).payload.id,
      transcriptPath: join(directory.path, 'events.jsonl'),
    };
    const pane = new FakePane();
    const rows = {
      getSession: () => session,
      getSessionProjectScope: () => ({
        projectId: PROJECT,
        agentId: session.agentId,
        trackId: null,
      }),
    };
    const module = await compileHoldModule({
      pane,
      getSession: () => session,
      getMarker: () => '›',
      getPoolDelayMs: () => 1000,
      providers: [{ provide: SessionRowStore, useValue: rows }, SessionLogPromptsService],
    });
    try {
      module.get(TerminalSessionRegistry).create(session.id, session.tmuxSessionId);
      const logs = module.get(SessionLogPromptsService);
      const questions = module.get(QuestionsService);
      const refresh = () => logs.read(session.id, new AbortController().signal);
      const opened = new Map<string, LiveQuestion>();
      writeFileSync(session.transcriptPath, lines[0] + '\n');
      for (const line of lines.slice(1)) {
        const { payload } = JSON.parse(line);
        if (!['task_started', 'function_call', 'function_call_output'].includes(payload.type))
          continue;
        appendFileSync(session.transcriptPath, line + '\n');
        await refresh();
        for (const entry of (await questions.list(PROJECT, 'User')).items)
          opened.set(entry.requestId, entry);
      }
      // The oldest capture stops at the kill, without a recorded resume.
      if (name === 'kill9' && version === '0.156.1') {
        expect((await questions.list(PROJECT, 'User')).items).toHaveLength(1);
        pane.sessionCreated = Math.ceil([...opened.values()][0].createdAt / 1000);
        await refresh();
      }
      expect(opened.size).toBe(expected.length);
      expect((await questions.list(PROJECT, 'User')).items).toEqual([]);
      for (const [i, entry] of [...opened.values()].entries()) {
        expect(entry).toMatchObject({
          kind: 'question',
          state: 'open',
          provider: 'codex',
          answerBy: 'terminal',
          actions: [],
        });
        expect(await questions.get(PROJECT, entry.requestId, 'User')).toMatchObject(
          expected[i] === null
            ? { state: 'resolved', result: null }
            : {
                state: 'answered',
                result: { actionKey: 'terminal', responder: 'User', text: expected[i] },
              },
        );
      }
    } finally {
      await module.close();
      directory.remove();
    }
  });
});
