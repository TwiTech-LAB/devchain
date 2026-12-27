import { Inject, Injectable } from '@nestjs/common';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { AppError } from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import { isSyncthingMarker, isSyncthingTemp } from '../../common/constants/syncthing-markers';
import { STORAGE_SERVICE, type ProjectStorage } from '../storage/interfaces/storage.interface';
import {
  resolveAgentWorkingFolder,
  TrackWorkingFolderError,
  type WorkingFolderStorage,
} from '../storage/models/agent-working-folder';
import { mainReadOnly } from '../worktrees/main-comparison';
import { gitFailed, WorktreeGitRunner } from '../worktrees/worktree-git-runner';
import { countLines, maskCodeSecrets } from './code-secret-masker';
import { isSecretName } from './code-secret-names';
import type { CheckoutOutcome, NoContentReason } from './code-reading.outcomes';

const logger = createLogger('CodeReadingService');

export const CODE_CONTENT_MAX_BYTES = 1024 * 1024;
export const CODE_PATTERN_MAX_LENGTH = 1024;
const STAT_CONCURRENCY = 64;
// Unknown filesystem errors fail the call; these only make one path unavailable.
const UNAVAILABLE_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ELOOP',
  'ENAMETOOLONG',
]);
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface CodeFile {
  path: string;
  size: number;
}

export type CodeFileContent =
  | { outcome: 'ok'; path: string; text: string; lineCount: number; size: number; version: string }
  | { outcome: 'no_content'; path: string; reason: NoContentReason; size: number }
  | { outcome: 'unavailable'; path: string };

export type CodeFileSetResult =
  | { outcome: 'ok'; fileSet: CodeFileSet }
  | CheckoutOutcome
  | { outcome: 'invalid_pattern' };

/** A failure of a `code` call. Its message and details never hold a path or Git output. */
export class CodeReadingError extends AppError {
  constructor(message: string) {
    super(message, 'CODE_READING_FAILED', 500);
  }
}

function isUnavailable(error: unknown): boolean {
  return UNAVAILABLE_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

function hasUnsafeText(path: string): boolean {
  return (
    path.startsWith('/') ||
    path.includes('\0') ||
    path.includes('\ufffd') ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

function hasExcludedSegment(path: string): boolean {
  return path
    .split('/')
    .some(
      (segment) =>
        isSecretName(segment) ||
        isSyncthingMarker(segment) ||
        isSyncthingTemp(segment) ||
        segment.includes('.sync-conflict-'),
    );
}

/** True when a caller pattern may go to Git after `:(glob)`. */
function validPattern(pattern: string | undefined): boolean {
  if (pattern === undefined) return true;
  return (
    pattern !== '' &&
    pattern.length <= CODE_PATTERN_MAX_LENGTH &&
    !/[\x00-\x1f\x7f]/.test(pattern) &&
    !pattern.startsWith('/') &&
    !pattern.startsWith(':') &&
    !pattern.split('/').includes('..')
  );
}

async function mapLimited<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, items.length) }, worker));
  return results;
}

/**
 * The files of one project checkout that a `code` operation may list, match, count
 * or serve, resolved once for one call. Nothing outside it is reachable through it.
 */
export class CodeFileSet {
  readonly #root: string;
  readonly #paths: ReadonlySet<string>;

  constructor(
    root: string,
    readonly files: readonly CodeFile[],
  ) {
    this.#root = root;
    this.#paths = new Set(files.map((file) => file.path));
  }

  has(path: string): boolean {
    return this.#paths.has(path);
  }

  /** The folders that hold at least one file of the set, sorted. */
  directories(): string[] {
    const folders = new Set<string>();
    for (const { path } of this.files) {
      for (let end = path.indexOf('/'); end > 0; end = path.indexOf('/', end + 1)) {
        folders.add(path.slice(0, end));
      }
    }
    return [...folders].sort(comparePaths);
  }

