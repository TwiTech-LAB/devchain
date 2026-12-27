import { z } from 'zod';
import { agentCreatedEvent } from './agent.created';
import { agentDeletedEvent } from './agent.deleted';
import { agentUpdatedEvent } from './agent.updated';
import { agentMessageSentEvent } from './agent.message.sent';
import { epicCreatedEvent } from './epic.created';
import { epicDeletedEvent } from './epic.deleted';
import { epicUpdatedEvent } from './epic.updated';
import { epicCommentCreatedEvent } from './epic.comment.created';
import { epicRelationsInvalidatedEvent } from './epic.relations.invalidated';
import { epicTimeScopeInvalidatedEvent } from './epic.time.scope.invalidated';
import { epicExternalLinkChangedEvent } from './epic.external_link.changed';
import { sessionStartedEvent } from './session.started';
import { sessionStartingEvent } from './session.starting';
import { sessionRestoredEvent } from './session.restored';
import { sessionStoppedEvent } from './session.stopped';
import { sessionCrashedEvent } from './session.crashed';
import { terminalWatcherTriggeredEvent } from './terminal.watcher.triggered';
import { settingsActivityChangedEvent } from './settings.activity.changed';
import { settingsTerminalChangedEvent } from './settings.terminal.changed';
import { guestRegisteredEvent } from './guest.registered';
import { guestUnregisteredEvent } from './guest.unregistered';
import { reviewCreatedEvent } from './review.created';
import { reviewUpdatedEvent } from './review.updated';
import { reviewCommentCreatedEvent } from './review.comment.created';
import { reviewCommentResolvedEvent } from './review.comment.resolved';
import { reviewCommentDeletedEvent } from './review.comment.deleted';
import { reviewCommentUpdatedEvent } from './review.comment.updated';
import { claudeHooksSessionStartedEvent } from './claude.hooks.session.started';
import { claudeHooksAskUserQuestionPendingEvent } from './claude.hooks.ask_user_question.pending';
import { claudeHooksAskUserQuestionResolvedEvent } from './claude.hooks.ask_user_question.resolved';
import { sessionTranscriptDiscoveredEvent } from './session.transcript.discovered';
import { sessionProviderSessionIdDiscoveredEvent } from './session.provider-session-id.discovered';
import { sessionTranscriptUpdatedEvent } from './session.transcript.updated';
import { sessionTranscriptEndedEvent } from './session.transcript.ended';
import { sessionRuntimeContextUpdatedEvent } from './session.runtime-context.updated';
import { teamConfigUpdatedEvent } from './team.config.updated';
import { teamMemberAddedEvent } from './team.member.added';
import { teamMemberRemovedEvent } from './team.member.removed';
import { trackCreatedEvent, trackUpdatedEvent, trackRemovedEvent } from './track';
import { sessionActivityChangedEvent } from './session.activity.changed';
import { sessionCloudConnectedEvent } from './session.cloud-connected';
import { sessionCloudDisconnectedEvent } from './session.cloud-disconnected';
import { sessionPresenceChangedEvent } from './session.presence.changed';
import { sessionRecommendationEvent } from './session.recommendation';
import { scheduledEpicExecutedEvent } from './scheduled-epic.executed';
import { sessionHumanPromptStateChangedEvent } from './session.human-prompt-state-changed';
import { integrationConnectionCreatedEvent } from './integration.connection.created';
import { integrationConnectionUpdatedEvent } from './integration.connection.updated';
import { integrationConnectionDeletedEvent } from './integration.connection.deleted';
import { integrationManagedSubtaskRemovedEvent } from './integration.managed_subtask.removed';
import { remoteProjectSyncedEvent } from './remote.project.synced';
import { remoteBindingChangedEvent } from './remote.binding.changed';
import { providerUsageUpdatedEvent } from './provider-usage.updated';
import { vaultRequestPendingEvent } from './vault.request.pending';
import { vaultRequestResolvedEvent } from './vault.request.resolved';
import {
  operatorHelperPendingEvent,
  operatorHelperResolvedEvent,
  operatorHelperRevokedEvent,
} from './operator.helper';

