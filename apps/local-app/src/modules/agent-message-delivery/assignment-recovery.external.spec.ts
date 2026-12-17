/**
 * Layer: external integration. Only a real PTY can distinguish a prepared buffer
 * from a paste and a submitted message, or return the foreground group between reads.
 * Run with TMUX_INTEGRATION=1 in the external-integration Jest project.
 */
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockSession } from '../../../test/factories/session';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { LocalStorageService } from '../storage/local/local-storage.service';
import { GUEST_SESSION_PREFIX } from '../storage/local/helpers/guest-session';
import { writeRawSettingValue } from '../settings/local/project-settings-slices';
import { FOLLOW_NOTE } from '../../common/follow-note';
import { NotFoundError, ValidationError } from '../../common/errors/error-types';
import { handleSendMessage } from '../mcp/services/handlers/chat-tools';
import type { ChatToolContext } from '../mcp/services/handlers/chat-context';
import type { ActionContext } from '../subscribers/actions/action.interface';
import { sendMessageAction } from '../subscribers/actions/send-message.action';
import { EpicAssignmentNotifierSubscriber } from '../epics/subscribers/epic-assignment-notifier.subscriber';
import { emitHumanPromptStateChangedBarrier } from '../events/catalog/session.human-prompt-state-changed';
import { EventLogService } from '../events/services/event-log.service';
import { EventsService } from '../events/services/events.service';
import { GuestsService } from '../guests/services/guests.service';
import { GuestHealthService } from '../guests/services/guest-health.service';
import type { CreateGuest, Guest } from '../storage/models/domain.models';
import type { GuestRegistrationSnapshot } from '../storage/interfaces/storage.interface';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import { REALTIME_BROADCASTER } from '../realtime/ports/realtime-broadcaster.port';
import { ActiveSessionLookup } from '../sessions/services/active-session-lookup.service';
import { DeliveryFailureNotifierService } from '../sessions/services/delivery-failure-notifier.service';
import { MessageActivityStreamService } from '../sessions/services/message-activity-stream.service';
import { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import { MessageLogService } from '../sessions/services/message-log.service';
import { FAILURE_NOTICE_SOURCE } from '../sessions/services/message-pool.types';
import { SessionCoordinatorService } from '../sessions/services/session-coordinator.service';
import { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import { SessionRuntime } from '../sessions/services/session-runtime';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { SessionsService } from '../sessions/services/sessions.service';
import { SettingsService } from '../settings/services/settings.service';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import { TeamsService } from '../teams/services/teams.service';
import type { Socket } from 'socket.io';
import { TerminalGateway } from '../terminal/gateways/terminal.gateway';
import { HumanPromptInputService } from '../terminal/services/human-prompt-input.service';
import { TerminalImageInputService } from '../terminal/services/terminal-image-input.service';
import { GuestDeliveryService } from '../terminal/services/guest-delivery.service';
import { HumanPromptStateService } from '../terminal/services/human-prompt-state.service';
import { ChildProcessExecutor } from '../terminal/services/process-executor/child-process-executor';
import {
  ProcessExecutor,
  type ProcessExecutorOptions,
} from '../terminal/services/process-executor/process-executor.port';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import { LegacyDeliveryFormatterAdapter } from './adapters/legacy-delivery-formatter.adapter';
import { LegacyRecipientResolverAdapter } from './adapters/legacy-recipient-resolver.adapter';
import { AgentMessageDeliveryService } from './agent-message-delivery.service';
import { DeliveryFormatter } from './ports/delivery-formatter';
import { DeliveryRecipientResolver } from './ports/delivery-recipient-resolver';

const projectId = '00000000-0000-4000-8000-000000000033';
const epicId = 'synthetic-epic';
const assignment = 'Synthetic assignment ' + epicId;
const panes = ['worker', 'assigner'];

// Both the pane leader and its foreground child are inert. The leader takes
// the TTY back when the child exits, as a shell would after a CLI exits.
const recorder = String.raw`
import os, select, signal, sys, tty
path = sys.argv[1]
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
tty.setraw(0)
child = os.fork()
if child:
    os.waitpid(child, 0)
    os.tcsetpgrp(0, os.getpgrp())
    open(path + '.returned', 'w').close()
else:
    os.setpgid(0, 0)
    os.tcsetpgrp(0, os.getpgrp())
    open(path, 'wb').close()
while True:
    if not child and os.path.exists(path + '.return'):
        os._exit(0)
    if select.select([0], [], [], 0.01)[0]:
        chunk = os.read(0, 65536)
        if not chunk: break
        with open(path, 'ab') as out: out.write(chunk)
        if sys.argv[2] == 'echo': os.write(1, chunk.replace(b'\r', b'\r\n'))
    elif os.path.exists(path + '.drain'):
        open(path + '.drained', 'w').close()
        os.unlink(path + '.drain')
`;

async function until(description: string, ready: () => boolean) {
  const end = Date.now() + 10000;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + description);
    await delay(15);
  }
}

const cases = [
  { fault: 'entry timeout', copies: 1, submits: 1, checks: 4 },
  { fault: 'pre-paste failed start', copies: 1, submits: 1, checks: 4 },
  { fault: 'original group returned', copies: 0, submits: 0, checks: 3 },
  { fault: 'fresh check failed', copies: 0, submits: 0, checks: 3 },
  { fault: 'post-paste failed start', copies: 1, submits: 0, checks: 3 },
  { fault: 'post-paste with hidden notice echo', copies: 1, submits: 0, checks: 3 },
] as const;
type Fault = (typeof cases)[number]['fault'];

class PrivateTmux extends ChildProcessExecutor {
  private readonly binary = process.env.TMUX_INTEGRATION_BINARY || 'tmux';
  readonly root = mkdtempSync(join(tmpdir(), 'assignment-'));
  private readonly socket = join(this.root, 'test.sock');
  private readonly env = {
    PATH: '/usr/bin:/bin',
    HOME: this.root,
    TMUX_TMPDIR: this.root,
    LANG: 'C.UTF-8',
  };
  private readonly flags = ['-S', this.socket, '-f', '/dev/null'];
  checks = 0;
  readonly failures: string[] = [];
  private pid = '';
  private verified = false;

  constructor(private readonly fault: Fault) {
    super();
  }

