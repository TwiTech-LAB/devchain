import { CONTROL_KEY_MAP } from '../../utils/control-keys';
import { CONTROL_CLIENT_FLAGS } from '../process-executor/tmux-control-process';
import type { ControlChild, ControlSessionName } from '../process-executor/tmux-control-process';

const LF = 10;
const SPACE = 32;
const PERCENT = 37;
export const TTY_COMMAND_TIMEOUT_MS = 5_000;
const IDLE_MS = 60_000;
const knownKeys = new Set(Object.values(CONTROL_KEY_MAP).flat());
const marker = /^%(begin|end|error) (\d+ \d+ ([01]))$/;
const notification = /^%[a-z-]+$/;
const rejectedOption =
  /(?:unknown|invalid|unrecogni[sz]ed|illegal|unsupported) (?:option|flag)|usage: attach-session/i;

type ControlKey = string & { readonly __controlKey: unique symbol };
export type TtyKey = { kind: 'control'; key: ControlKey } | { kind: 'literal'; text: string };

function isTtyControlKey(key: string): key is ControlKey {
  return knownKeys.has(key);
}

export function ttyControlKey(keys: readonly string[]): TtyKey {
  const key = keys[0];
  if (keys.length !== 1 || !isTtyControlKey(key)) throw new Error('Invalid TTY control key');
  return { kind: 'control', key };
}

type Stage = 'attach' | 'flags' | 'probe' | 'write';
type Pending = { stage: Stage; resolve: (ok: boolean) => void };
type Block = { id: string; owner?: Pending; body?: string };
type CloseReason = 'unsupported' | 'transient' | 'closed';

function discardLateError(): void {
  // A pending pipe write can still report EPIPE after destroy.
}

/** A single control-mode connection. Only the initial probe may start an attach handshake. */
export class TmuxControlClient {
  private state: 'new' | 'connecting' | 'ready' | 'closed' = 'new';
  private pending?: Pending;
  private timer?: NodeJS.Timeout;
  private block?: Block;
  private readonly line = Buffer.alloc(1024);
  private length = 0;
  private skipping = false;

  constructor(
    private readonly child: ControlChild,
    private readonly name: ControlSessionName,
    readonly lifetime: AbortSignal,
    private readonly retire: (client: TmuxControlClient, reason: CloseReason) => void,
  ) {
    lifetime.addEventListener('abort', this.stop, { once: true });
    child.on('error', this.fail);
    child.on('exit', this.fail);
    child.on('close', this.fail);
    child.stdin.on('error', this.fail);
    child.stdin.on('close', this.fail);
    child.stdout.on('error', this.fail);
    child.stdout.on('end', this.fail);
    child.stdout.on('close', this.fail);
    child.stdout.on('data', this.consume);
  }

  async probe(): Promise<boolean> {
    if (this.state === 'closed' || this.state === 'connecting' || this.pending) return false;
    this.armDeadline();
    if (this.state === 'new') {
      this.state = 'connecting';
      if (!(await this.request('attach'))) return false;
      if (!(await this.request('flags', "display-message -p '#{client_flags}'"))) return false;
    }
    return this.request('probe', `has-session -t =${this.name}`);
  }

  async write(input: TtyKey): Promise<'sent' | 'unavailable'> {
    if (this.state !== 'ready' || this.pending) return 'unavailable';
    let keys: string;
    if (input.kind === 'control') {
      keys = input.key;
    } else {
      if (input.text.includes('\0')) throw new Error('Invalid TTY input');
      if (!input.text) return 'sent';
      let encoded = '';
      for (const byte of Buffer.from(input.text)) {
        encoded += '\\' + byte.toString(8).padStart(3, '0');
      }
      keys = `-l -- "${encoded}"`;
    }
    if (!this.child.stdin.writable) {
      this.fail();
      return 'unavailable';
    }
    this.armDeadline();
    // From stdin.write onwards even a synchronous error cannot establish non-delivery.
    if (!(await this.request('write', `send-keys -t =${this.name}: ${keys}`))) {
      throw new Error('TTY key delivery was not confirmed');
    }
    return 'sent';
  }

