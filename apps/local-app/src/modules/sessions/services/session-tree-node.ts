import { stat } from 'node:fs/promises';
import { getTranscriptSourceKind } from '../../session-reader/services/transcript-path-validator.service';
import {
  isBeforeRollbackRecord,
  type SessionTreeRow,
} from '../../storage/sessions/session-row.store';
import type { SessionTreeNodeDto } from '../dtos/sessions.dto';

/** Best-effort: a missing or unreadable file leaves the size unknown. */
export async function transcriptSize(transcriptPath: string): Promise<number | null> {
  try {
    return (await stat(transcriptPath)).size;
  } catch {
    return null;
  }
}

export function toTreeNode(row: SessionTreeRow): SessionTreeNodeDto {
  return {
    id: row.id,
    agentId: row.agentId,
    agentName: row.agentName,
    kind: row.kind,
    parentSessionId: row.parentSessionId,
    status: row.status,
    providerSessionId: row.providerSessionId,
    providerNameAtLaunch: row.providerNameAtLaunch,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    lastActivityAt: row.lastActivityAt,
    sizeBytes: row.sizeBytes,
    transcriptAvailable: row.transcriptPath !== null,
    name: row.name,
    beforeRollback: isBeforeRollbackRecord(row),
  };
}

export async function withResolvedSize(row: SessionTreeRow): Promise<SessionTreeNodeDto> {
  const node = toTreeNode(row);
  if (
    node.sizeBytes === null &&
    row.transcriptPath !== null &&
    row.status !== 'running' &&
    getTranscriptSourceKind(row.providerNameAtLaunch) === 'file'
  ) {
    node.sizeBytes = await transcriptSize(row.transcriptPath);
  }
  return node;
}
