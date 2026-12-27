import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Runs Git in `cwd` with a fixed identity, without signing and without hooks. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Reader',
      '-c',
      'user.email=reader@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${join(cwd, '.no-hooks')}`,
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

export function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/**
 * Real temporary folders and Git repositories for one spec file. `remove` deletes
 * every folder that `tempDir` and `repository` made.
 */
export function temporaryRepositories(prefix: string) {
  const created: string[] = [];
  const tempDir = (name: string = prefix): string => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), name)));
    created.push(path);
    return path;
  };
  /** A repository on `main`; `files` are written and committed when there are any. */
  const repository = (files: Record<string, string> = {}): string => {
    const root = tempDir();
    git(root, 'init', '-q', '-b', 'main');
    for (const [path, content] of Object.entries(files)) write(root, path, content);
    if (Object.keys(files).length) {
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'base');
    }
    return root;
  };
  const remove = (): void => {
    for (const path of created) rmSync(path, { recursive: true, force: true });
  };
  return { tempDir, repository, remove };
}