  tmux(...args: string[]) {
    return execFileSync(this.binary, [...this.flags, ...args], {
      env: this.env,
      cwd: this.root,
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
  }

  async start(names = panes, silent = false) {
    expect(lstatSync(this.root).mode & 0o077).toBe(0);
    expect(existsSync(this.socket)).toBe(false);
    for (const name of names) {
      const path = join(this.root, name);
      const hidden =
        silent || (this.fault === 'post-paste with hidden notice echo' && name === 'assigner');
      this.tmux(
        'new-session',
        '-d',
        '-x',
        '240',
        '-s',
        name,
        'python3',
        '-c',
        recorder,
        path,
        hidden ? 'silent' : 'echo',
      );
      expect(lstatSync(this.socket).isSocket()).toBe(true);
      expect(this.tmux('display-message', '-p', '-t', '=' + name + ':', '#{socket_path}')).toBe(
        this.socket,
      );
      await until(name + ' recorder', () => existsSync(path));
      const pid = this.tmux('display-message', '-p', '-t', '=' + name + ':', '#{pane_pid}');
      const group = execFileSync('ps', ['-o', 'tpgid=', '-p', pid], {
        env: this.env,
        encoding: 'utf8',
        timeout: 3000,
      }).trim();
      expect(Number(group)).toBeGreaterThan(0);
      expect(group).not.toBe(pid);
      if (name === 'worker') this.pid = pid;
    }
    this.verified = true;
  }

  async addRecorder(
    name: string,
    file: string,
    kind: 'new-session' | 'new-window' | 'split-window' = 'new-session',
    cwd?: string,
  ) {
    const path = join(this.root, file);
    this.tmux(
      kind,
      ...(kind === 'new-session' ? ['-d', '-s', name] : ['-t', '=' + name + ':']),
      ...(cwd ? ['-c', cwd] : []),
      'python3',
      '-c',
      recorder,
      path,
      'echo',
    );
    await until(file + ' recorder', () => existsSync(path));
    return this.tmux('display-message', '-p', '-t', '=' + name + ':', '#{pane_id}');
  }

  override async run(options: ProcessExecutorOptions) {
    if (!this.verified) throw new Error('Private fixture socket was not verified');
    const [command, ...args] = options.argv;
    if (command !== 'tmux' && command !== 'ps') throw new Error('Unexpected recorder command');
    let argv = command === 'tmux' ? [this.binary, ...this.flags, ...args] : options.argv;
    if (command === 'tmux' && args[0] === 'display-message' && args.includes('=worker:')) {
      this.checks++;
      if (this.fault === 'entry timeout' && this.checks === 1) {
        // A real blocked client exercises the production two-second executor timeout.
        argv = [this.binary, ...this.flags, 'wait-for', 'never-signalled'];
      }
      if (this.fault === 'original group returned' && this.checks === 3) {
        await until('foreground return', () => existsSync(join(this.root, 'worker.returned')));
      }
    }
    const workerRead = command === 'ps' && args.at(-1) === this.pid;
    if (
      workerRead &&
      ((this.checks === 2 &&
        this.fault !== 'entry timeout' &&
        !this.fault.startsWith('post-paste')) ||
        (this.checks === 3 &&
          (this.fault === 'fresh check failed' || this.fault.startsWith('post-paste'))))
    ) {
      argv = [join(this.root, 'missing-ps'), ...args];
    }
    const result = await super.run({ ...options, argv, cwd: this.root, env: this.env });
    if (result.timedOut) this.failures.push('timeout');
    else if (!result.success && result.exitCode === null) this.failures.push('failed start');
    if (workerRead && this.fault === 'original group returned' && this.checks === 2) {
      // Let the failed read settle and the recovery delay begin before returning the TTY.
      setImmediate(() => {
        if (this.verified) writeFileSync(join(this.root, 'worker.return'), '');
      });
    }
    return result;
  }

  async bytes(name: string) {
    const path = join(this.root, name);
    rmSync(path + '.drained', { force: true });
    writeFileSync(path + '.drain', '');
    await until(name + ' drain', () => existsSync(path + '.drained'));
    return readFileSync(path, 'utf8');
  }

  private serverStopped() {
    if (!existsSync(this.socket)) return true;
    const reply = spawnSync(this.binary, [...this.flags, 'list-sessions'], {
      env: this.env,
      cwd: this.root,
      encoding: 'utf8',
      timeout: 3000,
    });
    return reply.status === 1 && reply.stderr.includes('no server running');
  }

  async stopServer(removeSocket = false) {
    this.tmux('kill-server');
    // kill-server can return while the old socket still accepts a new client.
    await until('private server exit', () => this.serverStopped());
    if (removeSocket) {
      rmSync(this.socket, { force: true });
      expect(existsSync(this.socket)).toBe(false);
    }
  }

  close() {
    this.verified = false;
    try {
      if (!this.serverStopped()) this.tmux('kill-server');
    } finally {
      rmSync(this.root, { recursive: true, force: true });
    }
  }
}

async function setup(executor: PrivateTmux, followNote = false, ownerProject = projectId) {
  const sessions = panes.map((agentId) =>
    createMockSession({
      id: 'session-' + agentId,
      agentId,
      tmuxSessionId: agentId,
      activityState: 'idle',
    }),
  );
  const active = (id: string) => sessions.find((session) => session.agentId === id);
  const config = {
    enabled: true,
    delayMs: 60000,
    maxWaitMs: 90000,
    maxMessages: 10,
    separator: '\n',
  };
  type HandlerRecord = Parameters<EventLogService['recordHandledOk']>[0];
  const handled: Array<HandlerRecord & { accepted: boolean }> = [];
  const activity: string[] = [];
  const moduleRef = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot()],
    providers: [
      EventsService,
      EpicAssignmentNotifierSubscriber,
      AgentMessageDeliveryService,
      MessageEnqueueService,
      SessionsMessagePoolService,
      MessageLogService,
      MessageActivityStreamService,
      DeliveryFailureNotifierService,
      SessionCoordinatorService,
      TerminalIOService,
      HumanPromptStateService,
      HumanPromptInputService,
      SessionLauncherFacade,
      GuestDeliveryService,
      { provide: DeliveryFormatter, useClass: LegacyDeliveryFormatterAdapter },
      { provide: DeliveryRecipientResolver, useClass: LegacyRecipientResolverAdapter },
      { provide: ProcessExecutor, useValue: executor },
      {
        provide: TerminalSessionRegistry,
        inject: [HumanPromptStateService],
        useFactory: (prompt: HumanPromptStateService) => {
          const registry = new TerminalSessionRegistry(undefined, prompt);
          for (const session of sessions) registry.create(session.id, session.tmuxSessionId!);
          return registry;
        },
      },
      {
        provide: SessionRuntime,
        useValue: {
          launch: () => {
            throw new Error('Fixture must not launch sessions');
          },
        },
      },
      {
        provide: ActiveSessionLookup,
        useValue: { getActiveSession: async (id: string) => active(id) },
      },
      {
        provide: SessionsService,
        useValue: {
          getActiveSessionForAgent: active,
          getSession: (id: string) => sessions.find((s) => s.id === id),
          listActiveSessions: async () => sessions,
        },
      },
      {
        provide: STORAGE_SERVICE,
        useValue: {
          getAgent: async (id: string) => ({
            id,
            name: id,
            projectId: ownerProject,
            disabled: false,
          }),
          isAgentDisabled: () => false,
        },
      },
      {
        provide: TeamsService,
        useValue: { getRecipientContext: async () => ({ teamNames: [], isTeamLead: false }) },
      },
      {
        provide: SettingsService,
        useValue: {
          getMessagePoolConfig: () => config,
          getMessagePoolConfigForProject: () => config,
          getFollowNoteEnabled: () => followNote,
          getEpicAssignedTemplate: () => 'Synthetic assignment {epic_id}',
        },
      },
      {
        provide: ProviderAdapterFactory,
        useValue: {
          getRuntimePromptBehaviorForAgent: async () => ({
            postPasteDelayMs: 0,
            followNote,
          }),
        },
      },
      {
        provide: EventLogService,
        useValue: {
          recordPublished: async () => ({
            id: 'synthetic-event',
            publishedAt: new Date().toISOString(),
          }),
          recordHandledOk: async (entry: HandlerRecord) =>
            handled.push({ ...entry, accepted: true }),
          recordHandledFail: async (entry: HandlerRecord) =>
            handled.push({ ...entry, accepted: false }),
        },
      },
      {
        provide: REALTIME_BROADCASTER,
        useValue: {
          broadcastEvent: (topic: string, type: string) => {
            if (topic === 'messages/activity') activity.push(type);
          },
        },
      },
    ],
  }).compile();
  return { moduleRef, handled, activity };
}

const integration = process.env.TMUX_INTEGRATION === '1' ? it : it.skip;

integration.each(['window', 'cwd replacement', 'project replacement'] as const)(
  'checks the guest registration association across %s and a database reopen',
  async (mode) => {
    const executor = new PrivateTmux('fresh check failed');
    const file = join(executor.root, 'registration.sqlite');
    let database = createTestDatabase(file);
    const terminal = () =>
      new TerminalIOService(executor, {} as never, new HumanPromptStateService(), {} as never);
    let io = terminal();
    try {
      await executor.start(['visitor']);
      const directory = join(executor.root, 'guest project');
      mkdirSync(directory);
      await executor.addRecorder('visitor', 'project-pane', 'new-window', directory);
      const storage = new LocalStorageService(database.db);
      const project = await storage.createProject({
        name: 'Guest project',
        rootPath: directory,
        description: null,
        isTemplate: false,
      });
      const events = { publish: jest.fn() };
      const guests = new GuestsService(storage, io, events as never);
      const target = { name: 'visitor' };
      const identity = await io.getGuestSessionIdentity(target);
      const restart = async () => {
        await executor.stopServer();
        expect(await executor.addRecorder('visitor', 'replacement', 'new-session', directory)).toBe(
          '%0',
        );
      };
      if (mode === 'cwd replacement') {
        const run = executor.run.bind(executor);
        jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          if (call.argv[1] === 'list-panes') await restart();
          return run(call);
        });
      } else {
        const find = storage.findProjectContainingPath.bind(storage);
        jest.spyOn(storage, 'findProjectContainingPath').mockImplementationOnce(async (path) => {
          const found = await find(path);
          if (mode === 'project replacement') await restart();
          else executor.tmux('select-window', '-t', '=visitor:0');
          return found;
        });
      }
      const register = guests.register({ name: 'Visitor', tmuxSessionId: target.name });
      if (mode !== 'window') {
        await expect(register).rejects.toBeInstanceOf(ValidationError);
        expect(await storage.listAllGuests()).toEqual([]);
        expect(events.publish).not.toHaveBeenCalled();
        expect(await executor.bytes('replacement')).toBe('');
        return;
      }
      const result = await register;
      expect(result.projectId).toBe(project.id);
      await io.beforeApplicationShutdown();
      database.sqlite.close();
      database = createTestDatabase(file);
      io = terminal();
      const reopened = new LocalStorageService(database.db);
      const registration = await reopened.getGuestRegistration(result.guestId);
      expect(registration?.sessionIdentity === identity).toBe(true);
      expect((await io.getGuestSessionIdentity(target)) === identity).toBe(true);
      expect(await executor.bytes('project-pane')).toBe('');
      expect(await executor.bytes('visitor')).toBe('');
      await restart();
      expect((await io.getGuestSessionIdentity(target)) === identity).toBe(false);
      expect(
        (await reopened.getGuestRegistration(result.guestId))?.sessionIdentity === identity,
      ).toBe(true);
      expect(await executor.bytes('replacement')).toBe('');
    } finally {
      await io.beforeApplicationShutdown();
      if (database.sqlite.open) database.sqlite.close();
      executor.close();
    }
  },
  25000,
);

