#!/usr/bin/env node
import {
  base64UrlToBytes,
  OPERATOR_HELPER_NAME,
  parseOperatorHelperOffer,
} from '@devchain/shared';
import { arch, hostname, platform, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { argv, env, execPath, stdin, stderr, stdout } from 'node:process';
import { createInterface } from 'node:readline';
import { HTTP_TOKEN_VARIABLE, parseHttpToken, parsePort, serveHttp } from './http.js';
import { enrollProfile, loadProfile, profileRoot } from './profile.js';
import { SealedClient } from './sealed-client.js';
import { serve } from './stdio.js';

const usage = `Usage
  ${OPERATOR_HELPER_NAME} enroll
  ${OPERATOR_HELPER_NAME} serve [--instance <instanceId>]
  ${OPERATOR_HELPER_NAME} serve-http --instance <instanceId> --port <port>
  ${OPERATOR_HELPER_NAME} status [--instance <instanceId>]

enroll      Reads the setup offer from DEVCHAIN_HELPER_OFFER or stdin.
serve       Serves MCP over stdio. The MCP client starts this command.
serve-http  Serves MCP at http://127.0.0.1:<port>/mcp until you stop it.
            Set ${HTTP_TOKEN_VARIABLE} to 64 hex characters (32 random bytes).
            Clients send the header Authorization: Bearer <token>.
status      Prints the approval state of the profile.

Warning: an approved helper can read and change every project on Home and its VMs.
`;

const access = [
  'Warning: after approval, this helper can read and change every project on Home and its VMs.',
  'Existing Operator MCP restrictions still apply. Any process of this OS user can use it.',
].join('\n');

async function readOffer(): Promise<string> {
  if (env.DEVCHAIN_HELPER_OFFER !== undefined) return env.DEVCHAIN_HELPER_OFFER.trim();
  const lines = createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    return first.done ? '' : first.value.trim();
  } finally {
    lines.close();
    stdin.pause();
  }
}

function registration(instanceId: string): string {
  const programPath = resolve(argv[1] ?? OPERATOR_HELPER_NAME);
  const launcher =
    programPath === join(profileRoot, 'lib', 'helper.mjs')
      ? join(profileRoot, 'bin', OPERATOR_HELPER_NAME)
      : programPath;
  const windows = process.platform === 'win32';
  const command = windows ? execPath : launcher;
  const prefix = windows ? [launcher] : [];
  const args = [...prefix, 'serve', '--instance', instanceId];
  const quote = (part: string) =>
    windows ? `'${part.replaceAll("'", "''")}'` : `'${part.replaceAll("'", "'\\''")}'`;
  const shell = (parts: string[]) => [command, ...parts].map(quote).join(' ');
  const invocation = shell(args);
  const httpInvocation = shell([
    ...prefix,
    'serve-http',
    '--instance',
    instanceId,
    '--port',
    'PORT',
  ]);
  const cursor = { mcpServers: { [OPERATOR_HELPER_NAME]: { command, args } } };
  return [
    access,
    '',
    'Same-host HTTP (optional, for an MCP client on this computer)',
    'Run these commands in one shell. The first command prints nothing:',
    `export ${HTTP_TOKEN_VARIABLE}="$(head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \\n')"`,
    `${httpInvocation} &`,
    'Replace PORT with a free port. Wait for the ready message.',
    'Then start the MCP client from the same shell, so that it gets the token.',
    'URL http://127.0.0.1:PORT/mcp',
    `Header Authorization: Bearer \${${HTTP_TOKEN_VARIABLE}}`,
    'In the client entry, use an environment reference for the token, not the value.',
    'To stop, exit the client. Then run fg and press Ctrl+C.',
    '',
    'Claude Code',
    `claude mcp add --transport stdio ${OPERATOR_HELPER_NAME} -- ${invocation}`,
    '',
    'Codex',
    `codex mcp add ${OPERATOR_HELPER_NAME} -- ${invocation}`,
    '',
    'Cursor (merge into .cursor/mcp.json)',
    JSON.stringify(cursor, null, 2),
  ].join('\n');
}

/** Exactly one --instance and one --port, in either order. */
function serveHttpOptions(options: string[]): { instance: string; port: number } {
  const values = new Map<string, string>();
  for (let index = 0; index < options.length; index += 2) {
    const name = options[index] ?? '';
    const value = options[index + 1];
    if (
      !['--instance', '--port'].includes(name) ||
      values.has(name) ||
      value === undefined ||
      value.startsWith('-')
    ) {
      throw new Error(usage.trimEnd());
    }
    values.set(name, value);
  }
  const instance = values.get('--instance');
  if (!instance || !values.has('--port')) throw new Error(usage.trimEnd());
  return { instance, port: parsePort(values.get('--port')) };
}

async function main(args: string[]): Promise<void> {
  const [command, ...options] = args;
  if ((command === '--help' || command === '-h') && options.length === 0) {
    stdout.write(usage);
    return;
  }

  if (command === 'enroll') {
    if (options.length !== 0) {
      throw new Error(
        'Provide the setup offer in DEVCHAIN_HELPER_OFFER or on stdin, never as an argument.',
      );
    }
    const offer = parseOperatorHelperOffer(await readOffer());
    if (!offer) throw new Error('Missing or invalid DevChain setup offer.');
    const profile = await enrollProfile(offer);
    const client = new SealedClient(profile);
    const label = `${userInfo().username}@${hostname()} (${platform()}/${arch()})`;
    const secret = base64UrlToBytes(offer.secret);
    try {
      const { state } = await client.enroll(offer.offerId, secret, label);
      stdout.write(`Enrollment ${state}\nSafety code ${client.safetyCode}\n`);
      if (state === 'pending') {
        stdout.write(`Approve '${label}' in DevChain: Settings → System → Operator MCP\n`);
      }
      stdout.write('\n' + registration(profile.instanceId) + '\n');
    } finally {
      secret.fill(0);
    }
    return;
  }

  if (command === 'serve-http') {
    const { instance, port } = serveHttpOptions(options);
    const token = parseHttpToken(env[HTTP_TOKEN_VARIABLE]);
    delete env[HTTP_TOKEN_VARIABLE];
    await serveHttp(await loadProfile(instance), port, token);
    return;
  }

  if (command !== 'serve' && command !== 'status') throw new Error(usage.trimEnd());
  if (options.length && (options.length !== 2 || options[0] !== '--instance' || !options[1])) {
    throw new Error(usage.trimEnd());
  }
  const profile = await loadProfile(options[1]);
  if (command === 'serve') {
    await serve(profile);
  } else {
    const { state } = await new SealedClient(profile).status();
    stdout.write(state + '\n');
  }
}

await main(argv.slice(2)).catch((error: unknown) => {
  stderr.write((error instanceof Error ? error.message : 'DevChain helper failed.') + '\n');
  process.exitCode = 1;
});
