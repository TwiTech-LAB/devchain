import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AgentMessageDeliveryService } from '../../agent-message-delivery/agent-message-delivery.service';
import { getEventMetadata } from '../../events/services/events.service';
import { EventLogService } from '../../events/services/event-log.service';
import { SettingsService } from '../../settings/services/settings.service';
import {
  STORAGE_SERVICE,
  type StorageService,
  type AgentStorage,
  type GuestStorage,
  type ProjectStorage,
  type StatusStorage,
} from '../../storage/interfaces/storage.interface';
import { TeamsService } from '../../teams/services/teams.service';
import { renderTemplate } from '../../../common/template/handlebars-renderer';
import type { EpicUpdatedEventPayload } from '../../events/catalog/epic.updated';
import type { EpicCreatedEventPayload } from '../../events/catalog/epic.created';
import type { AssignmentIdentity } from '../../agent-message-delivery/dtos/delivery.types';
import {
  classifyDeliveryErrorCode,
  recordDeliveryOutcome,
} from '../../agent-message-delivery/record-delivery-outcome';

const UNKNOWN_STATUS = 'Unknown';

const LEGACY_VARIABLES = [
  'epic_id',
  'agent_name',
  'epic_title',
  'epic_status',
  'project_name',
  'assigner_name',
  'team_name',
  'team_names',
  'is_team_lead',
];

@Injectable()
export class EpicAssignmentNotifierSubscriber {
  readonly logger = new Logger(EpicAssignmentNotifierSubscriber.name);

  constructor(
    readonly eventLogService: EventLogService,
    private readonly settingsService: SettingsService,
    private readonly messageDelivery: AgentMessageDeliveryService,
    private readonly teamsService: TeamsService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentStorage &
      GuestStorage &
      ProjectStorage &
      StatusStorage &
      Pick<StorageService, 'getEpic'>,
  ) {}

  @OnCatalogEvent('epic.created', { async: true })
  async handleEpicCreated(payload: EpicCreatedEventPayload): Promise<void> {
    // Only process if agent is assigned on creation
    if (!payload.agentId) {
      return;
    }

    const recipientIds = this.resolveCreatedRecipients(payload);
    if (!recipientIds.length) return;

    const metadata = getEventMetadata(payload);
    const eventId = metadata?.id;
    const handler = 'EpicAssignmentNotifier';
    const startedAt = new Date().toISOString();

    try {
      const { name, assignment } = await this.resolveAssigner(payload, eventId);
      const teamCtx = await this.resolveTeamTemplateContext(payload.agentId, payload.projectId);

      const template = this.settingsService.getEpicAssignedTemplate();
      const epicStatus = await this.resolveStatusName(template, payload.epicId, {
        statusName: payload.statusName,
        statusId: payload.statusId,
      });
      const message = renderTemplate(
        template,
        {
          epic_id: payload.epicId,
          agent_name: payload.agentName ?? payload.agentId,
          epic_title: payload.epicTitle ?? payload.title,
          epic_status: epicStatus,
          project_name: payload.projectName ?? payload.projectId,
          assigner_name: name ?? 'System',
          ...teamCtx,
        },
        LEGACY_VARIABLES,
      );

      const result = await this.messageDelivery.deliver(
        recipientIds,
        {
          kind: 'pooled',
          body: message,
          source: 'epic.created',
          projectId: payload.projectId,
          senderName: 'System',
          ...(assignment && { assignment }),
        },
        { submitKeys: ['Enter'] },
      );

      await recordDeliveryOutcome(this, {
        eventId,
        handler,
        startedAt,
        result,
        logContext: { agentId: payload.agentId, recipientIds },
        successMessage: 'Notified agent about epic assignment (epic.created)',
        failureMessage: 'Failed to deliver epic assignment notification (epic.created)',
      });
    } catch (error) {
      const errorCode = classifyDeliveryErrorCode(error);
      this.logger.error(
        { errorCode, eventId, epicId: payload.epicId },
        'Failed to notify agent about epic assignment (epic.created)',
      );

      if (eventId) {
        await this.eventLogService.recordHandledFail({
          eventId,
          handler,
          detail: { errorCode },
          startedAt,
          endedAt: new Date().toISOString(),
        });
      }
    }
  }