function isGuestWrite(argv: readonly string[], command: 'paste-buffer' | 'send-keys') {
  return argv[1] === command || (argv[1] === 'if-shell' && argv[6]?.startsWith(command + ' '));
}

integration.each(['paste-buffer', 'send-keys'] as const)(
  'refuses a recycled guest pane when the server restarts at %s dispatch',
  async (stage) => {
    const executor = new PrivateTmux('fresh check failed');
    const { terminal, send, prompt } = guestFixture(executor);
    try {
      await executor.start(['visitor']);
      const state = prompt.captureTerminalInput('visitor');
      const run = executor.run.bind(executor);
      let buffer = '';
      let restarted = false;
      jest.spyOn(executor, 'run').mockImplementation(async (call) => {
        if (call.argv[1] === 'load-buffer') buffer = call.argv[3];
        if (!restarted && isGuestWrite(call.argv, stage)) {
          expect(await executor.bytes('visitor')).toBe(
            stage === 'send-keys' ? '\x1b[200~old\x1b[201~' : '',
          );
          await executor.stopServer();
          expect(await executor.addRecorder('visitor', 'recycled')).toBe('%0');
          // Recreate even the buffer name so a missing buffer cannot mask misdelivery.
          if (stage === 'paste-buffer') executor.tmux('set-buffer', '-b', buffer, 'synthetic');
          restarted = true;
        }
        return run(call);
      });
      const old = await send('old');
      expect(restarted).toBe(true);
      expect(await executor.bytes('recycled')).toBe('');
      expect(old.delivered).toBe(false);
      expect(state.pendingPaste('%0')).toBe(stage === 'send-keys' ? 'interrupted' : undefined);
      await expect(send('fresh')).resolves.toEqual({ delivered: true });
      expect(await executor.bytes('recycled')).toBe('\x1b[200~fresh\x1b[201~\r');
    } finally {
      await terminal.beforeApplicationShutdown();
      executor.close();
    }
  },
  25000,
);
integration.each(['assign', '0'])(
  'keeps absent guest %s off unrelated private panes',
  async (name) => {
    const executor = new PrivateTmux('fresh check failed');
    try {
      await executor.start();
      const { moduleRef, handled } = await setup(executor, true);
      const registry = moduleRef.get(TerminalSessionRegistry);
      try {
        await moduleRef.init();
        if (name === '0') {
          await executor.addRecorder(name, 'numeric');
          executor.tmux('kill-session', '-t', '=0');
        }
        const delivery = moduleRef.get(GuestDeliveryService);
        await expect(
          delivery.deliverToGuest({ name }, 'Synthetic guest', { submitKeys: ['Enter'] }),
        ).resolves.toMatchObject({ delivered: false });
        expect(await executor.bytes('assigner')).toBe('');
        expect(await executor.bytes('worker')).toBe('');
        expect(
          moduleRef.get(HumanPromptStateService).captureTerminalInput(name).pendingPaste(),
        ).toBeUndefined();
        await moduleRef.get(EventsService).publish('epic.created', {
          projectId,
          epicId,
          title: 'Private fixture title',
          statusId: null,
          agentId: 'assigner',
          actor: { type: 'agent', id: 'worker' },
        });
        await until('assignment handler', () => handled.length === 1);
        const pool = moduleRef.get(SessionsMessagePoolService);
        await pool.flushNow('assigner');
        const [receipt] = pool.getMessageLog();
        expect(receipt).toMatchObject({
          status: 'delivered',
          agentId: 'assigner',
          text: assignment,
        });
        expect(receipt.confirmedAt).toBeDefined();
        expect(await executor.bytes('assigner')).toBe(
          '\x1b[200~' +
            assignment +
            '\r[MsgId:' +
            receipt.nonce +
            ']\x1b[201~' +
            FOLLOW_NOTE +
            '\r',
        );
        expect(await executor.bytes('worker')).toBe('');
      } finally {
        for (const id of registry.list()) registry.dispose(id);
        await moduleRef.close();
      }
    } finally {
      executor.close();
    }
  },
  25000,
);

integration.each([
  ['startup', false],
  ['startup', true],
  ['tick', false],
  ['tick', true],
  ['explicit', false],
  ['explicit', true],
  ['missing socket', true],
] as const)(
  'checks registered physical identity at %s with server restart %s',
  async (mode, restart) => {
    const executor = new PrivateTmux('fresh check failed');
    const database = createTestDatabase();
    const storage = new LocalStorageService(database.db);
    const { moduleRef } = await setup(executor);
    const registry = moduleRef.get(TerminalSessionRegistry);
    const terminal = moduleRef.get(TerminalIOService);
    const events = { publish: jest.fn() };
    const guests = new GuestsService(storage, terminal, events as never);
    const health = new GuestHealthService(storage, terminal, events as never, guests);
    try {
      await executor.start(['visitor', 'witness']);
      await moduleRef.init();
      const project = await storage.createProject({
        name: 'Registered',
        description: null,
        isTemplate: false,
        rootPath: executor.root,
      });
      const register = () => guests.register({ name: 'Visitor', tmuxSessionId: 'visitor' });
      if (mode !== 'startup') await health.onModuleInit();
      const first = await register();
      expect(first.projectId).toBe(project.id);
      const old = await storage.getGuest(first.guestId);
      if (mode === 'tick') {
        await executor.addRecorder('visitor', 'other-window', 'new-window');
        await health['checkGuestHealth'](old);
        expect((await storage.getGuest(old.id)).lastSeenAt).not.toBe(old.lastSeenAt);
        expect(await executor.bytes('other-window')).toBe('');
      }
      const before = await storage.getGuestRegistration(old.id);
      expect(await executor.bytes('visitor')).toBe('');
      expect(await executor.bytes('witness')).toBe('');
      if (restart) await executor.stopServer(mode === 'missing socket');
      else executor.tmux('kill-session', '-t', '=visitor');
      if (mode === 'missing socket') {
        const prompt = moduleRef.get(HumanPromptStateService);
        const input = prompt.captureTerminalInput('visitor');
        const draft = prompt.recordPromptText('visitor');
        const token = prompt.rememberPaneContinuation('visitor');
        const writes = jest.spyOn(storage, 'applyGuestHealth');
        const reads = jest.spyOn(executor, 'run');
        await health['checkGuestHealth'](old);
        await health['checkGuestHealth'](old);
        expect(reads.mock.calls.map(([call]) => call.argv[1])).toEqual([
          'display-message',
          'has-session',
        ]);
        for (const call of reads.mock.results) {
          const result = await call.value;
          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe('');
          expect(result.stderr.endsWith(' (No such file or directory)\n')).toBe(true);
        }
        expect(writes.mock.calls.map(([, change]) => change)).toEqual(['retire']);
        expect((await storage.getGuestRegistration(old.id)) === null).toBe(true);
        expect(prompt.captureTerminalInput('visitor')).toBe(input);
        expect(input.signal.aborted).toBe(false);
        expect(prompt.getState('visitor')).toEqual(draft);
        expect(prompt.takePaneContinuation('visitor')).toBe(token);
      }
      expect(await executor.addRecorder('visitor', 'new-visitor')).toBe(
        restart ? '%0' : mode === 'tick' ? '%3' : '%2',
      );
      if (mode === 'startup') await health.onModuleInit();
      if (mode === 'tick') await health['checkGuestHealth'](old);
      if (mode === 'explicit') expect(await storage.getGuestRegistration(old.id)).toEqual(before);
      else expect(await storage.getGuestRegistration(old.id)).toBeNull();
      const next = await register();
      expect(next.guestId).not.toBe(first.guestId);
      expect(await storage.getGuestRegistration(old.id)).toBeNull();
      expect(
        events.publish.mock.calls.filter(([name]) => name === 'guest.unregistered'),
      ).toHaveLength(1);
      expect(await executor.bytes('new-visitor')).toBe('');
      const ctx = {
        storage,
        agentMessageDelivery: moduleRef.get(AgentMessageDeliveryService),
        settingsService: moduleRef.get(SettingsService),
        resolveSessionContext: async () => ({
          success: true,
          data: {
            type: 'agent',
            agent: { id: 'sender', name: 'Sender', projectId: project.id, trackId: null },
            project,
          },
        }),
      } as unknown as ChatToolContext;
      await expect(
        handleSendMessage(ctx, {
          sessionId: 'sender',
          recipientAgentNames: ['Visitor'],
          message: 'fresh',
        }),
      ).resolves.toMatchObject({ data: { queued: [{ status: 'delivered' }] } });
      expect(
        (await executor.bytes('new-visitor')) ===
          '\x1b[200~' + guestBanner('fresh') + '\x1b[201~\r',
      ).toBe(true);
      if (!restart) expect(await executor.bytes('witness')).toBe('');
    } finally {
      health.onModuleDestroy();
      for (const id of registry.list()) registry.dispose(id);
      await moduleRef.close();
      database.sqlite.close();
      executor.close();
    }
  },
  25000,
);

