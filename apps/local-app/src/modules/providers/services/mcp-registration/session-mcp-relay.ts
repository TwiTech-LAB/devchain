import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { findDevchainCli } from '../../../../common/devchain-cli-launcher';
import { trackMcpUnavailable } from '../../adapters/track-mcp';
import type { McpServerEntry } from '../../adapters/provider-adapter.interface';

const file = 'session-mcp-relay.js';
const installedPath = () => join(homedir(), '.devchain', 'mcp', file);

async function source(): Promise<string> {
  const cli = findDevchainCli();
  if (!cli) throw trackMcpUnavailable('The DevChain MCP relay could not be located.');
  return readFile(join(dirname(cli), 'lib', file), 'utf8');
}

function isManagedRelay(entry: unknown): entry is { args: unknown[] } {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'args' in entry &&
    Array.isArray(entry.args) &&
    entry.args[0] === installedPath()
  );
}

export function shouldUseSessionRelay(entry: unknown, required = false): boolean {
  return required || isManagedRelay(entry);
}

function relayConfig(endpoint: string) {
  return { command: process.execPath, args: [installedPath(), endpoint] };
}

export async function installRelay(endpoint: string) {
  const code = await source();
  const path = installedPath();
  if ((await readFile(path, 'utf8').catch(() => null)) !== code) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = path + '.' + randomUUID();
    try {
      await writeFile(temp, code, { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }
  return relayConfig(endpoint);
}

// A required or previously managed relay must never fall back to a plain HTTP entry.
export async function listWithSessionRelay(
  entries: McpServerEntry[],
  entry: unknown,
  required?: boolean,
): Promise<McpServerEntry[]> {
  if (!shouldUseSessionRelay(entry, required)) return entries;
  const result = entries.filter((item) => item.alias !== 'devchain');
  const relay = await readRelay(entry);
  if (relay) result.push(relay);
  return result;
}

async function readRelay(entry: unknown): Promise<McpServerEntry | null> {
  if (!isManagedRelay(entry)) return null;
  const endpoint: unknown = entry.args[1];
  if (typeof endpoint !== 'string' || !isDeepStrictEqual(entry, relayConfig(endpoint))) return null;
  const installed = await readFile(installedPath(), 'utf8').catch(() => null);
  if (!installed || installed !== (await source())) return null;
  return { alias: 'devchain', endpoint, transport: 'stdio' };
}
