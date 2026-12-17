import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ValidationError } from '../../../common/errors/error-types';
import { stripPositionalPrompt, stripPromptFlags } from './fork-profile-options';
import type {
  SessionForkCapability,
  PrepareSessionForkLaunchInput,
} from './capabilities/session-fork.capability';

/** Resolve before creating provider files. A symlink back to Main is not a separate checkout. */
export async function forkDestination(
  { projectPath, destinationPath, profileOptionArgs }: PrepareSessionForkLaunchInput,
  conflictingOptions: RegExp,
): Promise<string | undefined> {
  if (destinationPath === undefined) return undefined;
  if (beforePrompt(profileOptionArgs).some((arg) => conflictingOptions.test(arg))) {
    throw new ValidationError('Provider profile overrides the fork destination or session.');
  }
  if (isAbsolute(destinationPath) && isAbsolute(projectPath)) {
    const [source, target] = await Promise.all([
      realpath(projectPath),
      realpath(destinationPath),
    ]).catch(() => []);
    if (source && target && source !== target && (await stat(target)).isDirectory()) return target;
  }
  throw new ValidationError('Fork destination must be a separate, accessible checkout directory.');
}

export function beforePrompt(args: string[]): string[] {
  const separator = args.indexOf('--');
  return separator === -1 ? args : args.slice(0, separator);
}

export function assertTrackOptions(
  adapter: SessionForkCapability,
  args: string[],
  managed = false,
): void {
  const options = beforePrompt(args);
  // A prepared fork reuses native argv. Its managed prefix cannot select a folder
  // or end option parsing before the pinned directory.
  if (managed && args.some((arg) => arg === '--' || /^(?:--cd(?:=|$)|-[hsv]*C)/.test(arg))) {
    throw new ValidationError('Managed provider options cannot redirect the track checkout.');
  }
  if (
    options.some(
      (arg, i) =>
        /^(?:--cd|-[hsv]*C)$/.test(arg) && (!options[i + 1] || options[i + 1].startsWith('-')),
    )
  ) {
    throw new ValidationError('A track checkout override is missing its directory.');
  }
  const conflicts = adapter.trackForkConflicts;
  if (
    !conflicts ||
    options.some((arg) => conflicts.test(arg)) ||
    // Even a trailing separator can turn the appended --standalone into a directory.
    (adapter.trackPathOptions?.afterSeparator === 'directory' && args.includes('--')) ||
    (adapter.trackPathOptions &&
      stripPositionalPrompt(options, adapter.trackPathOptions).length !== options.length)
  ) {
    throw new ValidationError('Provider options override the track checkout or session.', {
      code: 'TRACK_FORK_UNSUPPORTED',
    });
  }
}

export const COPILOT_SHORT_FLAGS = {
  boolean: ['h', 's', 'v'],
  takesValue: ['C', 'i', 'n', 'p', 'r'],
} as const;

export function pinTrackCheckout(
  args: string[],
  checkout: string | undefined,
  flag: '--cd' | '-C',
): string[] {
  if (!checkout) return args;
  const codex = flag === '--cd';
  const rest = stripPromptFlags(args, {
    valueFlags: codex ? ['--cd', '-C'] : ['-C'],
    shortFlags: codex ? { boolean: [], takesValue: ['C'] } : COPILOT_SHORT_FLAGS,
  });
  return [flag, checkout, ...rest];
}