function guestFixture(
  executor: PrivateTmux,
  shared?: { terminal: TerminalIOService; prompt: HumanPromptStateService },
) {
  const prompt = shared?.prompt ?? new HumanPromptStateService();
  const events = { publish: jest.fn() };
  const terminal =
    shared?.terminal ?? new TerminalIOService(executor, events as never, prompt, {} as never);
  let guest: Guest | undefined;
  let version = 0;
  let sessionIdentity: string | null = null;
  const storage = {
    getProjectByRootPath: async () => undefined,
    findProjectContainingPath: async () => ({ id: projectId, name: 'Synthetic project' }),
    getGuestByTmuxSessionId: async () => guest,
    getGuestByName: async () => guest,
    getGuestRegistration: async (id: string) =>
      guest?.id === id ? { guest, sessionIdentity, revision: guest.id } : null,
    applyGuestHealth: async (expected: GuestRegistrationSnapshot, change: 'refresh' | 'retire') => {
      if (!guest || expected.guest.id !== guest.id) return false;
      if (change === 'retire') guest = undefined;
      return true;
    },
    hasAgentName: async () => false,
    createGuest: async (input: CreateGuest, identity: string) => {
      sessionIdentity = identity;
      guest = {
        ...input,
        id: 'guest-' + ++version,
        createdAt: input.lastSeenAt,
        updatedAt: input.lastSeenAt,
      };
      return guest;
    },
    listAllGuests: async () => (guest ? [guest] : []),
    deleteGuest: async (id: string) => {
      expect(guest?.id).toBe(id);
      guest = undefined;
    },
  };
  const guests = new GuestsService(storage as never, terminal, events as never);
  const register = () => guests.register({ name: 'Visitor', tmuxSessionId: 'visitor' });
  const health = new GuestHealthService(storage as never, terminal, events as never, guests);
  const service = new GuestDeliveryService(terminal);
  const send = (text: string) => service.deliverToGuest({ name: 'visitor' }, text);
  return { terminal, health, register, send, events, prompt, storage };
}

function registeredChat(
  moduleRef: Awaited<ReturnType<typeof setup>>['moduleRef'],
  executor: PrivateTmux,
) {
  const fixture = guestFixture(executor, {
    terminal: moduleRef.get(TerminalIOService),
    prompt: moduleRef.get(HumanPromptStateService),
  });
  const ctx = {
    storage: {
      ...fixture.storage,
      getAgentByName: async (_project: string, name: string) => {
        if (name === 'Agent') return { id: 'assigner', name };
        throw new NotFoundError('Agent', name);
      },
    },
    agentMessageDelivery: moduleRef.get(AgentMessageDeliveryService),
    settingsService: moduleRef.get(SettingsService),
    resolveSessionContext: async () => ({
      success: true,
      data: {
        type: 'agent',
        agent: { id: 'sender', name: 'Sender', projectId, trackId: null },
        project: { id: projectId },
      },
    }),
  } as unknown as ChatToolContext;
  const chat = (message: string, mixed = false) =>
    handleSendMessage(ctx, {
      sessionId: 'session-sender',
      recipientAgentNames: mixed ? ['Visitor', 'Agent'] : ['Visitor'],
      message,
    });
  return { ...fixture, chat, ctx };
}

function guestBanner(text: string) {
  return (
    '\r[This message is sent from "Sender" agent use devchain_send_message tool for communication]\r' +
    text +
    '\r'
  );
}

integration.each(['upload', 'retry', 'untouched'] as const)(
  'checks same-pane composer evidence on a silent private recorder during %s',
  async (mode) => {
    const executor = new PrivateTmux('fresh check failed');
    const { moduleRef } = await setup(executor);
    const registry = moduleRef.get(TerminalSessionRegistry);
    const { register, health, chat, prompt, terminal } = registeredChat(moduleRef, executor);
    try {
      await executor.start(['visitor', 'witness'], true);
      await moduleRef.init();
      await register();
      const sessionId = randomUUID();
      const session = registry.create(sessionId, 'visitor');
      session.subscribe('writer');
      session.claimAuthority('writer');
      const attachmentId = randomUUID() + '.png';
      const path = '/synthetic/image.png';
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const images = {
        resolvePath: jest.fn(async () => {
          if (mode === 'upload') await held;
          return path;
        }),
      };
      const input = new TerminalImageInputService(
        registry,
        {
          getSession: () => ({
            status: 'running',
            tmuxSessionId: 'visitor',
            providerNameAtLaunch: 'claude',
          }),
          getSessionProjectScope: () => ({ projectId }),
        } as never,
        { isWritable: () => true } as never,
        images as never,
        prompt,
        moduleRef.get(HumanPromptInputService),
        terminal,
      );
      const guest = async () => {
        const before = prompt.getState('visitor');
        await expect(chat('guest')).resolves.toMatchObject({
          data: { queued: [{ status: 'delivered' }] },
        });
        expect(prompt.getState('visitor')).toEqual(before);
      };
      const guestBytes = '\x1b[200~' + guestBanner('guest') + '\x1b[201~\r';
      const imageBytes = '\x1b[200~"' + path + '"\x1b[201~';
      let expected: string;
      if (mode === 'upload') {
        const gesture = { sessionId, projectId, gestureId: randomUUID() };
        expect(input.begin('writer', gesture).status).toBe('ready');
        const upload = input.paste('writer', {
          ...gesture,
          kind: 'image-paste',
          index: 0,
          attachmentId,
        });
        expect(images.resolvePath).toHaveBeenCalledTimes(1);
        await guest();
        release();
        await expect(upload).resolves.toMatchObject({ status: 'stale' });
        expected = guestBytes;
      } else {
        const request = {
          sessionId,
          projectId,
          kind: 'form-send' as const,
          sendId: randomUUID(),
          resume: false,
          segments: [
            { kind: 'image' as const, attachmentId },
            { kind: 'text' as const, text: 'suffix' },
          ],
        };
        const run = executor.run.bind(executor);
        let fail = true;
        jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          if (fail && call.argv[1] === 'load-buffer' && call.input?.includes('suffix')) {
            fail = false;
            return {
              success: false,
              exitCode: 1,
              stdout: '',
              stderr: '',
              timedOut: false,
              truncated: false,
            };
          }
          return run(call);
        });
        const first = await input.prepareFormSend('writer', request)();
        expect(first).toMatchObject({
          status: 'retryable',
          confirmedSegments: 1,
          acknowledgedImages: 1,
        });
        const screen = () => executor.tmux('capture-pane', '-p', '-t', '%0');
        const before = screen();
        if (mode === 'retry') await guest();
        expect(screen() === before).toBe(true);
        const resume = input.prepareFormSend('writer', { ...request, resume: true });
        const result = await resume();
        expect(result).toEqual({
          ...first,
          status: mode === 'retry' ? 'inspect' : 'submitted',
          confirmedSegments: mode === 'retry' ? 1 : 2,
        });
        await expect(
          input.prepareFormSend('writer', { ...request, resume: true })(),
        ).resolves.toEqual(result);
        expected = imageBytes + (mode === 'retry' ? guestBytes : '\x1b[200~suffix\x1b[201~\r');
      }
      const bytes = await executor.bytes('visitor');
      expect(Buffer.byteLength(bytes)).toBe(Buffer.byteLength(expected));
      expect(bytes === expected).toBe(true);
      expect(await executor.bytes('witness')).toBe('');
    } finally {
      health.onModuleDestroy();
      for (const id of registry.list()) registry.dispose(id);
      await moduleRef.close();
      executor.close();
    }
  },
  25000,
);