// Re-export individual event definitions for direct import
export { settingsTerminalChangedEvent } from './settings.terminal.changed';
export { sessionStartingEvent } from './session.starting';
export { sessionRestoredEvent } from './session.restored';
export type { SessionRestoredEventPayload } from './session.restored';
export { scheduledEpicExecutedEvent } from './scheduled-epic.executed';
export { agentMessageSentEvent } from './agent.message.sent';
export { remoteProjectSyncedEvent } from './remote.project.synced';
export type { RemoteProjectSyncedEventPayload } from './remote.project.synced';
export { remoteBindingChangedEvent } from './remote.binding.changed';
export type { VaultRequestPendingEventPayload } from './vault.request.pending';
export type { VaultRequestResolvedEventPayload } from './vault.request.resolved';
export type { RemoteBindingChangedEventPayload } from './remote.binding.changed';
export type { AgentMessageSentEventPayload } from './agent.message.sent';
export { sessionHumanPromptStateChangedEvent } from './session.human-prompt-state-changed';
export type {
  HumanPromptActivationBarrierPayload,
  HumanPromptSubmitBarrierPayload,
  SessionHumanPromptStateChangedEventPayload,
} from './session.human-prompt-state-changed';
export type {
  ScheduledEpicExecutedEventPayload,
  ScheduledEpicErrorCode,
} from './scheduled-epic.executed';