  @OnCatalogEvent('epic.updated', { async: true })
  async handleEpicUpdated(payload: EpicUpdatedEventPayload): Promise<void> {
    // Only process if agent assignment changed
    if (!payload.changes.agentId) {
      return;
    }

    // Only process new assignments, not unassignments (A→null)
    const newAgentId = payload.changes.agentId.current;
    if (newAgentId === null) {
      return;
    }

    const recipientIds = this.resolveUpdatedRecipients(payload, newAgentId);
    if (!recipientIds.length) return;

    const metadata = getEventMetadata(payload);
    const eventId = metadata?.id;
    const handler = 'EpicAssignmentNotifier';
    const startedAt = new Date().toISOString();

    try {
      const [agentName, projectName, epicTitle] = await this.resolveNames(payload, newAgentId);
      const { name, assignment } = await this.resolveAssigner(payload, eventId);
      const teamCtx = await this.resolveTeamTemplateContext(newAgentId, payload.projectId);

      const template = this.settingsService.getEpicAssignedTemplate();
      const epicStatus = await this.resolveStatusName(template, payload.epicId, {
        statusName: payload.changes.statusId?.currentName,
        statusId: payload.changes.statusId?.current,
      });
      const message = renderTemplate(
        template,
        {
          epic_id: payload.epicId,
          agent_name: agentName ?? newAgentId,
          epic_title: epicTitle ?? payload.epicId,
          epic_status: epicStatus,
          project_name: projectName ?? payload.projectId,
          assigner_name: name ?? 'System',
          ...teamCtx,
        },
        LEGACY_VARIABLES,
      );

      const result = await this.messageDelivery.deliver(
        recipientIds,
        {
          kind: 'pooled',
          body: message,
          source: 'epic.assigned', // Keep for UX continuity
          projectId: payload.projectId,
          senderName: 'System',
          ...(assignment && { assignment }),
        },
        { submitKeys: ['Enter'] },
      );

      await recordDeliveryOutcome(this, {
        eventId,
        handler,
        startedAt,
        result,
        logContext: { agentId: newAgentId, recipientIds },
        successMessage: 'Notified agent about epic assignment',
        failureMessage: 'Failed to deliver epic assignment notification',
      });
    } catch (error) {
      const errorCode = classifyDeliveryErrorCode(error);
      this.logger.error(
        { errorCode, eventId, epicId: payload.epicId },
        'Failed to notify agent about epic assignment',
      );

      if (eventId) {
        await this.eventLogService.recordHandledFail({
          eventId,
          handler,
          detail: { errorCode },
          startedAt,
          endedAt: new Date().toISOString(),
        });
      }
    }
  }

  private async resolveNames(
    payload: EpicUpdatedEventPayload,
    agentId: string,
  ): Promise<[string?, string?, string?]> {
    // Use resolved names from payload if available
    const resolvedAgent = payload.changes.agentId?.currentName;
    const resolvedProject = payload.projectName;
    const resolvedEpic = payload.epicTitle;

    if (resolvedAgent && resolvedProject && resolvedEpic) {
      return [resolvedAgent, resolvedProject, resolvedEpic];
    }

    const [agent, project, epic] = await Promise.all([
      resolvedAgent
        ? null
        : this.storage
            .getAgent(agentId)
            .then((value) => value.name)
            .catch(() => null),
      resolvedProject
        ? null
        : this.storage
            .getProject(payload.projectId)
            .then((value) => value.name)
            .catch(() => null),
      resolvedEpic
        ? null
        : this.storage
            .getEpic(payload.epicId)
            .then((value) => value.title)
            .catch(() => null),
    ]);

    return [
      resolvedAgent ?? agent ?? undefined,
      resolvedProject ?? project ?? undefined,
      resolvedEpic ?? epic ?? undefined,
    ];
  }

  /**
   * Resolves the epic's current status label. Storage is read only when the
   * template uses the placeholder and the event payload lacks the name.
   */
  private async resolveStatusName(
    template: string,
    epicId: string,
    known: { statusName?: string; statusId?: string | null },
  ): Promise<string> {
    if (known.statusName) {
      return known.statusName;
    }
    if (!template.includes('epic_status')) {
      return UNKNOWN_STATUS;
    }

    try {
      const statusId = known.statusId ?? (await this.storage.getEpic(epicId)).statusId;
      if (!statusId) {
        return UNKNOWN_STATUS;
      }
      return (await this.storage.getStatus(statusId)).label;
    } catch {
      return UNKNOWN_STATUS;
    }
  }

  private async resolveAssigner(
    { actor, projectId, epicId }: EpicCreatedEventPayload | EpicUpdatedEventPayload,
    eventId?: string,
  ): Promise<{ name?: string; assignment?: AssignmentIdentity }> {
    try {
      if (actor?.type === 'guest') return { name: (await this.storage.getGuest(actor.id)).name };
      if (actor?.type !== 'agent') return {};
      const agent = await this.storage.getAgent(actor.id);
      if (agent.id !== actor.id || agent.projectId !== projectId) return {};
      return {
        name: agent.name,
        assignment: { projectId, epicId, assignerAgentId: agent.id, eventId },
      };
    } catch {
      return {};
    }
  }

  private resolveCreatedRecipients(payload: EpicCreatedEventPayload): string[] {
    return this.uniqueRecipientIds(
      payload.assignmentRecipientIds ?? (payload.agentId ? [payload.agentId] : []),
      payload.actor,
    );
  }

  private resolveUpdatedRecipients(payload: EpicUpdatedEventPayload, agentId: string): string[] {
    return this.uniqueRecipientIds(payload.recipientIds ?? [agentId], payload.actor);
  }

  private uniqueRecipientIds(
    recipientIds: readonly string[],
    actor: EpicCreatedEventPayload['actor'],
  ): string[] {
    const self = actor?.type === 'agent' ? actor.id : undefined;
    return Array.from(new Set(recipientIds.filter((id) => id.length > 0 && id !== self)));
  }

  private async resolveTeamTemplateContext(
    agentId: string,
    projectId: string,
  ): Promise<{ team_name: string; team_names: string; is_team_lead: boolean }> {
    const context = await this.teamsService.getRecipientContext(agentId, projectId);
    return {
      team_name: context.teamNames.length === 1 ? context.teamNames[0] : '',
      team_names: context.teamNames.join(', '),
      is_team_lead: context.isTeamLead,
    };
  }
}