async function databaseChat(executor: PrivateTmux) {
  const database = createTestDatabase();
  const storage = new LocalStorageService(database.db);
  const project = await storage.createProject({
    name: 'Registered',
    description: null,
    isTemplate: false,
    rootPath: executor.root,
  });
  const { moduleRef } = await setup(executor, false, project.id);
  const registry = moduleRef.get(TerminalSessionRegistry);
  const terminal = moduleRef.get(TerminalIOService);
  const events = { publish: jest.fn() };
  const guests = new GuestsService(storage, terminal, events as never);
  const health = new GuestHealthService(storage, terminal, events as never, guests);
  const prompt = moduleRef.get(HumanPromptStateService);
  const register = (name = 'Visitor') =>
    guests.register({ name, tmuxSessionId: name.toLowerCase() });
  const ctx = {
    storage: {
      ...storage,
      getAgentByName: async (_: string, name: string) => {
        if (name === 'Agent') return { id: 'assigner', name };
        throw new NotFoundError('Agent', name);
      },
    },
    agentMessageDelivery: moduleRef.get(AgentMessageDeliveryService),
    settingsService: moduleRef.get(SettingsService),
    resolveSessionContext: async () => ({
      success: true,
      data: {
        type: 'agent',
        agent: { id: 'sender', name: 'Sender', projectId: project.id, trackId: null },
        project,
      },
    }),
  } as unknown as ChatToolContext;
  const send = (message: string, recipientAgentNames: string[]) =>
    handleSendMessage(ctx, { sessionId: 'session-sender', recipientAgentNames, message });
  const chat = (message: string, mixed = false) =>
    send(message, mixed ? ['Visitor', 'Agent'] : ['Visitor']);
  const close = async () => {
    health.onModuleDestroy();
    for (const id of registry.list()) registry.dispose(id);
    await moduleRef.close();
    database.sqlite.close();
    executor.close();
  };
  return { moduleRef, register, health, chat, prompt, storage, database, ctx, send, close };
}

integration.each([
  ['launch', false, 'registered'],
  ['launch', true, 'registered'],
  ['queue', false, 'registered'],
  ['queue', true, 'registered'],
  ['launch', false, 'before tick'],
  ['launch', true, 'before tick'],
  ['queue', false, 'before tick'],
  ['queue', true, 'before tick'],
  ['launch', false, 'after tick'],
  ['launch', true, 'after tick'],
  ['queue', false, 'after tick'],
  ['queue', true, 'after tick'],
  ['standalone', false, 'before tick'],
  ['standalone', true, 'before tick'],
] as const)(
  'checks a waiting registered guest during %s with server restart %s (%s)',
  async (wait, restart, timing) => {
    const executor = new PrivateTmux('fresh check failed');
    const { moduleRef, register, health, chat, prompt, storage, close } =
      await databaseChat(executor);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await executor.start(['visitor', 'assigner']);
      await moduleRef.init();
      await health.onModuleInit();
      const old = await register();
      const original = await storage.getGuest(old.guestId);
      const changes = jest.spyOn(storage, 'applyGuestHealth');
      const mixed = wait === 'launch';
      const launcher = moduleRef.get(SessionLauncherFacade);
      const ensure = launcher.ensureActiveSession.bind(launcher);
      const delivery = jest.spyOn(moduleRef.get(GuestDeliveryService), 'deliverToGuest');
      let waiting = false;
      if (mixed) {
        jest.spyOn(launcher, 'ensureActiveSession').mockImplementationOnce(async (...args) => {
          waiting = true;
          await held;
          return ensure(...args);
        });
      } else if (wait === 'queue') {
        const run = executor.run.bind(executor);
        jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          if (!waiting && isGuestWrite(call.argv, 'paste-buffer')) {
            waiting = true;
            await held;
          }
          return result;
        });
      }
      const first = wait === 'standalone' ? undefined : chat(mixed ? 'stale' : 'first', mixed);
      if (first) await until('paused delivery', () => waiting);
      const stale = wait === 'queue' ? chat('stale') : first;
      if (wait === 'queue') await until('queued guest', () => delivery.mock.calls.length === 2);
      const prefix = wait === 'queue' ? '\x1b[200~' + guestBanner('first') + '\x1b[201~' : '';
      expect((await executor.bytes('visitor')) === prefix).toBe(true);
      expect(await executor.bytes('assigner')).toBe('');
      if (restart) await executor.stopServer();
      else executor.tmux('kill-session', '-t', '=visitor');
      if (timing === 'registered') await health['checkGuestHealth'](original);
      expect(await executor.addRecorder('visitor', 'replacement')).toBe(restart ? '%0' : '%2');
      if (restart) await executor.addRecorder('assigner', 'new-agent');
      if (timing === 'registered') expect((await register()).guestId).not.toBe(old.guestId);
      if (timing === 'after tick') await health['checkGuestHealth'](original);
      release();
      const failed = {
        name: 'Visitor',
        type: 'guest',
        status: 'failed',
        error: 'Guest delivery failed',
      };
      const result = await (stale ?? chat('stale'));
      expect(Buffer.byteLength(await executor.bytes('replacement'))).toBe(0);
      expect(result).toMatchObject({
        success: true,
        data: { queued: mixed ? [{ name: 'Agent', status: 'queued' }, failed] : [failed] },
      });
      const state = prompt.captureTerminalInput('visitor');
      const agentFile = restart ? 'new-agent' : 'assigner';
      if (mixed) {
        expect(state.pendingPaste()).toBeUndefined();
        const pool = moduleRef.get(SessionsMessagePoolService);
        await pool.flushNow('assigner');
        const [receipt] = pool.getMessageLog();
        expect(receipt.status).toBe('delivered');
        expect(await executor.bytes(agentFile)).toBe(
          '\x1b[200~' + guestBanner('stale') + '\r[MsgId:' + receipt.nonce + ']\x1b[201~\r',
        );
      } else if (wait === 'queue') {
        await expect(first).resolves.toMatchObject({ data: { queued: [failed] } });
        expect(state.pendingPaste('%0')).toBe('interrupted');
        expect(await executor.bytes(agentFile)).toBe('');
      }
      if (timing === 'before tick') {
        await expect(chat('later')).resolves.toMatchObject({ data: { queued: [failed] } });
        expect((await storage.getGuest(old.guestId)).lastSeenAt).toBe(original.lastSeenAt);
        await health['checkGuestHealth'](original);
      }
      if (timing !== 'registered') {
        expect(changes.mock.calls.map(([, change]) => change)).toEqual(['retire']);
        await expect(chat('after')).resolves.toMatchObject({
          success: false,
          error: { code: 'RECIPIENT_NOT_FOUND' },
        });
        expect(Buffer.byteLength(await executor.bytes('replacement'))).toBe(0);
        expect((await register()).guestId).not.toBe(old.guestId);
      }
      const fresh = await Promise.all([chat('new'), chat('next')]);
      for (const response of fresh)
        expect(response).toMatchObject({
          data: { queued: [{ name: 'Visitor', status: 'delivered' }] },
        });
      expect(await executor.bytes('replacement')).toBe(
        ['new', 'next'].map((text) => '\x1b[200~' + guestBanner(text) + '\x1b[201~\r').join(''),
      );
      expect(state.pendingPaste()).toBeUndefined();
      if (wait === 'standalone') {
        await executor.addRecorder('visitor', 'other-pane', 'split-window');
        await expect(chat('split')).resolves.toMatchObject({
          data: { queued: [{ status: 'delivered' }] },
        });
        expect(
          (await executor.bytes('other-pane')) ===
            '\x1b[200~' + guestBanner('split') + '\x1b[201~\r',
        ).toBe(true);
      }
    } finally {
      release();
      await close();
    }
  },
  25000,
);

integration.each(['unbound', 'failed read', 'changed during launch', 'lost after paste'] as const)(
  'isolates a guest association failure from the agent and healthy guest (%s)',
  async (mode) => {
    const executor = new PrivateTmux('fresh check failed');
    const { moduleRef, register, health, storage, ctx, database, send, prompt, close } =
      await databaseChat(executor);
    try {
      await executor.start(['visitor', 'sibling', 'assigner']);
      await moduleRef.init();
      await health.onModuleInit();
      const { guestId } = await register();
      await register('Sibling');
      const invalidate = () =>
        writeRawSettingValue(database.sqlite, GUEST_SESSION_PREFIX + guestId, '{}');
      if (mode === 'unbound') invalidate();
      if (mode === 'failed read') {
        jest
          .spyOn(ctx.storage, 'getGuestRegistration')
          .mockRejectedValueOnce(new Error('private storage sentinel'));
      }
      if (mode === 'changed during launch') {
        const launcher = moduleRef.get(SessionLauncherFacade);
        const ensure = launcher.ensureActiveSession.bind(launcher);
        jest.spyOn(launcher, 'ensureActiveSession').mockImplementationOnce(async (...args) => {
          invalidate();
          return ensure(...args);
        });
      }
      if (mode === 'lost after paste') {
        const run = executor.run.bind(executor);
        jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          if (isGuestWrite(call.argv, 'paste-buffer') && call.argv[4] === '%0') invalidate();
          return result;
        });
      }
      const result = await send('fresh', ['Visitor', 'Agent', 'Sibling', 'Sibling']);
      expect(result).toMatchObject({
        success: true,
        data: {
          queuedCount: 3,
          queued: [
            { name: 'Agent', status: 'queued' },
            { name: 'Visitor', status: 'failed', error: 'Guest delivery failed' },
            { name: 'Sibling', status: 'delivered' },
          ],
        },
      });
      expect(JSON.stringify(result)).not.toContain('sentinel');
      const pool = moduleRef.get(SessionsMessagePoolService);
      await pool.flushNow('assigner');
      const [receipt] = pool.getMessageLog();
      expect(receipt.status).toBe('delivered');
      const paste = '\x1b[200~' + guestBanner('fresh') + '\x1b[201~';
      expect((await executor.bytes('sibling')) === paste + '\r').toBe(true);
      expect((await executor.bytes('visitor')) === (mode === 'lost after paste' ? paste : '')).toBe(
        true,
      );
      expect(prompt.captureTerminalInput('visitor').pendingPaste()).toBe(
        mode === 'lost after paste' ? 'interrupted' : undefined,
      );
      expect(
        (await executor.bytes('assigner')) ===
          '\x1b[200~' + guestBanner('fresh') + '\r[MsgId:' + receipt.nonce + ']\x1b[201~\r',
      ).toBe(true);
      expect(await storage.getGuest(guestId)).toBeDefined();
    } finally {
      await close();
    }
  },
  25000,
);

