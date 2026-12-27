import { createLogger } from '../../../../common/logging/logger';
import type {
  AgentStorage,
  ProjectStorage,
  GuestStorage,
  SessionStorage,
} from '../../../storage/interfaces/storage.interface';
import {
  resolveAgentWorkingFolder,
  TrackWorkingFolderError,
  type WorkingFolderStorage,
} from '../../../storage/models/agent-working-folder';
import type { SessionsService } from '../../../sessions/services/sessions.service';
import type { GuestsService } from '../../../guests/services/guests.service';
import type { TerminalSessionRegistry } from '../../../terminal/services/terminal-session/terminal-session-registry';
import type { TerminalIOService } from '../../../terminal/services/terminal-io/terminal-io.service';
import { TrackMcpBindingSchema } from '../../dtos/mcp.dto';
import type {
  AgentSessionContext,
  GuestSessionContext,
  McpResponse,
  TrackMcpBinding,
} from '../../dtos/mcp.dto';
import { redactSessionId } from './redact';

const logger = createLogger('McpService');

export interface VerifiedTrackCaller {
  sessionId: string;
  resolveSessionContext: (sessionId: string) => Promise<McpResponse>;
}

export const invalidTrackBinding: McpResponse = {
  success: false,
  error: {
    code: 'INVALID_SESSION_BINDING',
    message: 'A running agent session in this fork-created track is required.',
  },
};

export class SessionContextResolver {
  constructor(
    private readonly storage: AgentStorage &
      ProjectStorage &
      GuestStorage &
      WorkingFolderStorage &
      Pick<SessionStorage, 'getRunningForkTrackSession'>,
    private readonly sessionsService?: SessionsService,
    private readonly guestsService?: GuestsService,
    private readonly terminalIO?: TerminalIOService,
    private readonly terminals?: TerminalSessionRegistry,
  ) {}

  async verifyTrackCaller(binding: TrackMcpBinding): Promise<VerifiedTrackCaller | null> {
    const parsed = TrackMcpBindingSchema.safeParse(binding);
    if (!parsed.success || !this.sessionsService) return null;
    const { trackId, sessionId } = parsed.data;
    // A restore can keep both UUIDs and the original start time while replacing the pane.
    const lifetime = this.terminals?.get(sessionId)?.disposedSignal;
    const row = await this.storage.getRunningForkTrackSession(trackId, sessionId);
    if (!row) return null;

    // Keep this exact identity for the handler. A second global lookup could follow an
    // inherited ID or fall back to a guest if the session stops between awaits.
    return {
      sessionId: row.session.id,
      resolveSessionContext: async (id) => {
        if (
          id !== row.session.id ||
          lifetime?.aborted ||
          this.terminals?.get(id)?.disposedSignal !== lifetime
        )
          return invalidTrackBinding;
        try {
          const rootPath = await resolveAgentWorkingFolder(this.storage, row.project, trackId);
          const data: AgentSessionContext = {
            type: 'agent',
            session: row.session,
            agent: row.agent,
            project: { ...row.project, rootPath },
          };
          return { success: true, data };
        } catch (error) {
          if (error instanceof TrackWorkingFolderError) {
            return {
              success: false,
              error: { code: error.code, message: error.message, data: error.details },
            };
          }
          return invalidTrackBinding;
        }
      },
    };
  }

