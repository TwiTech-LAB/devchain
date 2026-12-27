import { QuestionAnswerService } from '../../../hooks/services/question-answer.service';
import { randomUUID } from 'node:crypto';
import type { Provider } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { EventsService } from '../../../events/services/events.service';
import { PendingAskUserQuestionService } from '../../../hooks/services/pending-ask-user-question.service';
import { ProjectChangeJournal } from '../../../project-changes/project-change-journal';
import { ProviderAdapterFactory } from '../../../providers/adapters/provider-adapter.factory';
import { QuestionDeliveryService } from '../../../questions/question-delivery.service';
import { QuestionsService } from '../../../questions/questions.service';
import { SettingsService } from '../../../settings/services/settings.service';
import { STORAGE_SERVICE } from '../../../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { HumanPromptInputService } from '../../../terminal/services/human-prompt-input.service';
import { HumanPromptStateService } from '../../../terminal/services/human-prompt-state.service';
import {
  ProcessExecutor,
  type ExecutorResult,
  type ProcessExecutorOptions,
} from '../../../terminal/services/process-executor/process-executor.port';
import screens from '../../../terminal/services/terminal-io/__fixtures__/prompt-screens.json';
import { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../../../terminal/services/terminal-session/terminal-session-registry';
import { DeliveryFailureNotifierService } from '../delivery-failure-notifier.service';
import { MessageActivityStreamService } from '../message-activity-stream.service';
import { MessageLogService } from '../message-log.service';
import { SessionCoordinatorService } from '../session-coordinator.service';
import { SessionLauncherFacade } from '../session-launcher-facade.service';
import { SessionsMessagePoolService } from '../sessions-message-pool.service';
import { SessionsService } from '../sessions.service';

export const SECOND = 1000;
export const PROJECT = 'project-1';
const success = (stdout = ''): ExecutorResult => ({
  success: true,
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  truncated: false,
});
const failure = (): ExecutorResult => ({ ...success(), success: false, exitCode: 1 });

export type ScreenName = 'empty' | 'digit' | 'text' | 'model-menu';

/** A capture of the terminal with `capture-pane -e`. */
export interface RecordedScreen {
  readonly rows: readonly string[];
  readonly cursor: { readonly x: number; readonly y: number; readonly visible: boolean };
}

/** The terminal of one agent, by default of Claude Code. `writes` holds everything that reached the program. */
export class FakePane extends ProcessExecutor {
  name = 'pane-1';
  sessionCreated = 1;
  screen: ScreenName = 'empty';
  /** In place of `screen`. */
  recorded?: RecordedScreen;
  readonly writes: string[] = [];
  screenReadings = 0;
  refuseKeys = false;
  copyMode = false;
  /** 1234 is the shell of the pane. */
  foregroundGroup = '2345';
  /** What the prompt shows after the next key. */
  screenAfterKey?: ScreenName;
  /** Text in the input box, in place of what `screen` shows there. */
  boxText?: string;
  /** Runs after each paste. */
  onPaste?: () => void;
  /** Runs after each Enter. */
  onEnter?: () => void;
  /** False when the screen does not show a pasted message. */
  showsPaste = true;
  /** Lets matching commands fail that many times. */
  failing?: { matches: (argv: readonly string[]) => boolean; times: number };
  private transcript = '';
  private readonly buffers = new Map<string, string>();

  async run({ argv, input }: ProcessExecutorOptions): Promise<ExecutorResult> {
    if (this.failing?.times && this.failing.matches(argv)) {
      this.failing.times -= 1;
      return failure();
    }
    if (argv[0] === 'ps') return success(this.foregroundGroup);
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    switch (argv[1]) {
      case 'if-shell': {
        const nonce = /(\S+)-written$/.exec(argv[6])![1];
        if (this.refuseKeys) return success(`${nonce}-refused\n`);
        this.writes.push(`key:${/send-keys -t %42 (?:-l -- )?(\S+)/.exec(argv[6])![1]}`);
        this.screen = this.screenAfterKey ?? this.screen;
        return success(`${this.frame()}${nonce}-written\n`);
      }
      case 'display-message':
        if (argv.includes('capture-pane')) {
          this.screenReadings += 1;
          return success(this.frame());
        }
        if (argv.at(-1)?.includes('#{session_created}'))
          return success(`1 $1 ${this.sessionCreated} %42 1234 ${this.name}`);
        if (argv.at(-1) === '#{pane_pid}') return success('1234');
        return success(argv.at(-1) === '#{pane_pid} #{pane_id}' ? '1234 %42' : '%42');
      case 'capture-pane':
        // Without `-e`, tmux gives no styles.
        return success(
          this.transcript +
            this.rows()
              .join('\n')
              .replace(/\x1b\[[\d;]*m/g, ''),
        );
      case 'load-buffer':
        this.buffers.set(after('-b'), input ?? '');
        return success();
      case 'paste-buffer':
        if (this.showsPaste) this.transcript += `${this.buffers.get(after('-b'))}\n`;
        this.writes.push(`paste:${this.buffers.get(after('-b'))}`);
        this.onPaste?.();
        return success();
      case 'send-keys':
        this.writes.push(`keys:${argv.slice(4).join(' ')}`);
        if (argv.at(-1) === 'Enter') this.onEnter?.();
        return success();
      default:
        return success();
    }
  }

  async spawnDaemon(): Promise<{ pid: number }> {
    return { pid: 1 };
  }

  private shown(): RecordedScreen {
    if (this.recorded) return this.recorded;
    const { rows, cursor } = screens.find(
      (s) => s.program === 'claude' && s.screen === this.screen,
    )!;
    return { rows, cursor: { ...cursor, visible: false } };
  }

  private rows(): readonly string[] {
    const { rows, cursor } = this.shown();
    if (this.boxText === undefined) return rows;
    if (this.recorded) return rows.map((row, i) => (i === cursor.y ? `› ${this.boxText}` : row));
    return rows.map((row) => (row.includes('❯') ? `❯ ${this.boxText}` : row));
  }

  private frame(): string {
    const { cursor } = this.shown();
    const flags = `${this.copyMode ? 1 : 0}000 ${cursor.visible ? 1 : 0}`;
    const header = `${cursor.x} ${cursor.y} 80 24 0 ${flags} [0] 1 $1 1 %42 1234 ${this.name}`;
    return `${header}\n${this.rows().join('\n')}\n`;
  }
}

export const makeSession = () => ({
  id: randomUUID() as string,
  agentId: 'agent-1',
  tmuxSessionId: 'pane-1',
  status: 'running',
  startedAt: '2026-01-01',
  activityState: 'idle',
});

/** The queue, the questions, the prompt state and the terminal service are real. Only tmux is a fake. */
export function compileHoldModule({
  pane,
  getSession,
  getMarker,
  getPoolDelayMs,
  hasFollowNote = () => false,
  providers = [],
}: {
  pane: FakePane;
  getSession: () => ReturnType<typeof makeSession>;
  getMarker: () => string | undefined;
  getPoolDelayMs: () => number;
  hasFollowNote?: () => boolean;
  providers?: Provider[];
}): Promise<TestingModule> {
  const config = () => ({
    enabled: true,
    delayMs: getPoolDelayMs(),
    maxWaitMs: 5 * getPoolDelayMs(),
    maxMessages: 10,
    separator: '\n---\n',
  });
  const agent = (id: string) => ({
    id,
    name: id,
    projectId: PROJECT,
    trackId: null,
    disabled: false,
  });
  return Test.createTestingModule({
    imports: [EventEmitterModule.forRoot({ wildcard: true, delimiter: '.' })],
    providers: [
      ...providers,
      HumanPromptStateService,
      HumanPromptInputService,
      PendingAskUserQuestionService,
      QuestionAnswerService,
      QuestionsService,
      QuestionDeliveryService,
      ProjectChangeJournal,
      TerminalIOService,
      SessionsMessagePoolService,
      SessionCoordinatorService,
      MessageLogService,
      DeliveryFailureNotifierService,
      { provide: ProcessExecutor, useValue: pane },
      { provide: EventsService, useValue: { publish: jest.fn(), publishHint: jest.fn() } },
      {
        provide: SessionLauncherFacade,
        useValue: { ensureActiveSession: async () => ({ sessionId: getSession().id }) },
      },
      {
        provide: ProjectWriteGate,
        useValue: {
          assertWritable: jest.fn(),
          assertNotDeleting: jest.fn(),
          isWritable: () => true,
          isDeleting: () => false,
        },
      },
      {
        provide: TerminalSessionRegistry,
        inject: [HumanPromptStateService],
        useFactory: (state: HumanPromptStateService) =>
          new TerminalSessionRegistry(undefined, state),
      },
      {
        provide: SessionsService,
        useValue: {
          getActiveSessionForAgent: (id: string) =>
            id === getSession().agentId && getSession().status === 'running' ? getSession() : null,
          getSession,
          listActiveSessions: async () => (getSession().status === 'running' ? [getSession()] : []),
        },
      },
      {
        provide: SettingsService,
        useValue: {
          getMessagePoolConfig: config,
          getMessagePoolConfigForProject: config,
          getFollowNoteEnabled: () => true,
        },
      },
      {
        provide: STORAGE_SERVICE,
        useValue: {
          isAgentDisabled: () => false,
          getAgentSync: agent,
          getAgent: async (id: string) => agent(id),
          getProject: async () => ({ name: 'Project' }),
          listAgentsSync: () => ({ items: [] }),
        },
      },
      {
        provide: MessageActivityStreamService,
        useValue: {
          broadcastEnqueued: jest.fn(),
          broadcastDelivered: jest.fn(),
          broadcastUnconfirmed: jest.fn(),
          broadcastFailed: jest.fn(),
          broadcastPoolsUpdated: jest.fn(),
        },
      },
      {
        provide: ProviderAdapterFactory,
        useValue: {
          getRuntimePromptBehaviorForAgent: async () => ({
            postPasteDelayMs: 0,
            inputPromptMarker: getMarker(),
            followNote: hasFollowNote(),
          }),
        },
      },
    ],
  }).compile();
}