integration(
  'isolates failed registered guest checks and still delivers to the deduplicated sibling',
  async () => {
    const executor = new PrivateTmux('fresh check failed');
    const { moduleRef } = await setup(executor);
    const registry = moduleRef.get(TerminalSessionRegistry);
    const { register, health, ctx, storage } = registeredChat(moduleRef, executor);
    try {
      await executor.start(['visitor', 'sibling']);
      await moduleRef.init();
      await register();
      const original = (await storage.getGuestByName())!;
      const sibling = { ...original, id: 'sibling-id', name: 'Sibling', tmuxSessionId: 'sibling' };
      const byName = jest
        .spyOn(ctx.storage, 'getGuestByName')
        .mockImplementation(async (_, name) => (name === 'Visitor' ? original : sibling));
      const exact = jest.spyOn(ctx.storage, 'getGuestRegistration');
      const originalBinding = (await storage.getGuestRegistration(original.id))!;
      const sessionIdentity = await moduleRef
        .get(TerminalIOService)
        .getGuestSessionIdentity({ name: 'sibling' });
      let expected = '';
      for (const changed of [
        null,
        { ...original, id: 'new-id' },
        { ...original, projectId: 'other' },
        { ...original, tmuxSessionId: 'other' },
        undefined,
      ]) {
        exact.mockResolvedValueOnce(originalBinding).mockImplementation(async (id) => {
          if (id === sibling.id) return { guest: sibling, sessionIdentity, revision: 'sibling' };
          if (changed === undefined) throw new Error('storage sentinel');
          return changed ? { ...originalBinding, guest: changed } : null;
        });
        const result = await handleSendMessage(ctx, {
          sessionId: 'session-sender',
          recipientAgentNames: ['Visitor', 'Sibling', 'Alias'],
          message: 'fresh',
        });
        expect(result).toMatchObject({
          success: true,
          data: {
            queuedCount: 2,
            queued: [
              { name: 'Visitor', status: 'failed', error: 'Guest delivery failed' },
              { name: 'Sibling', status: 'delivered' },
            ],
          },
        });
        expect(JSON.stringify(result)).not.toContain('sentinel');
        expect(byName).toHaveBeenCalledTimes(3);
        byName.mockClear();
        expected += '\x1b[200~' + guestBanner('fresh') + '\x1b[201~\r';
      }
      expect(await executor.bytes('visitor')).toBe('');
      expect(await executor.bytes('sibling')).toBe(expected);
    } finally {
      health.onModuleDestroy();
      for (const id of registry.list()) registry.dispose(id);
      await moduleRef.close();
      executor.close();
    }
  },
  25000,
);

integration(
  'keeps a registered guest interrupted on its live pane when the submit lookup fails',
  async () => {
    const executor = new PrivateTmux('fresh check failed');
    const { moduleRef } = await setup(executor);
    const registry = moduleRef.get(TerminalSessionRegistry);
    const { register, health, chat, prompt, ctx } = registeredChat(moduleRef, executor);
    try {
      await executor.start(['visitor']);
      await moduleRef.init();
      await register();
      const run = executor.run.bind(executor);
      jest.spyOn(executor, 'run').mockImplementation(async (call) => {
        const result = await run(call);
        if (isGuestWrite(call.argv, 'paste-buffer'))
          jest
            .spyOn(ctx.storage, 'getGuestRegistration')
            .mockRejectedValueOnce(new Error('private storage sentinel'));
        return result;
      });
      const failed = {
        data: { queued: [{ name: 'Visitor', status: 'failed', error: 'Guest delivery failed' }] },
      };
      await expect(chat('first')).resolves.toMatchObject(failed);
      await expect(chat('next')).resolves.toMatchObject(failed);
      expect(prompt.captureTerminalInput('visitor').pendingPaste('%0')).toBe('interrupted');
      expect(await executor.bytes('visitor')).toBe(
        '\x1b[200~' + guestBanner('first') + '\x1b[201~',
      );
    } finally {
      health.onModuleDestroy();
      for (const id of registry.list()) registry.dispose(id);
      await moduleRef.close();
      executor.close();
    }
  },
  25000,
);

integration.each(['clean exit', 'lost reply', 'server restart'] as const)(
  'delivers once to a re-registered guest after %s',
  async (mode) => {
    const executor = new PrivateTmux('fresh check failed');
    const { terminal, health, register, send, events, prompt } = guestFixture(executor);
    try {
      await executor.start(['visitor', 'witness']);
      const old = await register();
      const state = prompt.captureTerminalInput('visitor');
      expect(executor.tmux('display-message', '-p', '-t', '=visitor:', '#{pane_id}')).toBe('%0');
      await expect(send('first')).resolves.toEqual({ delivered: true });
      let expected = '\x1b[200~first\x1b[201~\r';
      if (mode !== 'clean exit') {
        const run = executor.run.bind(executor);
        const lost = jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          return isGuestWrite(call.argv, 'paste-buffer')
            ? { ...result, success: false, timedOut: true, exitCode: null }
            : result;
        });
        await expect(send('pending')).resolves.toMatchObject({ delivered: false });
        lost.mockRestore();
        expected += '\x1b[200~pending\x1b[201~';
        expect(state.pendingPaste('%0')).toBe('interrupted');
        await expect(send('blocked')).resolves.toMatchObject({ delivered: false });
        const transient = jest.spyOn(executor, 'run').mockImplementation(async (call) => {
          const result = await run(call);
          return call.argv[1] === 'display-message'
            ? { ...result, success: false, timedOut: true, exitCode: null }
            : result;
        });
        await health.onModuleInit();
        transient.mockRestore();
        await expect(register()).rejects.toMatchObject({ code: 'conflict' });
        await expect(send('still blocked')).resolves.toMatchObject({ delivered: false });
        expect(state.pendingPaste('%0')).toBe('interrupted');
      }
      expect(await executor.bytes('visitor')).toBe(expected);
      expect(await executor.bytes('witness')).toBe('');
      if (mode === 'server restart') await executor.stopServer();
      else executor.tmux('kill-session', '-t', '=visitor');
      await expect(send('absent')).resolves.toMatchObject({ delivered: false });
      await health.onModuleInit();
      expect(events.publish).toHaveBeenCalledWith(
        'guest.unregistered',
        expect.objectContaining({ reason: 'tmux_session_died' }),
      );
      expect(state.pendingPaste()).toBe(mode === 'clean exit' ? undefined : 'interrupted');
      const replacement = await executor.addRecorder('visitor', 'replacement');
      expect(replacement).toBe(mode === 'server restart' ? '%0' : '%2');
      expect((await register()).guestId).not.toBe(old.guestId);
      await expect(Promise.all([send('new'), send('next')])).resolves.toEqual([
        { delivered: true },
        { delivered: true },
      ]);
      expect(await executor.bytes('replacement')).toBe(
        '\x1b[200~new\x1b[201~\r\x1b[200~next\x1b[201~\r',
      );
      expect(state.pendingPaste()).toBeUndefined();
      expect(state.signal.aborted).toBe(false);
      if (mode !== 'server restart') expect(await executor.bytes('witness')).toBe('');
    } finally {
      health.onModuleDestroy();
      await terminal.beforeApplicationShutdown();
      executor.close();
    }
  },
  25000,
);

