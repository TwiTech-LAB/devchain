import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { EgressQueueService } from '../../cloud/services/egress-queue.service';
import { EventMapperService } from '../../cloud/services/event-mapper.service';
import { NotificationRecipientResolverService } from '../../cloud/services/notification-recipient-resolver.service';
import { ProjectEgressConfigService } from '../../cloud/services/project-egress-config.service';
import {
  PendingAskUserQuestionService,
  type NativePromptEntry,
} from '../../hooks/services/pending-ask-user-question.service';
import { nativeToolUseId, QuestionsService } from '../../questions/questions.service';
import { WorkspaceModeCoordinatorService } from '../../workspaces/services/workspace-mode-coordinator.service';
import { NativePushGate, NATIVE_PUSH_GRACE_MS } from './native-push-gate';
import { TunnelClientService } from './tunnel-client.service';

const logger = createLogger('AskUserQuestionPushGateService');

@Injectable()
export class AskUserQuestionPushGateService extends NativePushGate {
  constructor(
    cloudSession: CloudSessionManagerService,
    egressQueue: EgressQueueService,
    eventMapper: EventMapperService,
    projectConfig: ProjectEgressConfigService,
    tunnelClient: TunnelClientService,
    workspaceMode: WorkspaceModeCoordinatorService,
    store: PendingAskUserQuestionService,
    private readonly questions: QuestionsService,
    private readonly recipients: NotificationRecipientResolverService,
  ) {
    super(cloudSession, egressQueue, eventMapper, projectConfig, tunnelClient, workspaceMode);
    // Hook redelivery and revision changes are not new prompts. Never interrupt the store.
    store.watchStarts((entry) => {
      try {
        this.onStart(entry);
      } catch {
        logger.warn(
          { requestId: entry.requestId },
          'Could not schedule native prompt notification',
        );
      }
    });
  }

  private onStart(entry: NativePromptEntry): void {
    const { projectId, sessionId, agentId, requestId, createdAt } = entry;
    if (!agentId) return;
    const toolUseId = nativeToolUseId(entry);
    const claudeQuestion = 'claudeSessionId' in entry;
    const payload = {
      projectId,
      sessionId,
      agentId,
      toolUseId,
      createdAt,
      ...(claudeQuestion && { claudeSessionId: entry.claudeSessionId }),
    };
    this.schedule({
      projectId,
      sourceEventId: 'auq.pending:' + toolUseId,
      graceMs: entry.kind === 'permission' ? 30_000 : NATIVE_PUSH_GRACE_MS,
      logContext: { requestId },
      stillRelevant: () => this.questions.canPushNative(sessionId, requestId),
      noteAlert: (isOut) => this.questions.noteAlert(sessionId, requestId, isOut),
      // One account-wide Claude event serves both installed and opted-in phones.
      ...(!claudeQuestion && {
        recipientDeviceKids: () =>
          this.recipients.resolveProjectRecipientRoutingKids(projectId, 'native'),
      }),
      push: (sourceEventId, userId, instanceId) =>
        this.eventMapper.mapToIngestPayload(
          { name: 'claude.hooks.ask_user_question.pending', payload },
          sourceEventId,
          userId,
          { instanceId },
        ),
      genericNotice: (sourceEventId, userId) =>
        this.eventMapper.mapToGenericAskUserQuestionNotice(sourceEventId, userId, createdAt),
    });
  }
}