  async resolve(sessionId: string): Promise<McpResponse> {
    if (!this.sessionsService) {
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Session resolution requires full app context (not available in standalone MCP mode)',
        },
      };
    }

    if (!sessionId || sessionId.length < 8) {
      return {
        success: false,
        error: {
          code: 'INVALID_SESSION_ID',
          message: 'Session ID must be at least 8 characters (full UUID or prefix)',
        },
      };
    }

    try {
      const fullId = sessionId.length === 36;
      const matchesId = (id: string) => (fullId ? id === sessionId : id.startsWith(sessionId));
      const matchingSessions = this.sessionsService
        .listRunningSessionIdentities()
        .filter((session) => matchesId(session.id) || session.inheritedSessionIds.some(matchesId));

      if (matchingSessions.length === 0) {
        const guestContext = await this.tryResolveGuestContext(sessionId);
        if (guestContext) {
          return { success: true, data: guestContext };
        }

        return {
          success: false,
          error: {
            code: 'SESSION_NOT_FOUND',
            message: `No active session or guest found matching '${sessionId}'`,
          },
        };
      }

      if (matchingSessions.length > 1) {
        const prefixLength = 12;
        const matchingPrefixes = matchingSessions.map((session) =>
          session.id.slice(0, prefixLength),
        );
        return {
          success: false,
          error: {
            code: 'AMBIGUOUS_SESSION',
            message: `Multiple active sessions match prefix '${sessionId}': ${matchingPrefixes.join(', ')}. Use a longer prefix (e.g., 12+ chars) or full UUID.`,
            data: {
              matchingSessionIdPrefixes: matchingPrefixes,
            },
          },
        };
      }

      const session = matchingSessions[0];

      let agent: AgentSessionContext['agent'] = null;
      if (session.agentId) {
        try {
          const agentEntity = await this.storage.getAgent(session.agentId);
          agent = {
            id: agentEntity.id,
            name: agentEntity.name,
            projectId: agentEntity.projectId,
            trackId: agentEntity.trackId ?? null,
          };
        } catch {
          logger.warn(
            { sessionId: redactSessionId(session.id), agentId: session.agentId },
            'Agent not found for session',
          );
        }
      }

      let project: AgentSessionContext['project'] = null;
      if (agent?.projectId) {
        const projectId = agent.projectId;
        const projectEntity = await this.storage.getProject(projectId).catch(() => {
          logger.warn(
            { sessionId: redactSessionId(session.id), projectId },
            'Project not found for session',
          );
          return null;
        });
        if (projectEntity) {
          project = {
            id: projectEntity.id,
            name: projectEntity.name,
            rootPath: await resolveAgentWorkingFolder(this.storage, projectEntity, agent.trackId),
          };
        }
      }

      const context: AgentSessionContext = {
        type: 'agent',
        session: {
          id: session.id,
          agentId: session.agentId,
          status: session.status,
          startedAt: session.startedAt,
        },
        agent,
        project,
      };

      return { success: true, data: context };
    } catch (error) {
      if (error instanceof TrackWorkingFolderError) {
        return {
          success: false,
          error: { code: error.code, message: error.message, data: error.details },
        };
      }
      logger.error(
        { error, sessionId: redactSessionId(sessionId) },
        'resolveSessionContext failed',
      );
      return {
        success: false,
        error: {
          code: 'SESSION_RESOLUTION_FAILED',
          message: error instanceof Error ? error.message : 'Failed to resolve session context',
        },
      };
    }
  }

  private async tryResolveGuestContext(guestId: string): Promise<GuestSessionContext | null> {
    if (!this.guestsService || !this.terminalIO) {
      return null;
    }

    try {
      let guest;
      if (guestId.length === 36) {
        guest = await this.storage.getGuest(guestId);
      } else {
        const matches = await this.storage.getGuestsByIdPrefix(guestId);
        if (matches.length === 1) {
          guest = matches[0];
        } else {
          return null;
        }
      }

      const presence = await this.terminalIO.checkSession({ name: guest.tmuxSessionId });
      if (presence !== 'alive') {
        logger.warn(
          { guestId: guest.id, tmuxSessionId: guest.tmuxSessionId, presence },
          'Guest tmux session is not confirmed alive',
        );
        return null;
      }

      const project = await this.storage.getProject(guest.projectId);

      const context: GuestSessionContext = {
        type: 'guest',
        guest: {
          id: guest.id,
          name: guest.name,
          projectId: guest.projectId,
          tmuxSessionId: guest.tmuxSessionId,
        },
        project: {
          id: project.id,
          name: project.name,
          rootPath: project.rootPath,
        },
      };

      return context;
    } catch (error) {
      logger.debug(
        { guestId: redactSessionId(guestId), error: String(error) },
        'Failed to resolve guest context',
      );
      return null;
    }
  }
}