integration(
  'guards guest pre-keys and custom submit keys on the same connection as each write',
  async () => {
    const executor = new PrivateTmux('fresh check failed');
    const { terminal } = guestFixture(executor);
    try {
      await executor.start(['visitor']);
      const run = jest.spyOn(executor, 'run');
      await terminal.deliverImmediate({ name: 'visitor' }, 'custom', {
        requireForegroundProgram: false,
        preKeys: ['Escape'],
        submitKeys: ["it's ready", 'C-m'],
        postPasteDelayMs: 0,
      });
      const writes = run.mock.calls.filter(
        ([{ argv }]) => isGuestWrite(argv, 'paste-buffer') || isGuestWrite(argv, 'send-keys'),
      );
      expect(writes.map(([{ argv }]) => argv.slice(0, 5))).toEqual(
        Array(3).fill(['tmux', 'if-shell', '-F', '-t', '%0']),
      );
      expect(await executor.bytes('visitor')).toBe("\x1b\x1b[200~custom\x1b[201~it's ready\r");
    } finally {
      await terminal.beforeApplicationShutdown();
      executor.close();
    }
  },
  25000,
);

integration(
  'keeps guest writes on the selected split while windows change',
  async () => {
    const executor = new PrivateTmux('fresh check failed');
    const { terminal, send } = guestFixture(executor);
    try {
      await executor.start(['visitor']);
      await executor.addRecorder('visitor', 'window', 'new-window');
      const pane = await executor.addRecorder('visitor', 'split', 'split-window');
      expect(pane).toBe('%2');
      const run = executor.run.bind(executor);
      jest.spyOn(executor, 'run').mockImplementation(async (call) => {
        const result = await run(call);
        if (call.argv[1] === 'load-buffer') executor.tmux('select-window', '-t', '=visitor:0');
        if (isGuestWrite(call.argv, 'paste-buffer') || isGuestWrite(call.argv, 'send-keys')) {
          expect(call.argv.slice(0, 5)).toEqual(['tmux', 'if-shell', '-F', '-t', pane]);
          expect(call.argv[6]).toContain('-t ' + pane);
        }
        return result;
      });
      await expect(send('split')).resolves.toEqual({ delivered: true });
      expect(await executor.bytes('visitor')).toBe('');
      expect(await executor.bytes('window')).toBe('');
      expect(await executor.bytes('split')).toBe('\x1b[200~split\x1b[201~\r');
      expect(executor.run).not.toHaveBeenCalledWith(
        expect.objectContaining({ argv: expect.arrayContaining(['ps']) }),
      );
    } finally {
      await terminal.beforeApplicationShutdown();
      executor.close();
    }
  },
  25000,
);

integration.each([
  { kind: 'event field', text: 'Synthetic event', note: false },
  { kind: 'provider command', text: '  /compact', note: false },
  { kind: 'shell command', text: '!git status', note: false },
  { kind: 'static prose', text: 'Synthetic prose', note: true },
])(
  'checks the whole line after a $kind paste and restores notes on the next clean assignment',
  async ({ kind, text, note }) => {
    const executor = new PrivateTmux('fresh check failed');
    try {
      await executor.start();
      const { moduleRef, handled } = await setup(executor, true);
      const registry = moduleRef.get(TerminalSessionRegistry);
      try {
        await moduleRef.init();
        const pool = moduleRef.get(SessionsMessagePoolService);
        const prompt = moduleRef.get(HumanPromptStateService);
        const agentId = 'assigner';
        const sessionId = 'session-assigner';
        const assign = async (id: string) => {
          const before = handled.length;
          await moduleRef.get(EventsService).publish('epic.created', {
            projectId,
            epicId: id,
            title: 'Private fixture title',
            statusId: null,
            agentId,
            actor: { type: 'agent', id: 'worker' },
          });
          await until('assignment handler', () => handled.length > before);
          expect(handled[before].accepted).toBe(true);
        };
        const draft = prompt.recordPromptText(agentId);
        const action = await sendMessageAction.execute(
          {
            amd: moduleRef.get(AgentMessageDeliveryService),
            projectId,
            agentId,
            sessionId,
            event: { payload: {} },
            eventFieldInputs: new Set(kind === 'event field' ? ['text'] : []),
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
          } as unknown as ActionContext,
          { text, submitKey: 'none', deliveryMode: 'default' },
        );
        expect(action.success).toBe(true);
        await assign(epicId);
        expect(pool.getMessageLog().map((entry) => entry.status)).toEqual(['queued', 'queued']);
        const transition = prompt.transitionToAwaiting(agentId, draft.generation);
        if (!transition.accepted) throw new Error('Unexpected draft ownership change');
        await emitHumanPromptStateChangedBarrier(moduleRef.get(EventEmitter2), {
          sessionId,
          tmuxSessionName: agentId,
          generation: transition.state.generation,
          phase: 'awaiting_stable_idle',
        });
        await until('both receipts', () =>
          pool.getMessageLog().every((entry) => entry.status === 'delivered'),
        );
        await assign('clean');
        await pool.flushNow(agentId);
        const receipts = pool.getMessageLog().reverse();
        expect(receipts.map((entry) => entry.text)).toEqual([
          text,
          assignment,
          'Synthetic assignment clean',
        ]);
        const [prefix, mixed, clean] = receipts.map((entry) => {
          expect(entry.status).toBe('delivered');
          expect(entry.confirmedAt).toBeDefined();
          expect(entry.nonce).toMatch(/^[0-9a-f]{7}$/);
          return '\x1b[200~' + entry.text + '\r[MsgId:' + entry.nonce + ']\x1b[201~';
        });
        expect(await executor.bytes(agentId)).toBe(
          prefix + mixed + (note ? FOLLOW_NOTE : '') + '\r' + clean + FOLLOW_NOTE + '\r',
        );
        expect(await executor.bytes('worker')).toBe('');
      } finally {
        for (const id of registry.list()) registry.dispose(id);
        await moduleRef.close();
      }
    } finally {
      executor.close();
    }
  },
  25000,
);

integration.each(cases)(
  'delivers safe assignment bytes after $fault',
  async ({ fault, copies, submits, checks }) => {
    const executor = new PrivateTmux(fault);
    try {
      await executor.start();
      const { moduleRef, handled, activity } = await setup(executor);
      try {
        await moduleRef.init();
        const pool = moduleRef.get(SessionsMessagePoolService);
        const prompt = moduleRef.get(HumanPromptStateService);
        const hidden = fault === 'post-paste with hidden notice echo';
        const noticeStatus = hidden ? 'unconfirmed' : 'delivered';
        const draft = fault.startsWith('post-paste')
          ? prompt.recordPromptText('assigner')
          : undefined;
        const eventId = await moduleRef.get(EventsService).publish('epic.created', {
          projectId,
          epicId,
          title: 'Private fixture title',
          statusId: null,
          agentId: 'worker',
          assignmentRecipientIds: ['worker'],
          actor: { type: 'agent', id: 'assigner' },
        });
        await until('assignment handler', () => handled.length > 0);
        expect(eventId).toBe('synthetic-event');
        expect(handled).toEqual([
          expect.objectContaining({
            eventId,
            handler: 'EpicAssignmentNotifier',
            accepted: true,
            detail: { poolStatus: 'queued' },
          }),
        ]);
        const [receipt] = pool.getMessageLog();
        expect(receipt).toMatchObject({ text: assignment, agentId: 'worker', status: 'queued' });
        expect(activity).toEqual(['enqueued']);
        const result = await pool.flushNow('worker');
        expect(result.success).toBe(Boolean(submits));
        expect(executor.checks).toBe(checks);
        expect(executor.failures).toEqual(
          fault === 'entry timeout'
            ? ['timeout']
            : fault === 'fresh check failed'
              ? ['failed start', 'failed start']
              : ['failed start'],
        );
        const original = pool.getMessageById(receipt.id);
        const notices = () => pool.getMessageLog({ source: FAILURE_NOTICE_SOURCE });
        if (submits) {
          expect(original).toMatchObject({ status: 'delivered', retryCount: 0 });
          expect(notices()).toEqual([]);
        } else {
          expect(original).toMatchObject({
            status: 'failed',
            failureCode: fault === 'original group returned' ? 'shell_foreground' : 'tmux_error',
          });
          expect(notices()).toHaveLength(1);
          if (draft) {
            expect(notices()[0].status).toBe('queued');
            expect(readFileSync(join(executor.root, 'assigner'))).toHaveLength(0);
            const transition = prompt.transitionToAwaiting('assigner', draft.generation);
            if (!transition.accepted) throw new Error('Unexpected draft ownership change');
            await emitHumanPromptStateChangedBarrier(moduleRef.get(EventEmitter2), {
              sessionId: 'session-assigner',
              tmuxSessionName: 'assigner',
              generation: transition.state.generation,
              phase: 'awaiting_stable_idle',
            });
            await until('quiet release', () => notices()[0].status !== 'queued');
          }
          expect(notices()[0].agentId).toBe('assigner');
          expect(notices()[0].text).toContain(epicId);
          expect(notices()[0].text).toContain(receipt.id);
          expect(notices()[0].text).toMatch(
            copies ? /inspect.*pane.*before retrying/i : /no input/i,
          );
        }
        expect(handled).toHaveLength(1);
        expect(pool.getPoolDetails()).toEqual([]);
        const worker = await executor.bytes('worker');
        const notice = await executor.bytes('assigner');
        if (copies) {
          const nonce = /\[MsgId:([a-f0-9]{7})\]/.exec(worker)?.[1];
          expect(nonce).toMatch(/^[a-f0-9]{7}$/);
          if (submits) expect(nonce).toBe(original?.nonce);
          expect(worker).toBe(
            '\x1b[200~' + assignment + '\r[MsgId:' + nonce + ']\x1b[201~' + (submits ? '\r' : ''),
          );
        } else expect(worker).toBe('');
        if (submits) expect(notice).toBe('');
        else {
          const entry = notices()[0];
          expect(notice.split('\x1b[200~')).toHaveLength(2);
          expect(notice.split(receipt.id)).toHaveLength(2);
          expect(notice.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '')).not.toContain(
            '\x1b',
          );
          expect(entry.status).toBe(noticeStatus);
          if (hidden) {
            expect(entry.retryCount).toBe(0);
            expect(entry.confirmedAt).toBeUndefined();
          }
          const suffix = draft ? '\r[MsgId:' + entry.nonce + ']' : '';
          expect(notice).toBe('\x1b[200~' + entry.text + suffix + '\x1b[201~\r');
        }
        expect(activity).toEqual(
          submits ? ['enqueued', 'delivered'] : ['enqueued', 'failed', 'enqueued', noticeStatus],
        );
      } finally {
        const registry = moduleRef.get(TerminalSessionRegistry);
        for (const id of registry.list()) registry.dispose(id);
        await moduleRef.close();
      }
    } finally {
      executor.close();
    }
  },
  25000,
);