export const eventCatalog = {
  [agentCreatedEvent.name]: agentCreatedEvent.schema,
  [agentDeletedEvent.name]: agentDeletedEvent.schema,
  [agentUpdatedEvent.name]: agentUpdatedEvent.schema,
  [agentMessageSentEvent.name]: agentMessageSentEvent.schema,
  [epicCreatedEvent.name]: epicCreatedEvent.schema,
  [epicDeletedEvent.name]: epicDeletedEvent.schema,
  [epicUpdatedEvent.name]: epicUpdatedEvent.schema,
  [epicCommentCreatedEvent.name]: epicCommentCreatedEvent.schema,
  [epicRelationsInvalidatedEvent.name]: epicRelationsInvalidatedEvent.schema,
  [epicTimeScopeInvalidatedEvent.name]: epicTimeScopeInvalidatedEvent.schema,
  [epicExternalLinkChangedEvent.name]: epicExternalLinkChangedEvent.schema,
  [sessionStartedEvent.name]: sessionStartedEvent.schema,
  [sessionStartingEvent.name]: sessionStartingEvent.schema,
  [sessionRestoredEvent.name]: sessionRestoredEvent.schema,
  [sessionStoppedEvent.name]: sessionStoppedEvent.schema,
  [sessionCrashedEvent.name]: sessionCrashedEvent.schema,
  [terminalWatcherTriggeredEvent.name]: terminalWatcherTriggeredEvent.schema,
  [settingsActivityChangedEvent.name]: settingsActivityChangedEvent.schema,
  [settingsTerminalChangedEvent.name]: settingsTerminalChangedEvent.schema,
  [guestRegisteredEvent.name]: guestRegisteredEvent.schema,
  [guestUnregisteredEvent.name]: guestUnregisteredEvent.schema,
  [reviewCreatedEvent.name]: reviewCreatedEvent.schema,
  [reviewUpdatedEvent.name]: reviewUpdatedEvent.schema,
  [reviewCommentCreatedEvent.name]: reviewCommentCreatedEvent.schema,
  [reviewCommentResolvedEvent.name]: reviewCommentResolvedEvent.schema,
  [reviewCommentDeletedEvent.name]: reviewCommentDeletedEvent.schema,
  [reviewCommentUpdatedEvent.name]: reviewCommentUpdatedEvent.schema,
  [claudeHooksSessionStartedEvent.name]: claudeHooksSessionStartedEvent.schema,
  [claudeHooksAskUserQuestionPendingEvent.name]: claudeHooksAskUserQuestionPendingEvent.schema,
  [claudeHooksAskUserQuestionResolvedEvent.name]: claudeHooksAskUserQuestionResolvedEvent.schema,
  [sessionTranscriptDiscoveredEvent.name]: sessionTranscriptDiscoveredEvent.schema,
  [sessionProviderSessionIdDiscoveredEvent.name]: sessionProviderSessionIdDiscoveredEvent.schema,
  [sessionTranscriptUpdatedEvent.name]: sessionTranscriptUpdatedEvent.schema,
  [sessionTranscriptEndedEvent.name]: sessionTranscriptEndedEvent.schema,
  [sessionRuntimeContextUpdatedEvent.name]: sessionRuntimeContextUpdatedEvent.schema,
  [teamConfigUpdatedEvent.name]: teamConfigUpdatedEvent.schema,
  [teamMemberAddedEvent.name]: teamMemberAddedEvent.schema,
  [teamMemberRemovedEvent.name]: teamMemberRemovedEvent.schema,
  [trackCreatedEvent.name]: trackCreatedEvent.schema,
  [trackUpdatedEvent.name]: trackUpdatedEvent.schema,
  [trackRemovedEvent.name]: trackRemovedEvent.schema,
  [sessionActivityChangedEvent.name]: sessionActivityChangedEvent.schema,
  [sessionCloudConnectedEvent.name]: sessionCloudConnectedEvent.schema,
  [sessionCloudDisconnectedEvent.name]: sessionCloudDisconnectedEvent.schema,
  [sessionPresenceChangedEvent.name]: sessionPresenceChangedEvent.schema,
  [sessionRecommendationEvent.name]: sessionRecommendationEvent.schema,
  [scheduledEpicExecutedEvent.name]: scheduledEpicExecutedEvent.schema,
  [sessionHumanPromptStateChangedEvent.name]: sessionHumanPromptStateChangedEvent.schema,
  [integrationConnectionCreatedEvent.name]: integrationConnectionCreatedEvent.schema,
  [integrationConnectionUpdatedEvent.name]: integrationConnectionUpdatedEvent.schema,
  [integrationConnectionDeletedEvent.name]: integrationConnectionDeletedEvent.schema,
  [integrationManagedSubtaskRemovedEvent.name]: integrationManagedSubtaskRemovedEvent.schema,
  [remoteProjectSyncedEvent.name]: remoteProjectSyncedEvent.schema,
  [remoteBindingChangedEvent.name]: remoteBindingChangedEvent.schema,
  [providerUsageUpdatedEvent.name]: providerUsageUpdatedEvent.schema,
  [vaultRequestPendingEvent.name]: vaultRequestPendingEvent.schema,
  [vaultRequestResolvedEvent.name]: vaultRequestResolvedEvent.schema,
  [operatorHelperPendingEvent.name]: operatorHelperPendingEvent.schema,
  [operatorHelperResolvedEvent.name]: operatorHelperResolvedEvent.schema,
  [operatorHelperRevokedEvent.name]: operatorHelperRevokedEvent.schema,
} as const;

export type EventName = keyof typeof eventCatalog;
export type EventSchema<TName extends EventName> = (typeof eventCatalog)[TName];
export type EventPayload<TName extends EventName> = z.infer<EventSchema<TName>>;
export const eventNames = Object.keys(eventCatalog) as EventName[];

// EventsService.publish enforces this policy. Direct EventLogService.recordPublished callers
// bypass it.
export const transientEventNames = [
  'agent.updated',
  'claude.hooks.ask_user_question.pending',
  'claude.hooks.ask_user_question.resolved',
  'epic.relations.invalidated',
  'epic.time.scope.invalidated',
  'provider-usage.updated',
  'settings.activity.changed',
  'session.transcript.updated',
  'operator.helper.pending',
  'operator.helper.resolved',
  'operator.helper.revoked',
] as const satisfies readonly EventName[];

const transientEventNameSet: ReadonlySet<EventName> = new Set(transientEventNames);

export function isTransientEvent(name: EventName): boolean {
  return transientEventNameSet.has(name);
}
