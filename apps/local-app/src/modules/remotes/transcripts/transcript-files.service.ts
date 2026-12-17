import { Inject, Injectable } from '@nestjs/common';
import { ValidationError, ConflictError } from '../../../common/errors/error-types';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { addAbortSignal, Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { eq } from 'drizzle-orm';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { isWorktreeName, managedWorktreePath } from '../../worktrees/worktree-path';
import { sessions, agents, projects, tracks } from '../../storage/db/schema';
import {
  encodeClaudeProjectPath,
  readClaudeToolResultPaths,
} from '../../session-reader/adapters/claude-session-reader.adapter';
import {
  codexRolloutSessionId,
  readCodexRolloutHeader,
  type CodexRolloutHeader,
} from '../../session-reader/adapters/codex-session-reader.adapter';
import {
  TranscriptPathValidator,
  isWithin,
} from '../../session-reader/services/transcript-path-validator.service';
import {
  DEVIN_SESSION_STORES_DIR,
  DEVIN_STORE_SESSIONS_DIR,
} from '../../../common/devin-transcript-paths';
import {
  CLAUDE_COMPANION_FILE,
  CLAUDE_COMPANION_FOLDERS,
  DEVIN_EXPORT_REF,
  DEVIN_SESSION_FILES,
  DEVIN_SESSION_REF,
  HASHED_TRANSCRIPT_PROVIDERS,
  TranscriptFileSchema,
  TranscriptRefSchema,
  TRANSCRIPT_MAX_BYTES,
  type TranscriptFile,
  type TranscriptRef,
  type TranscriptListing,
} from './transcript-transfer.dto';

type TranscriptFileEntry = TranscriptListing['files'][number];

@Injectable()
export class TranscriptFilesService {
  private readonly writing = new Set<string>();

  constructor(
    private readonly validator: TranscriptPathValidator,
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
  ) {}

  async projectRefs(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ refs: TranscriptRef[]; skipped: number; listing: TranscriptListing }> {
    const { refs, skipped } = this.recordedProjectRefs(projectId);
    const { entries, missing } = await this.recordedFiles(refs);
    const dependencies = await this.addDependencies(entries, projectId, signal);
    return {
      refs: [...refs, ...dependencies.refs],
      skipped: skipped + dependencies.skipped,
      listing: { files: this.sortedEntries(entries), missing },
    };
  }

  /**
   * The project's recorded transcripts, and for Devin the session folder in the
   * project's store. A record whose path lies outside the provider root or has an
   * unexpected name is counted in `skipped`, not thrown: one such row must not
   * block every Connect and Disconnect of the project.
   */
  recordedProjectRefs(projectId: string): { refs: TranscriptRef[]; skipped: number } {
    let skipped = 0;
    const refs = new Map<string, TranscriptRef>();
    const add = (ref: unknown): void => {
      const parsed = TranscriptRefSchema.safeParse(ref);
      if (!parsed.success) {
        skipped++;
        return;
      }
      refs.set(`${parsed.data.provider}:${parsed.data.path}`, parsed.data);
    };
    const rows = this.db
      .select({
        path: sessions.transcriptPath,
        provider: sessions.providerNameAtLaunch,
        providerSessionId: sessions.providerSessionId,
      })
      .from(sessions)
      .innerJoin(agents, eq(sessions.agentId, agents.id))
      .where(eq(agents.projectId, projectId))
      .all();
    for (const row of rows) {
      const provider = row.provider;
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'devin') continue;
      if (row.path) {
        try {
          const absolute = this.validator.validateShape(row.path, provider);
          const path = relative(this.validator.root(provider), absolute);
          if (
            (provider === 'devin' && !DEVIN_EXPORT_REF.test(path)) ||
            (provider === 'claude' && CLAUDE_COMPANION_FILE.test(path))
          )
            skipped++;
          else add({ provider, path: provider === 'claude' ? path.replace(/\.jsonl$/, '') : path });
        } catch {
          skipped++;
        }
      }
      if (provider === 'devin' && row.providerSessionId)
        add({
          provider,
          path: `${DEVIN_SESSION_STORES_DIR}/${projectId}/${DEVIN_STORE_SESSIONS_DIR}/${row.providerSessionId}`,
        });
    }
    return { refs: [...refs.values()], skipped };
  }

  path(file: TranscriptFile): string {
    TranscriptFileSchema.parse(file);
    return this.validator.validateShape(
      join(this.validator.root(file.provider), file.path),
      file.provider,
    );
  }

  async list(refs: TranscriptRef[], dependencyProjectId?: string): Promise<TranscriptListing> {
    const { entries, missing } = await this.recordedFiles(refs);
    const skipped =
      dependencyProjectId === undefined
        ? undefined
        : (await this.addDependencies(entries, dependencyProjectId)).skipped;
    return {
      files: this.sortedEntries(entries),
      missing,
      ...(skipped !== undefined && { skipped }),
    };
  }

  async listFiles(files: TranscriptFile[]): Promise<TranscriptFileEntry[]> {
    const entries = new Map<string, TranscriptFileEntry>();
    for (const file of files) await this.addFile(entries, file);
    return this.sortedEntries(entries);
  }

  private async recordedFiles(
    refs: TranscriptRef[],
  ): Promise<{ entries: Map<string, TranscriptFileEntry>; missing: number }> {
    const files = new Map<string, TranscriptFileEntry>();
    let missing = 0;
    for (const ref of refs) {
      TranscriptRefSchema.parse(ref);
      if (ref.provider === 'devin' && DEVIN_SESSION_REF.test(ref.path)) {
        let found = false;
        for (const name of DEVIN_SESSION_FILES)
          if (await this.addFile(files, { provider: 'devin', path: `${ref.path}/${name}` }))
            found = true;
        if (!found) missing++;
        continue;
      }
      const claudeSession = ref.provider === 'claude' && !CLAUDE_COMPANION_FILE.test(ref.path);
      const main: TranscriptFile = {
        provider: ref.provider,
        path: ref.path + (claudeSession ? '.jsonl' : ''),
      };
      if (!(await this.addFile(files, main))) missing++;
      if (!claudeSession) continue;
      for (const folder of CLAUDE_COMPANION_FOLDERS) {
        const dir = join(this.validator.root('claude'), ref.path, folder);
        if (!(await this.regularAncestors(dir, this.validator.root('claude')))) continue;
        let names: string[];
        try {
          if (!(await lstat(dir)).isDirectory()) continue;
          const actual = await realpath(dir);
          if (!isWithin(this.validator.root('claude'), actual)) continue;
          names = await readdir(dir);
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        for (const name of names) {
          const file = TranscriptFileSchema.safeParse({
            provider: 'claude',
            path: `${ref.path}/${folder}/${name}`,
          });
          if (file.success) await this.addFile(files, file.data);
        }
      }
    }
    return { entries: files, missing };
  }

  private sortedEntries(files: Map<string, TranscriptFileEntry>): TranscriptFileEntry[] {
    return [...files.values()].sort((a, b) => a.file.path.localeCompare(b.file.path));
  }

  private async addDependencies(
    entries: Map<string, TranscriptFileEntry>,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ refs: TranscriptRef[]; skipped: number }> {
    const refs: TranscriptRef[] = [];
    const attempted = new Set<string>();
    const roots = await this.projectWorkspacePaths(projectId);
    const claudeWorkspaces = new Set([...roots].map(encodeClaudeProjectPath));
    const codexHeaders = new Map<string, CodexRolloutHeader | undefined>();
    let skipped = 0;
    let rollouts: Map<string, string | null> | undefined;
    const readHeader = async (file: TranscriptFile): Promise<CodexRolloutHeader | undefined> => {
      if (codexHeaders.has(file.path)) return codexHeaders.get(file.path);
      codexHeaders.set(file.path, undefined);
      const { stream } = await this.read(file);
      try {
        if (signal) addAbortSignal(signal, stream);
        const header = await readCodexRolloutHeader(stream);
        codexHeaders.set(file.path, header);
        return header;
      } finally {
        stream.destroy();
      }
    };
    const add = async (
      key: string,
      resolveFile: () => TranscriptFile | undefined | Promise<TranscriptFile | undefined>,
    ): Promise<void> => {
      if (attempted.has(key)) return;
      attempted.add(key);
      try {
        const file = await resolveFile();
        if (file) {
          if (entries.has(fileKey(file))) return;
          if (await this.addFile(entries, file, TRANSCRIPT_MAX_BYTES)) {
            refs.push(file);
            return;
          }
        }
      } catch {
        signal?.throwIfAborted();
        // An unavailable dependency must not prevent the other files from moving.
      }
      skipped++;
    };

    // Deleting a parent clears the row link. The file map also visits each
    // newly found ancestor once, including when several branches share it.
    for (const { file } of entries.values()) {
      signal?.throwIfAborted();
      if (file.provider === 'devin' || file.path.includes('/tool-results/')) continue;
      let stream: Readable | undefined;
      try {
        if (file.provider === 'claude') {
          const workspace = file.path.split('/', 1)[0];
          ({ stream } = await this.read(file));
          if (signal) addAbortSignal(signal, stream);
          for await (const absolute of readClaudeToolResultPaths(stream)) {
            await add(`claude:${workspace}:${absolute}`, () =>
              claudeWorkspaces.has(workspace)
                ? this.claudeDependency(absolute, claudeWorkspaces)
                : undefined,
            );
          }
        } else {
          const header = await readHeader(file);
          const threadId = header?.historyBaseId;
          if (threadId === undefined) continue;
          if (!threadId || !isProjectWorkspace(header?.workspacePath, roots)) {
            skipped++;
            continue;
          }
          rollouts ??= await this.indexCodexRollouts(signal);
          const path = rollouts.get(threadId);
          await add(`codex:${threadId}`, async () => {
            if (!path) return undefined;
            const candidate: TranscriptFile = { provider: 'codex', path };
            const source = await readHeader(candidate);
            if (
              source?.providerSessionId === threadId &&
              isProjectWorkspace(source.workspacePath, roots)
            )
              return candidate;
          });
        }
      } catch {
        signal?.throwIfAborted();
        skipped++;
      } finally {
        stream?.destroy();
      }
    }
    return { refs, skipped };
  }

  private async projectWorkspacePaths(projectId: string): Promise<Set<string>> {
    const project = this.db
      .select({ rootPath: projects.rootPath })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (!project || !isAbsolute(project.rootPath)) return new Set();
    const root = resolve(project.rootPath);
    const paths = new Set([root, await realpath(root).catch(() => root)]);
    // The host may have released its checkouts before it lists transcript dependencies.
    for (const { slug } of this.db
      .select({ slug: tracks.slug })
      .from(tracks)
      .where(eq(tracks.projectId, projectId))
      .all()) {
      if (isWorktreeName(slug)) paths.add(managedWorktreePath(projectId, slug));
    }
    return paths;
  }

  private claudeDependency(
    absolute: string,
    workspaces: ReadonlySet<string>,
  ): TranscriptFile | undefined {
    if (!isAbsolute(absolute)) return undefined;
    const path = relative(
      this.validator.root('claude'),
      this.validator.validateShape(absolute, 'claude'),
    );
    if (CLAUDE_COMPANION_FILE.test(path) && workspaces.has(path.split('/', 1)[0]))
      return { provider: 'claude', path };
  }

  private async indexCodexRollouts(signal?: AbortSignal): Promise<Map<string, string | null>> {
    const root = this.validator.root('codex');
    const rollouts = new Map<string, string | null>();
    if (!(await this.regularAncestors(root, root))) return rollouts;
    const scan = async (folder: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      const children = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        const path = join(folder, child.name);
        if (depth < 3) {
          const namePattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
          if (child.isDirectory() && namePattern.test(child.name)) await scan(path, depth + 1);
        } else if (
          child.isFile() &&
          child.name.startsWith('rollout-') &&
          child.name.endsWith('.jsonl')
        ) {
          const id = codexRolloutSessionId(child.name)?.toLowerCase();
          if (id) rollouts.set(id, rollouts.has(id) ? null : path);
        }
      }
    };
    await scan('', 0);
    return rollouts;
  }

  private async addFile(
    files: Map<string, TranscriptFileEntry>,
    file: TranscriptFile,
    maxSize = Infinity,
  ): Promise<boolean> {
    const key = fileKey(file);
    if (files.has(key)) return true;
    const path = this.path(file);
    if (!(await this.regularAncestors(path, this.validator.root(file.provider)))) return false;
    let stat;
    try {
      stat = await lstat(path);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (!stat.isFile() || stat.size > maxSize) return false;
    await this.validator.validateForRead(path, file.provider);
    files.set(key, {
      file,
      size: stat.size,
      ...(HASHED_TRANSCRIPT_PROVIDERS.has(file.provider) && { sha256: await this.sha256(file) }),
    });
    return true;
  }

  private async sha256(file: TranscriptFile): Promise<string> {
    const { stream } = await this.read(file);
    const hash = createHash('sha256');
    for await (const chunk of stream) hash.update(chunk as Buffer);
    return hash.digest('hex');
  }

  async read(file: TranscriptFile): Promise<{ stream: Readable; size: number }> {
    const path = this.path(file);
    if (!(await this.regularAncestors(path, this.validator.root(file.provider))))
      throw new ValidationError('Transcript contains a symlink or is missing');
    await this.validator.validateForRead(path, file.provider);
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new ValidationError('Transcript is not a regular file');
      return { stream: handle.createReadStream(), size: stat.size };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async write(
    file: TranscriptFile,
    body: Readable,
    size: number,
    signal?: AbortSignal,
  ): Promise<void> {
    assertTranscriptSize(size);
    const target = this.path(file);
    if (this.writing.has(target))
      throw new ConflictError('Transcript transfer already in progress');
    this.writing.add(target);
    // Network streams can fail while the destination directories are being prepared.
    const earlyError = () => undefined;
    body.on('error', earlyError);
    const part = join(
      dirname(target),
      `.${createHash('sha256').update(basename(target)).digest('hex')}.part`,
    );
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let ownsPart = false;
    try {
      await this.prepareTarget(target, this.validator.root(file.provider));
      // A crash may leave a part file. Recreate it so hard links cannot overwrite another file.
      await unlink(part).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      handle = await open(
        part,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      ownsPart = true;
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          callback(
            bytes > size ? new ValidationError('Transcript exceeds Content-Length') : null,
            chunk,
          );
        },
      });
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          void handle!.writeFile(chunk).then(() => callback(), callback);
        },
      });
      await pipeline(body, counter, output, { signal });
      if (bytes !== size) throw new ValidationError('Transcript shorter than Content-Length');
      signal?.throwIfAborted();
      await handle.sync();
      await handle.close();
      handle = undefined;
      signal?.throwIfAborted();
      await this.prepareTarget(target, this.validator.root(file.provider));
      signal?.throwIfAborted();
      await rename(part, target);
    } finally {
      try {
        try {
          await handle?.close();
        } finally {
          if (ownsPart)
            await unlink(part).catch((error: unknown) => {
              if (!isMissing(error)) throw error;
            });
        }
      } finally {
        this.writing.delete(target);
        body.off('error', earlyError);
      }
    }
  }

  private async prepareTarget(target: string, root: string): Promise<void> {
    let ancestor = dirname(target);
    while (true) {
      try {
        const actual = await realpath(ancestor);
        // Missing provider roots may be created beneath their real, non-symlink parent.
        if (isWithin(root, ancestor)) {
          if (!isWithin(root, actual))
            throw new ValidationError('Transcript ancestor escapes provider root');
        } else if (actual !== ancestor)
          throw new ValidationError('Transcript root ancestor is a symlink');
        break;
      } catch (error) {
        if (!isMissing(error)) throw error;
        ancestor = dirname(ancestor);
      }
    }
    if (!(await this.regularAncestors(target, root, true)))
      throw new ValidationError('Transcript path contains a symlink or non-regular file');
    await mkdir(dirname(target), { recursive: true });
  }

  private async regularAncestors(
    target: string,
    root: string,
    allowMissing = false,
  ): Promise<boolean> {
    let current = root;
    for (const segment of ['', ...relative(current, target).split(sep)]) {
      current = segment ? join(current, segment) : current;
      try {
        const stat = await lstat(current);
        if (
          stat.isSymbolicLink() ||
          (current !== target && !stat.isDirectory()) ||
          (current === target && !stat.isDirectory() && !stat.isFile())
        )
          return false;
      } catch (error) {
        if (isMissing(error)) return allowMissing;
        throw error;
      }
    }
    if (allowMissing) {
      try {
        if (!(await lstat(target)).isFile()) return false;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return true;
  }
}

/** Two listing entries are the same file when this key is equal. */
export function fileKey(file: TranscriptFile): string {
  return `${file.provider}:${file.path}`;
}

function isProjectWorkspace(path: string | undefined, roots: ReadonlySet<string>): boolean {
  return path !== undefined && isAbsolute(path) && roots.has(resolve(path));
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function assertTranscriptSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > TRANSCRIPT_MAX_BYTES)
    throw new ValidationError('Content-Length must be between 0 and 1 GiB');
}
