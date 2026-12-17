import { spawn } from 'child_process';
import type { ChildProcessByStdio } from 'child_process';
import type { Readable, Writable } from 'stream';
import { Injectable } from '@nestjs/common';
import { guardSpawnPipes } from './child-process-pipes';
import type { PipeStdio } from './child-process-pipes';

/** The client neither sizes the window nor receives pane output. The client checks both. */
export const CONTROL_CLIENT_FLAGS = ['ignore-size', 'no-output'] as const;

export type ControlSessionName = string & { readonly __controlSessionName: unique symbol };

export function isControlSessionName(name: string): name is ControlSessionName {
  return /^[A-Za-z0-9_-]+$/.test(name);
}

export type ControlChild = ChildProcessByStdio<Writable, Readable, null>;

@Injectable()
export class TmuxControlProcess {
  attach(name: ControlSessionName): ControlChild {
    const stdio = ['pipe', 'pipe', 'ignore'] satisfies PipeStdio;
    const child = spawn(
      'tmux',
      ['-C', 'attach-session', '-E', '-f', CONTROL_CLIENT_FLAGS.join(','), '-t', `=${name}`],
      { shell: false, stdio },
    );
    if (!guardSpawnPipes(child, stdio)) {
      throw new Error('Failed to open tmux control pipes');
    }
    return child;
  }
}