  private armDeadline(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.fail, TTY_COMMAND_TIMEOUT_MS);
    this.timer.unref();
  }

  private request(stage: Stage, command?: string): Promise<boolean> {
    if (this.state === 'closed') return Promise.resolve(false);
    return new Promise((resolve) => {
      const pending = { stage, resolve };
      this.pending = pending;
      if (!command) return;
      try {
        this.child.stdin.write(command + '\n', (error) => {
          if (error && this.pending === pending) this.fail();
        });
      } catch {
        this.fail();
      }
    });
  }

  // Notifications can contain an arbitrarily large layout or message. Keep only the token.
  private readonly consume = (chunk: Buffer): void => {
    for (let i = 0; i < chunk.length && this.state !== 'closed'; i++) {
      if (this.skipping) {
        i = chunk.indexOf(LF, i);
        if (i < 0) return;
        this.skipping = false;
        continue;
      }
      const byte = chunk[i];
      if (byte === LF) {
        this.readLine(this.line.toString('utf8', 0, this.length));
        this.length = 0;
        continue;
      }
      if (byte === SPACE && this.length > 0 && this.line[0] === PERCENT) {
        const token = this.line.toString('utf8', 0, this.length);
        if (notification.test(token) && !/^%(begin|end|error)$/.test(token)) {
          this.readLine(token);
          this.length = 0;
          this.skipping = true;
          continue;
        }
      }
      if (this.length === this.line.length) return this.fail();
      this.line[this.length++] = byte;
    }
  };

  private readLine(line: string): void {
    const match = marker.exec(line);
    if (!match) {
      if (line.startsWith('%')) {
        if (
          this.block ||
          !notification.test(line) ||
          /^%(begin|end|error|exit|output|extended-output)$/.test(line)
        ) {
          this.fail();
        }
      } else if (!this.block || this.block.body !== undefined) {
        this.fail();
      } else if (this.block.owner) {
        this.block.body = line;
      }
      return;
    }
    const [, kind, id, flag] = match;
    // Bind at %begin so a block already in flight cannot satisfy a later request.
    if (kind === 'begin') {
      if (this.block) return this.fail();
      const expected = this.pending?.stage === 'attach' ? '0' : '1';
      this.block = { id, owner: flag === expected ? this.pending : undefined };
      return;
    }

    const block = this.block;
    if (!block || block.id !== id) return this.fail();
    this.block = undefined;
    const { owner, body } = block;
    if (!owner || owner !== this.pending) return;
    if (kind === 'error') {
      const unsupported =
        (owner.stage === 'attach' || owner.stage === 'flags') && rejectedOption.test(body ?? '');
      return this.close(unsupported ? 'unsupported' : 'transient');
    }
    if (owner.stage === 'flags') {
      const flags = body?.split(',');
      if (!CONTROL_CLIENT_FLAGS.every((flag) => flags?.includes(flag))) {
        return this.close('unsupported');
      }
    } else if (body !== undefined) {
      return this.fail();
    }
    this.pending = undefined;
    if (owner.stage === 'probe' || owner.stage === 'write') {
      clearTimeout(this.timer);
      this.state = 'ready';
      this.timer = setTimeout(this.stop, IDLE_MS);
      this.timer.unref();
    }
    owner.resolve(true);
  }

  readonly stop = (): void => this.close('closed');
  private readonly fail = (): void => this.close('transient');

  private close(reason: CloseReason): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.retire(this, reason);
    this.lifetime.removeEventListener('abort', this.stop);
    clearTimeout(this.timer);
    this.pending?.resolve(false);
    this.pending = undefined;
    this.block = undefined;
    const { child } = this;
    child.off('exit', this.fail);
    child.stdout.off('data', this.consume);
    child.stdout.off('end', this.fail);
    for (const stream of [child, child.stdin, child.stdout]) {
      stream.off('close', this.fail);
      stream.off('error', this.fail);
      stream.on('error', discardLateError);
    }
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
