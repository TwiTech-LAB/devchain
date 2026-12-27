import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, mkdtempDisposable, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { opencodeQuestionPlugin } from '../../../providers/adapters/opencode-question-plugin';

export function questionPluginPath(dataRoot: string, content = opencodeQuestionPlugin) {
  const hash = createHash('sha256').update(content).digest('hex');
  return resolve(dataRoot, 'opencode-question-' + hash);
}

const publishing = new Map<string, Promise<void>>();

export function writeQuestionPlugin(directory: string, content = opencodeQuestionPlugin) {
  const pending = publishing.get(directory);
  if (pending) return pending;
  const task = publish(directory, content).finally(() => publishing.delete(directory));
  publishing.set(directory, task);
  return task;
}

async function publish(directory: string, content: string) {
  const file = join(directory, 'index.js');
  const current = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (current === content) return;
  if (current !== null) throw new Error('Unexpected OpenCode plugin content');
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  // Node 24.0–24.3 can stage the directory but lack automatic cleanup on failure.
  const prefix = directory + '.tmp-';
  const disposable = await mkdtempDisposable?.(prefix);
  const staging = disposable?.path ?? (await mkdtemp(prefix));
  try {
    await writeFile(join(staging, 'index.js'), content, { mode: 0o600, flag: 'wx' });
    await rename(staging, directory);
  } catch (error) {
    await disposable?.remove();
    // Another DevChain process may have published the same directory first.
    if ((await readFile(file, 'utf8')) !== content) throw error;
  }
}
