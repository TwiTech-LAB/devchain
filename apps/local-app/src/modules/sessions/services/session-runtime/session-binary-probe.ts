import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createLogger } from '../../../../common/logging/logger';
import { resolveExecutableEntry } from '../../../providers/services/provider-cli-version-probe.service';
import { CONTROL_CHAR_RE } from '../../../terminal/services/process-executor/process-executor.port';
import type { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { LAUNCH_SCRIPT_SHELL } from '../provider-runtime-preparation/launch-script';

const logger = createLogger('SessionBinaryProbe');
const RESULT_TIMEOUT_MS = 15_000;
const RESULT_POLL_MS = 50;
const LOOKUP_SCRIPT = [
  '#!/bin/sh',
  'entry=$(command -v -- "$1" 2>/dev/null)',
  'status=$?',
  'printf "%s\\000%s\\000%s" "$status" "$entry" "$PATH" > "$2.tmp" && /bin/mv "$2.tmp" "$2"',
  '',
].join('\n');

type ProbeResult =
  | { status: 'available'; entry: string; path?: string }
  | { status: 'unavailable' | 'timedOut' };

export async function probePaneBinary(
  terminalIO: Pick<
    TerminalIOService,
    'createEmptySession' | 'typeCommand' | 'destroyExpectedSession'
  >,
  binaryName: string,
  cwd: string,
): Promise<ProbeResult> {
  const target = { name: 'devchain-probe-' + randomUUID() };
  const directory = await mkdtemp(join(tmpdir(), 'devchain-probe-'));
  const scriptPath = join(directory, 'lookup.sh');
  const resultPath = join(directory, 'result');
  try {
    await writeFile(scriptPath, LOOKUP_SCRIPT, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await terminalIO.createEmptySession(target.name, { cwd });
    // Let the pane shell set PATH, then use the non-interactive shell's lookup, as at launch.
    await terminalIO.typeCommand(target, [LAUNCH_SCRIPT_SHELL, scriptPath, binaryName, resultPath]);
    const result = await waitForResult(resultPath);
    if (result === undefined) return { status: 'timedOut' };
    const [status, entry, path, extra] = result.split('\0');
    if (
      status === '0' &&
      entry !== undefined &&
      path !== undefined &&
      extra === undefined &&
      isAbsolute(entry)
    ) {
      const executable = await resolveExecutableEntry(entry, undefined, cwd);
      if (executable) {
        return {
          status: 'available',
          entry: executable,
          ...(path && !CONTROL_CHAR_RE.test(path) && { path }),
        };
      }
    }
    return { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  } finally {
    try {
      const destroyed = await terminalIO.destroyExpectedSession(target, {
        onUnknownError: 'retire',
      });
      if (destroyed.outcome === 'unknown-error')
        logger.warn('Failed to destroy provider binary probe pane');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function waitForResult(path: string): Promise<string | undefined> {
  const deadline = performance.now() + RESULT_TIMEOUT_MS;
  while (performance.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await setTimeout(Math.min(remaining, RESULT_POLL_MS));
  }
}
