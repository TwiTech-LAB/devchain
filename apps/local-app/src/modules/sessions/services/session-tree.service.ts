import { Inject, Injectable } from '@nestjs/common';
import { STORAGE_SERVICE, type AgentStorage } from '../../storage/interfaces/storage.interface';
import { agentProjectMismatch } from '../../storage/models/agent-errors';
import {
  SessionRowStore,
  type SessionListScope,
  type SessionTreeCursor,
} from '../../storage/sessions/session-row.store';
import type { SessionTreeResponseDto } from '../dtos/sessions.dto';
import { ConversationCopyService } from './conversation-copy/conversation-copy.service';
import { withResolvedSize } from './session-tree-node';

@Injectable()
export class SessionTreeService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: Pick<AgentStorage, 'getAgent'>,
    private readonly sessionRows: SessionRowStore,
    private readonly conversationCopy: ConversationCopyService,
  ) {}

  async getAgentSessionTree(
    agentId: string,
    projectId: string,
    cursor: string | undefined,
    limit: number,
    scope: SessionListScope = 'agent',
  ): Promise<SessionTreeResponseDto> {
    const agent = await this.storage.getAgent(agentId);
    if (agent.projectId !== projectId) {
      throw agentProjectMismatch(agentId, projectId, 'PROJECT_MISMATCH');
    }

    const savePoints = await this.conversationCopy.getAvailability(agent, projectId);
    const { rows, total, next } = this.sessionRows.getSessionTreePage(
      agentId,
      decodeTreeCursor(cursor),
      limit,
      scope,
    );
    return {
      items: await Promise.all(rows.map(withResolvedSize)),
      total,
      hasMore: next !== null,
      nextCursor: next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
      savePoints,
    };
  }
}

function decodeTreeCursor(cursor: string | undefined): SessionTreeCursor | null {
  if (!cursor) return null;
  try {
    const pair = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as Partial<SessionTreeCursor> | null;
    return typeof pair?.s === 'string' && typeof pair.i === 'string'
      ? { s: pair.s, i: pair.i }
      : null;
  } catch {
    return null;
  }
}
