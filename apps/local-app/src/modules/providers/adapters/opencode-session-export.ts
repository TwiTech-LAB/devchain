import { randomUUID } from 'node:crypto';
import { IOError, ValidationError } from '../../../common/errors/error-types';
import { isRecord } from './plugin-catalog.utils';

interface SessionExport {
  info: Record<string, unknown>;
  messages: Record<string, unknown>[];
}

export function parseSessionExport(text: string, sessionId: string): SessionExport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new IOError('Invalid OpenCode session export.');
  }
  if (
    !isRecord(value) ||
    !isRecord(value.info) ||
    value.info.id !== sessionId ||
    !Array.isArray(value.messages) ||
    !value.messages.every(isRecord)
  ) {
    throw new IOError('Invalid OpenCode session export.');
  }
  if (!value.messages.length) {
    throw new ValidationError('OpenCode cannot save or fork a session with no messages.');
  }
  return { info: value.info, messages: value.messages };
}

/** Only provider references change. Tool input, output and historical text are opaque. */
export function retargetSessionExport(
  { info, messages }: SessionExport,
  childId: string,
  directory: string,
): void {
  const ids = new Map<string, string>();
  for (const message of messages) {
    const id = message.id;
    if (typeof id !== 'string' || !id.startsWith('msg_') || ids.has(id)) {
      throw new IOError('Invalid OpenCode message identity.');
    }
    const copyId = 'msg_' + randomUUID().replaceAll('-', '');
    ids.set(id, copyId);
    message.id = copyId;
  }
  const rewrite = (record: unknown): void => {
    if (!isRecord(record)) return;
    if (record.sessionID === info.id) record.sessionID = childId;
    for (const key of ['messageID', 'parentID', 'parentMessageID']) {
      const value = record[key];
      if (typeof value === 'string' && ids.has(value)) record[key] = ids.get(value);
    }
  };
  for (const message of messages) {
    rewrite(message);
    rewrite(message.metadata);
    if (
      message.type === 'compaction' &&
      typeof message.recent === 'string' &&
      ids.has(message.recent)
    ) {
      message.recent = ids.get(message.recent);
    }
  }
  rewrite(info.metadata);
  rewrite(info.revert);
  info.id = childId;
  info.location = { directory };
  delete info.subpath;
  delete info.parentID;
  delete info.fork;
}
