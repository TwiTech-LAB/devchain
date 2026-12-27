import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import {
  dispatch,
  errorAnswer,
  errorText,
  forwardNotification,
  immediateRead,
  parseMessage,
  sealedHeaders,
} from './dispatch.js';
import type { HelperProfile } from './profile.js';
import { SealedClient } from './sealed-client.js';

function writeMessage(message: object): void {
  stdout.write(JSON.stringify(message) + '\n');
}

export async function serve(profile: HelperProfile): Promise<void> {
  const client = new SealedClient(profile);
  const abort = new AbortController();
  const signal = abort.signal;
  const lines = createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  let protocolVersion: string | undefined;

  function shutdown(): void {
    abort.abort();
    lines.close();
    stdin.pause();
  }

  lines.once('close', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    for await (const line of lines) {
      if (signal.aborted) break;
      if (!line.trim()) continue;
      const parsed = parseMessage(line);
      if ('error' in parsed) {
        writeMessage(parsed.error);
        continue;
      }

      const { message } = parsed;
      const { id } = message;
      const headers = sealedHeaders(message, protocolVersion);
      if (id === undefined) {
        void forwardNotification(client, message, headers, signal);
        continue;
      }

      let dispatched;
      try {
        // One request at a time: a held read would block the client's next command.
        const request = { ...(immediateRead(message) ?? message), id };
        dispatched = await dispatch(client, profile, request, headers, signal);
      } catch (error) {
        if (signal.aborted) break;
        writeMessage(errorAnswer(id, -32000, errorText(error)));
        continue;
      }
      if (signal.aborted) break;
      protocolVersion = dispatched.metadata.negotiatedVersion ?? protocolVersion;
      writeMessage(dispatched.answer);
    }
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    shutdown();
  }
}