  /** The masked text of a file of the set, or why it has none. */
  async read(path: string): Promise<CodeFileContent> {
    if (!this.has(path)) return { outcome: 'unavailable', path };
    let handle;
    try {
      handle = await open(join(this.#root, path), OPEN_FLAGS);
    } catch (error) {
      if (isUnavailable(error) || (error as NodeJS.ErrnoException).code === 'ENXIO') {
        return { outcome: 'unavailable', path };
      }
      throw new CodeReadingError('A project file could not be read.');
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return { outcome: 'unavailable', path };
      if (info.size > CODE_CONTENT_MAX_BYTES) {
        return { outcome: 'no_content', path, reason: 'too_large', size: info.size };
      }
      // One byte past the cap shows a file that grew after fstat. Only the bytes read are used,
      // so the buffer needs no zeroing.
      const buffer = Buffer.allocUnsafe(CODE_CONTENT_MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > CODE_CONTENT_MAX_BYTES) {
        return { outcome: 'no_content', path, reason: 'too_large', size: length };
      }
      const bytes = buffer.subarray(0, length);
      if (bytes.includes(0)) return { outcome: 'no_content', path, reason: 'binary', size: length };
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return { outcome: 'no_content', path, reason: 'binary', size: length };
      }
      const text = maskCodeSecrets(decoded);
      return {
        outcome: 'ok',
        path,
        text,
        lineCount: countLines(text),
        size: length,
        version: createHash('sha256').update(text).digest('hex').slice(0, 16),
      };
    } catch (error) {
      if (error instanceof CodeReadingError) throw error;
      if (isUnavailable(error)) return { outcome: 'unavailable', path };
      throw new CodeReadingError('A project file could not be read.');
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The single gate of the `code` operations: canonical root, Git inventory, filter,
 * then (in `CodeFileSet.read`) open, fstat, decode and mask.
 */
@Injectable()
export class CodeReadingService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: ProjectStorage & WorkingFolderStorage,
    private readonly git: WorktreeGitRunner,
  ) {}

  /**
   * The file set of the project's Main checkout (`trackId` null) or of a track
   * checkout. `pattern` limits the inventory to one Git glob pathspec.
   */
  async open(
    projectId: string,
    trackId: string | null | undefined,
    options: { pattern?: string } = {},
  ): Promise<CodeFileSetResult> {
    if (!validPattern(options.pattern)) return { outcome: 'invalid_pattern' };
    const root = await this.resolveRoot(projectId, trackId);
    if (root.outcome !== 'ok') return root;
    const files = await this.collect(root.path, await this.inventory(root.path, options.pattern));
    return { outcome: 'ok', fileSet: new CodeFileSet(root.path, files) };
  }

  private async resolveRoot(
    projectId: string,
    trackId: string | null | undefined,
  ): Promise<{ outcome: 'ok'; path: string } | CheckoutOutcome> {
    const project = await this.storage.getProject(projectId);
    let folder: string;
    try {
      folder = await resolveAgentWorkingFolder(this.storage, project, trackId);
    } catch (error) {
      if (error instanceof TrackWorkingFolderError) return { outcome: 'track_unavailable' };
      throw error;
    }
    const path = await realpath(folder).catch(() => null);
    const marker = path ? await lstat(join(path, '.git')).catch(() => null) : null;
    // Main owns its `.git` folder; a track checkout has the `.git` file that resolve verified.
    const repository = trackId == null ? marker?.isDirectory() : marker?.isFile();
    return path && repository ? { outcome: 'ok', path } : { outcome: 'not_a_git_repository' };
  }

  private async inventory(root: string, pattern: string | undefined): Promise<string[]> {
    const result = await this.git.run(
      root,
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        ...(pattern === undefined ? [] : ['--', `:(glob)${pattern}`]),
      ],
      // The ceiling keeps Git from using a repository above the checked root.
      { env: { ...mainReadOnly.env, GIT_CEILING_DIRECTORIES: dirname(root) } },
    );
    if (gitFailed(result)) {
      logger.warn(
        { exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated },
        'Git could not list the project files',
      );
      throw new CodeReadingError('Git could not list the project files.');
    }
    // A conflicted path appears once for each stage.
    return [...new Set(result.stdout.split('\0'))].filter((path) => path !== '');
  }

  private async collect(root: string, paths: readonly string[]): Promise<CodeFile[]> {
    const stats = new Map<string, Promise<Stats | null>>();
    const stat = (path: string): Promise<Stats | null> => {
      let found = stats.get(path);
      if (!found) {
        found = lstat(join(root, path)).catch((error: unknown) => {
          if (isUnavailable(error)) return null;
          throw new CodeReadingError('The project files could not be checked.');
        });
        stats.set(path, found);
      }
      return found;
    };
    const candidates = paths.filter(
      (path) => !hasUnsafeText(path) && !hasExcludedSegment(path) && maskCodeSecrets(path) === path,
    );
    const checked = await mapLimited(candidates, async (path): Promise<CodeFile | null> => {
      for (let end = path.indexOf('/'); end > 0; end = path.indexOf('/', end + 1)) {
        if (!(await stat(path.slice(0, end)))?.isDirectory()) return null;
      }
      const file = await stat(path);
      return file?.isFile() ? { path, size: file.size } : null;
    });
    return checked
      .filter((file): file is CodeFile => file !== null)
      .sort((a, b) => comparePaths(a.path, b.path));
  }
}