integration.each([false, true])(
  'allows a fresh warning after custom prompt and TTY Enter with earlier automation %s',
  async (restricted) => {
    const executor = new PrivateTmux('fresh check failed');
    try {
      await executor.start();
      const { moduleRef, handled } = await setup(executor);
      const registry = moduleRef.get(TerminalSessionRegistry);
      const gateway = new TerminalGateway(
        { setClearExpiryHandler: () => undefined } as never,
        moduleRef.get(SettingsService),
        {} as never,
        {} as never,
        moduleRef.get(TerminalIOService),
        moduleRef.get(HumanPromptInputService),
        registry,
        {} as never,
        {} as never,
        { dispose: () => undefined } as never,
        {} as never,
        {} as never,
      );
      try {
        await moduleRef.init();
        const sessionId = 'session-assigner';
        const client = { id: 'synthetic-writer' } as Socket;
        const session = registry.get(sessionId)!;
        session.subscribe(client.id);
        session.claimAuthority(client.id);
        const pool = moduleRef.get(SessionsMessagePoolService);
        const prompt = moduleRef.get(HumanPromptStateService);
        const events = moduleRef.get(EventsService);
        const notices = () => pool.getMessageLog({ source: FAILURE_NOTICE_SOURCE });
        const refuse = async () => {
          const before = handled.length;
          await events.publish('epic.created', {
            projectId,
            epicId: 'refused',
            title: 'Worker',
            agentId: 'worker',
            actor: { type: 'agent', id: 'assigner' },
            statusId: null,
          });
          await until('worker assignment', () => handled.length > before);
          await expect(pool.flushNow('worker')).resolves.toMatchObject({ success: false });
        };
        let expected = '';
        if (restricted) {
          const paste = await pool.enqueue('assigner', 'outside', {
            submitKeys: [],
            deferWhileHumanTyping: true,
            deliveryMode: 'immediate',
          });
          expect(paste.status).toBe('delivered');
          expected += '\x1b[200~outside\x1b[201~';
        }
        const payload = {
          kind: 'prompt-paste' as const,
          sessionId,
          requestId: '00000000-0000-4000-8000-000000000123',
          data: 'custom prompt',
        };
        for (let i = 0; i < 2; i++)
          await expect(gateway.handleInput(client, payload)).resolves.toEqual({
            ok: true,
            code: 'OK',
            requestId: payload.requestId,
          });
        expect(prompt.getState('assigner').phase).toBe('draft_active');
        if (restricted) {
          await refuse();
          expect(notices()).toEqual([expect.objectContaining({ status: 'queued' })]);
          expect(readFileSync(join(executor.root, 'assigner'), 'utf8')).toBe(
            expected + '\x1b[200~custom prompt\x1b[201~',
          );
        }
        await gateway.handleInput(client, { sessionId, data: '\r', ttyMode: true });
        expected += '\x1b[200~custom prompt\x1b[201~\r';
        expect(prompt.getState('assigner').phase).toBe('awaiting_stable_idle');
        if (!restricted) {
          await events.publish('epic.created', {
            projectId,
            epicId,
            title: 'Independent',
            agentId: 'assigner',
            statusId: null,
          });
          await until(
            'independent assignment',
            () => pool.getMessageLog({ agentId: 'assigner' })[0]?.status === 'delivered',
          );
          const [independent] = pool.getMessageLog({ agentId: 'assigner' });
          expected += '\x1b[200~' + assignment + '\r[MsgId:' + independent.nonce + ']\x1b[201~\r';
          expect(prompt.getState('assigner').phase).toBe('inactive');
        }
        if (!restricted) await refuse();
        await until('warning outcome', () => notices()[0]?.status !== 'queued');
        expect(notices()).toEqual([
          expect.objectContaining({ agentId: 'assigner', status: 'delivered' }),
        ]);
        expect(prompt.getState('assigner').phase).toBe('inactive');
        const [warning] = notices();
        const marker = restricted ? '\r[MsgId:' + warning.nonce + ']' : '';
        expected += '\x1b[200~' + warning.text + marker + '\x1b[201~\r';
        expect(await executor.bytes('assigner')).toBe(expected);
        expect(await executor.bytes('worker')).toBe('');
      } finally {
        gateway.onModuleDestroy();
        for (const id of registry.list()) registry.dispose(id);
        await moduleRef.close();
      }
    } finally {
      executor.close();
    }
  },
  25000,
);

integration(
  'does not let a following warning submit a refused assignment on a private pane',
  async () => {
    const executor = new PrivateTmux('post-paste failed start');
    try {
      await executor.start();
      const { moduleRef, handled } = await setup(executor);
      const registry = moduleRef.get(TerminalSessionRegistry);
      try {
        await moduleRef.init();
        const pool = moduleRef.get(SessionsMessagePoolService);
        const prompt = moduleRef.get(HumanPromptStateService);
        const draft = prompt.recordPromptText('worker');
        await moduleRef.get(EventsService).publish('epic.created', {
          projectId,
          epicId,
          title: 'Private fixture title',
          statusId: null,
          agentId: 'worker',
          actor: { type: 'agent', id: 'assigner' },
        });
        await until('assignment handler', () => handled.length > 0);
        const [original] = pool.getMessageLog();
        const next = await pool.enqueue('worker', 'synthetic later warning', {
          source: FAILURE_NOTICE_SOURCE,
          projectId,
          deliveryMode: 'immediate',
          deferWhileHumanTyping: true,
          failureDisclosure: 'project-safe',
        });
        expect(next.status).toBe('queued');
        const transition = prompt.transitionToAwaiting('worker', draft.generation);
        if (!transition.accepted) throw new Error('test draft was not held');
        await emitHumanPromptStateChangedBarrier(moduleRef.get(EventEmitter2), {
          sessionId: 'session-worker',
          tmuxSessionName: 'worker',
          generation: transition.state.generation,
          phase: 'awaiting_stable_idle',
        });
        await until(
          'assigner notice',
          () => pool.getMessageLog({ agentId: 'assigner' })[0]?.status === 'delivered',
        );
        const worker = await executor.bytes('worker');
        expect(worker).toMatch(
          /^\x1b\[200~Synthetic assignment synthetic-epic\r\[MsgId:[0-9a-f]{7}\]\x1b\[201~$/,
        );
        expect(pool.getMessageById(original.id)).toMatchObject({
          status: 'failed',
          failureCode: 'tmux_error',
        });
        expect(pool.getMessageById(next.logEntryId!)).toMatchObject({
          status: 'failed',
          failureCode: 'project_delivery_failed',
        });
        const notices = pool.getMessageLog({ agentId: 'assigner' });
        expect(notices).toHaveLength(1);
        expect(notices[0].text).toContain(original.id);
        expect(await executor.bytes('assigner')).toBe(
          '\x1b[200~' + notices[0].text + '\x1b[201~\r',
        );
        expect(pool.getPoolDetails()).toEqual([]);
      } finally {
        for (const id of registry.list()) registry.dispose(id);
        await moduleRef.close();
      }
    } finally {
      executor.close();
    }
  },
  25000,
);
