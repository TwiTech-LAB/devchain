import type { ReviewMessageStorage } from '../review-message.service';
import type {
  AgentStorage,
  GuestStorage,
  StatusStorage,
} from '../../../storage/interfaces/storage.interface';
import type { EpicsService } from '../../../epics/services/epics.service';
import type { TeamsService } from '../../../teams/services/teams.service';
import type { AgentMessageDeliveryService } from '../../../agent-message-delivery/agent-message-delivery.service';
import type { SettingsService } from '../../../settings/services/settings.service';
import type { McpResponse } from '../../dtos/mcp.dto';
import type { ProjectCommunicationService } from '../../../project-communication/project-communication.service';
import type { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';

export type ChatToolStorage = AgentStorage & GuestStorage & StatusStorage & ReviewMessageStorage;

export interface ChatToolContext {
  storage: ChatToolStorage;
  epicsService: Pick<EpicsService, 'updateEpic'>;
  teamsService: TeamsService;
  agentMessageDelivery: AgentMessageDeliveryService;
  settingsService: SettingsService;
  projectCommunicationService: ProjectCommunicationService;
  /** Absent in standalone MCP mode, which has no project writes to refuse. */
  projectWriteGate?: Pick<ProjectWriteGate, 'assertWritable'>;
  resolveSessionContext: (sessionId: string) => Promise<McpResponse>;
}
