/**
 * Smoke tests for AgentMessageDeliveryService public facade.
 *
 * Layer: module-unit
 * Justification: Tests the facade's orchestration logic via injected port mocks.
 */

import { Logger } from '@nestjs/common';
import { AgentMessageDeliveryService } from './agent-message-delivery.service';
import type { MessageEnqueueService } from '../sessions/services/message-enqueue.service';
import type { SessionLauncherFacade } from '../sessions/services/session-launcher-facade.service';
import type { ActiveSessionLookup } from '../sessions/services/active-session-lookup.service';
import type { GuestDeliveryService } from '../terminal/services/guest-delivery.service';
import type { DeliveryRecipientResolver } from './ports/delivery-recipient-resolver';
import type { DeliveryFormatter } from './ports/delivery-formatter';
import type { DeliveryMessage, DeliveryPolicy } from './dtos/delivery.types';
import type { EventsService } from '../events/services/events.service';
import { AgentDisabledError } from '../../common/errors/error-types';
import { SessionLaunchError } from '../session-terminal-runtime/dtos/active-session-info.dto';

function buildService() {
  const resolver: jest.Mocked<DeliveryRecipientResolver> = {
    resolve: jest.fn().mockResolvedValue({ agentIds: ['agent-1'] }),
  };
  const launcher: jest.Mocked<Pick<SessionLauncherFacade, 'ensureActiveSession'>> = {
    ensureActiveSession: jest.fn().mockResolvedValue({
      sessionId: 'session-1',
      agentId: 'agent-1',
      projectId: 'project-1',
      status: 'running',
      tmuxSessionId: 'tmux-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: null,
    }),
  };
  const formatter: jest.Mocked<DeliveryFormatter> = {
    format: jest
      .fn()
      .mockImplementation((msg: DeliveryMessage) => `[formatted:${msg.kind}] ${msg.body}`),
  };
  const messageEnqueue: jest.Mocked<Pick<MessageEnqueueService, 'enqueue' | 'getAdmissionFence'>> =
    {
      getAdmissionFence: jest.fn().mockReturnValue(0),
      enqueue: jest.fn().mockResolvedValue([{ agentId: 'agent-1', status: 'queued', poolSize: 1 }]),
    };
  const guestDelivery: jest.Mocked<Pick<GuestDeliveryService, 'deliverToGuest'>> = {
    deliverToGuest: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const activeSessionLookup: jest.Mocked<Pick<ActiveSessionLookup, 'getActiveSession'>> = {
    getActiveSession: jest.fn().mockResolvedValue({
      sessionId: 'session-1',
      agentId: 'agent-1',
      projectId: 'project-1',
      status: 'running',
      tmuxSessionId: 'tmux-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: null,
      activityState: null,
      name: null,
    }),
  };
  const eventsService = {
    publish: jest.fn().mockResolvedValue('event-1'),
  };
  const storage = {
    isAgentDisabled: jest.fn().mockReturnValue(false),
    getAgentSync: jest.fn(),
  };
  const service = new AgentMessageDeliveryService(
    resolver,
    launcher as unknown as SessionLauncherFacade,
    formatter,
    messageEnqueue as unknown as MessageEnqueueService,
    guestDelivery as unknown as GuestDeliveryService,
    activeSessionLookup as unknown as ActiveSessionLookup,
    eventsService as unknown as EventsService,
    storage,
  );

  return {
    service,
    storage,
    resolver,
    launcher,
    formatter,
    messageEnqueue,
    guestDelivery,
    activeSessionLookup,
    eventsService,
  };
}

describe('AgentMessageDeliveryService', () => {
  describe('deliver()', () => {
    it('resolves recipients, ensures sessions, formats, and enqueues', async () => {
      const { service, resolver, launcher, formatter, messageEnqueue } = buildService();

      const message: DeliveryMessage = {
        kind: 'mcp.direct',
        body: 'Hello',
        source: 'test',
        projectId: 'project-1',
        senderName: 'Alpha',
      };
      const policy: DeliveryPolicy = { submitKeys: ['Enter'] };

      const outcome = await service.deliver(['agent-1'], message, policy);

      expect(resolver.resolve).toHaveBeenCalledWith(['agent-1']);
      expect(launcher.ensureActiveSession).toHaveBeenCalledWith('agent-1', 'project-1');
      expect(formatter.format).toHaveBeenCalledWith(message);
      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.objectContaining({
          agentId: 'agent-1',
          text: '[formatted:mcp.direct] Hello',
          source: 'test',
          submitKeys: ['Enter'],
          projectId: 'project-1',
        }),
      ]);
      expect(outcome.status).toBe('queued');
      expect(outcome.results).toHaveLength(1);
    });

    describe('requireActiveSession policy (deliver-only, no auto-launch)', () => {
      it('delivers without launching when an active session exists', async () => {
        const { service, launcher, activeSessionLookup, messageEnqueue } = buildService();

        const outcome = await service.deliver(
          ['agent-1'],
          {
            kind: 'mcp.direct',
            body: 'hi',
            source: 'mobile',
            projectId: 'project-1',
            senderName: 'U',
          },
          { requireActiveSession: true, immediate: true },
        );

        expect(activeSessionLookup.getActiveSession).toHaveBeenCalledWith('agent-1', 'project-1');
        expect(launcher.ensureActiveSession).not.toHaveBeenCalled();
        expect(messageEnqueue.enqueue).toHaveBeenCalledTimes(1);
        expect(outcome.status).toBe('queued');
      });

      it('fails with SESSION_NOT_RUNNING and never launches or enqueues when no active session', async () => {
        const { service, launcher, activeSessionLookup, messageEnqueue } = buildService();
        activeSessionLookup.getActiveSession.mockResolvedValue(null);

        const outcome = await service.deliver(
          ['agent-1'],
          {
            kind: 'mcp.direct',
            body: 'hi',
            source: 'mobile',
            projectId: 'project-1',
            senderName: 'U',
          },
          { requireActiveSession: true },
        );

        expect(outcome.status).toBe('failed');
        expect(outcome.results[0]).toMatchObject({
          status: 'failed',
          error: 'SESSION_NOT_RUNNING',
        });
        expect(launcher.ensureActiveSession).not.toHaveBeenCalled();
        expect(messageEnqueue.enqueue).not.toHaveBeenCalled();
      });

      it('keeps auto-launch behavior for existing callers when the policy is absent', async () => {
        const { service, launcher, activeSessionLookup } = buildService();

        await service.deliver(
          ['agent-1'],
          {
            kind: 'mcp.direct',
            body: 'hi',
            source: 'test',
            projectId: 'project-1',
            senderName: 'U',
          },
          {},
        );

        expect(launcher.ensureActiveSession).toHaveBeenCalledWith('agent-1', 'project-1');
        expect(activeSessionLookup.getActiveSession).not.toHaveBeenCalled();
      });
    });

    it.each([
      { policy: {}, name: 'auto-launch' },
      { policy: { requireActiveSession: true }, name: 'deliver-only' },
    ])(
      'fails with AGENT_DISABLED for a disabled agent and never launches or enqueues ($name)',
      async ({ policy }) => {
        const { service, storage, launcher, activeSessionLookup, messageEnqueue } = buildService();
        storage.isAgentDisabled.mockReturnValue(true);

        const outcome = await service.deliver(
          ['agent-1'],
          { kind: 'pooled', body: 'hi', source: 'test', projectId: 'project-1', senderName: 'S' },
          policy,
        );

        expect(outcome).toEqual({
          status: 'failed',
          results: [{ agentId: 'agent-1', status: 'failed', error: 'AGENT_DISABLED' }],
        });
        expect(launcher.ensureActiveSession).not.toHaveBeenCalled();
        expect(activeSessionLookup.getActiveSession).not.toHaveBeenCalled();
        expect(messageEnqueue.enqueue).not.toHaveBeenCalled();
      },
    );

    it('returns AGENT_DISABLED when a launch after the first check finds the agent disabled', async () => {
      const { service, launcher, messageEnqueue } = buildService();
      launcher.ensureActiveSession.mockRejectedValue(
        new SessionLaunchError({
          agentId: 'agent-1',
          projectId: 'project-1',
          cause: new AgentDisabledError({ id: 'agent-1', name: 'Coder' }),
        }),
      );

      const outcome = await service.deliver(['agent-1'], {
        kind: 'pooled',
        body: 'hi',
        source: 'test',
        projectId: 'project-1',
        senderName: 'S',
      });

      expect(outcome.results).toEqual([
        { agentId: 'agent-1', status: 'failed', error: 'AGENT_DISABLED' },
      ]);
      expect(messageEnqueue.enqueue).not.toHaveBeenCalled();
    });

    it('returns delivered status for empty recipient list', async () => {
      const { service, resolver } = buildService();
      resolver.resolve.mockResolvedValue({ agentIds: [] });

      const outcome = await service.deliver(
        [],
        { kind: 'mcp.direct', body: 'x', source: 'test', projectId: 'p1', senderName: 'A' },
        {},
      );

      expect(outcome.status).toBe('delivered');
      expect(outcome.results).toHaveLength(0);
    });

    it('returns failed with the launch error message when session launch fails', async () => {
      const { service, launcher } = buildService();
      launcher.ensureActiveSession.mockRejectedValue(new Error('Binary not found'));

      const outcome = await service.deliver(
        ['agent-1'],
        { kind: 'mcp.direct', body: 'x', source: 'test', projectId: 'p1', senderName: 'A' },
        {},
      );

      expect(outcome.status).toBe('failed');
      expect(outcome.results[0].error).toBe('Binary not found');
    });

    it('returns the pool log-entry ID as RecipientResult.messageId', async () => {
      const { service, messageEnqueue } = buildService();
      messageEnqueue.enqueue.mockResolvedValue([
        { agentId: 'agent-1', status: 'queued', poolSize: 1, logEntryId: 'log-entry-1' },
      ]);

      const outcome = await service.deliver(
        ['agent-1'],
        { kind: 'pooled', body: 'x', source: 'test', projectId: 'p1', senderName: 'A' },
        {},
      );

      expect(outcome.results).toEqual([
        { agentId: 'agent-1', status: 'queued', messageId: 'log-entry-1' },
      ]);
    });

    it('handles partial failures across multiple recipients', async () => {
      const { service, resolver, launcher, messageEnqueue } = buildService();
      resolver.resolve.mockResolvedValue({ agentIds: ['agent-1', 'agent-2'] });
      launcher.ensureActiveSession.mockResolvedValue({
        sessionId: 'session-1',
        agentId: 'agent-1',
        projectId: 'p1',
        status: 'running',
        tmuxSessionId: 'tmux-1',
        startedAt: '2026-01-01T00:00:00.000Z',
        lastActivityAt: null,
      });
      messageEnqueue.enqueue
        .mockResolvedValueOnce([{ agentId: 'agent-1', status: 'delivered' }])
        .mockResolvedValueOnce([{ agentId: 'agent-2', status: 'failed', error: 'No session' }]);

      const outcome = await service.deliver(
        ['agent-1', 'agent-2'],
        { kind: 'mcp.direct', body: 'x', source: 'test', projectId: 'p1', senderName: 'A' },
        {},
      );

      expect(outcome.status).toBe('partial');
      expect(outcome.results[0].status).toBe('delivered');
      expect(outcome.results[1].status).toBe('failed');
    });

    it.each([
      ['pooled autonomous', { kind: 'pooled' as const }, true, false],
      ['agent MCP', { kind: 'mcp.direct' as const, senderType: 'agent' as const }, true, false],
      ['guest MCP', { kind: 'mcp.direct' as const, senderType: 'guest' as const }, true, false],
      ['explicit user', { kind: 'mcp.direct' as const, senderType: 'user' as const }, false, true],
      ['untyped MCP', { kind: 'mcp.direct' as const }, false, false],
    ])(
      'derives private prompt policy from structured identity for %s',
      async (_label, identity, deferWhileHumanTyping, humanPromptSubmit) => {
        const { service, messageEnqueue } = buildService();

        await service.deliver(
          ['agent-1'],
          {
            ...identity,
            body: 'message',
            source: 'opaque-source',
            projectId: 'p1',
            senderName: 'Sender',
          },
          {},
        );

        expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
          expect.objectContaining({ deferWhileHumanTyping, humanPromptSubmit }),
        ]);
      },
    );

    it.each([
      ['agent MCP', { kind: 'mcp.direct' as const, senderType: 'agent' as const }, false],
      ['explicit user', { kind: 'mcp.direct' as const, senderType: 'user' as const }, false],
      ['guest MCP', { kind: 'mcp.direct' as const, senderType: 'guest' as const }, true],
      ['automation custom text', { kind: 'pooled' as const }, false],
      ['automation event text', { kind: 'pooled' as const, outsideText: true }, true],
    ])('marks outside text for %s', async (_label, identity, outsideText) => {
      const { service, messageEnqueue } = buildService();

      await service.deliver(
        ['agent-1'],
        {
          ...identity,
          body: 'message',
          source: 'opaque-source',
          projectId: 'p1',
          senderName: 'Sender',
        },
        {},
      );

      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.objectContaining({ outsideText }),
      ]);
    });

    it('passes deliveryMode to the pool and exposes only its classified failure', async () => {
      const { service, messageEnqueue } = buildService();
      messageEnqueue.enqueue.mockResolvedValue([
        { agentId: 'agent-1', status: 'failed', error: 'DELIVERY_FAILED' },
      ]);

      const outcome = await service.deliver(
        ['agent-1'],
        {
          kind: 'mcp.project',
          body: 'idle delivery',
          source: 'test',
          projectId: 'p1',
          senderName: 'A',
        },
        { deliveryMode: 'on_idle', immediate: true },
      );

      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.objectContaining({ deliveryMode: 'on_idle', immediate: true }),
      ]);
      expect(outcome.results[0]).toEqual({
        agentId: 'agent-1',
        status: 'failed',
        error: 'DELIVERY_FAILED',
      });
    });

    it('delivers guest messages through GuestDeliveryService', async () => {
      const { service, guestDelivery } = buildService();

      const registration = {
        guestId: 'guest-1',
        sessionIdentity: '100 $0 1700000000',
        projectId: 'project-1',
        tmuxSessionId: 'guest-tmux',
        isCurrent: async () => true,
      };
      const result = await service.deliverToGuest(registration, 'hello', ['Escape']);

      expect(result).toEqual({ delivered: true });
      expect(guestDelivery.deliverToGuest).toHaveBeenCalledWith(
        { name: 'guest-tmux', registration },
        'hello',
        {
          submitKeys: ['Escape'],
        },
      );
    });
  });

  describe('deliverAgentMessage()', () => {
    const message = {
      kind: 'mcp.direct' as const,
      body: 'secret message body',
      source: 'mcp.send_message',
      projectId: 'project-1',
      senderName: 'Alpha',
      senderType: 'agent' as const,
      senderAgentId: 'sender-1',
    };

    it('publishes direct metadata with the raw delivery status and no message body', async () => {
      const { service, eventsService } = buildService();

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Beta' }],
        { routingKind: 'direct' },
        message,
        { submitKeys: ['Enter'] },
      );

      expect(outcome.status).toBe('queued');
      expect(eventsService.publish).toHaveBeenCalledTimes(1);
      expect(eventsService.publish).toHaveBeenCalledWith('agent.message.sent', {
        projectId: 'project-1',
        senderAgentId: 'sender-1',
        senderAgentName: 'Alpha',
        routingKind: 'direct',
        recipients: [{ agentId: 'agent-1', agentName: 'Beta', status: 'queued' }],
        recipientCount: 1,
        deliveryStatus: 'queued',
      });
      expect(eventsService.publish.mock.calls[0][1]).not.toHaveProperty('body');
      expect(eventsService.publish.mock.calls[0][1]).not.toHaveProperty('message');
    });

    it('publishes explicit-group metadata in descriptor order with exact statuses', async () => {
      const { service, resolver, messageEnqueue, eventsService } = buildService();
      resolver.resolve.mockResolvedValue({ agentIds: ['agent-1', 'agent-2'] });
      messageEnqueue.enqueue
        .mockResolvedValueOnce([{ agentId: 'agent-1', status: 'delivered' }])
        .mockResolvedValueOnce([{ agentId: 'agent-2', status: 'unconfirmed' }]);

      const outcome = await service.deliverAgentMessage(
        [
          { agentId: 'agent-1', agentName: 'Beta' },
          { agentId: 'agent-2', agentName: 'Gamma' },
        ],
        { routingKind: 'group', groupKind: 'explicit' },
        message,
      );

      expect(outcome.status).toBe('unconfirmed');
      expect(eventsService.publish).toHaveBeenCalledWith(
        'agent.message.sent',
        expect.objectContaining({
          routingKind: 'group',
          groupKind: 'explicit',
          recipients: [
            { agentId: 'agent-1', agentName: 'Beta', status: 'delivered' },
            { agentId: 'agent-2', agentName: 'Gamma', status: 'unconfirmed' },
          ],
          recipientCount: 2,
          deliveryStatus: 'unconfirmed',
        }),
      );
    });

    it('publishes team-group metadata including the team delivery mode', async () => {
      const { service, eventsService } = buildService();

      await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Lead' }],
        {
          routingKind: 'group',
          groupKind: 'team',
          teamId: 'team-1',
          teamName: 'Builders',
          teamDeliveryMode: 'lead',
        },
        message,
      );

      expect(eventsService.publish).toHaveBeenCalledWith(
        'agent.message.sent',
        expect.objectContaining({
          routingKind: 'group',
          groupKind: 'team',
          teamId: 'team-1',
          teamName: 'Builders',
          teamDeliveryMode: 'lead',
          recipientCount: 1,
        }),
      );
    });

    it('keeps target delivery scope while publishing one source-scoped project event', async () => {
      const { service, launcher, messageEnqueue, eventsService } = buildService();
      const sourceProjectId = '11111111-2222-4333-8444-555555555555';
      const targetProjectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Target Owner' }],
        {
          routingKind: 'project',
          sourceProjectId,
          sourceProjectName: 'Source Project',
          targetProjectId,
          targetProjectName: 'Target Project',
        },
        {
          kind: 'mcp.project',
          body: 'secret project message',
          source: 'mcp.send_message',
          projectId: targetProjectId,
          senderName: 'Source Owner',
          senderType: 'agent',
          senderAgentId: 'sender-1',
          sourceProjectId,
          sourceProjectName: 'Source Project',
        },
      );

      expect(outcome.status).toBe('queued');
      expect(launcher.ensureActiveSession).toHaveBeenCalledWith('agent-1', targetProjectId);
      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.objectContaining({
          agentId: 'agent-1',
          projectId: targetProjectId,
          source: 'mcp.send_message',
          failureDisclosure: 'project-safe',
        }),
      ]);
      expect(eventsService.publish).toHaveBeenCalledTimes(1);
      expect(eventsService.publish).toHaveBeenCalledWith('agent.message.sent', {
        projectId: sourceProjectId,
        senderAgentId: 'sender-1',
        senderAgentName: 'Source Owner',
        routingKind: 'project',
        sourceProjectId,
        sourceProjectName: 'Source Project',
        targetProjectId,
        targetProjectName: 'Target Project',
        recipients: [{ agentId: 'agent-1', agentName: 'Target Owner', status: 'queued' }],
        recipientCount: 1,
        deliveryStatus: 'queued',
      });
      expect(eventsService.publish.mock.calls[0][1]).not.toHaveProperty('body');
    });

    it('leaves direct delivery on the default disclosure policy', async () => {
      const { service, messageEnqueue } = buildService();

      await service.deliver(
        ['agent-1'],
        {
          kind: 'mcp.direct',
          body: 'message',
          source: 'mcp.send_message',
          projectId: 'project-1',
          senderName: 'Source Owner',
        },
        {},
      );

      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.not.objectContaining({ failureDisclosure: expect.anything() }),
      ]);
    });

    it('uses the target project for active-session lookup on deliver-only project sends', async () => {
      const { service, launcher, activeSessionLookup, messageEnqueue } = buildService();
      const sourceProjectId = '11111111-2222-4333-8444-555555555555';
      const targetProjectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Target Owner' }],
        {
          routingKind: 'project',
          sourceProjectId,
          sourceProjectName: 'Source Project',
          targetProjectId,
          targetProjectName: 'Target Project',
        },
        {
          kind: 'mcp.project',
          body: 'message',
          source: 'mcp.send_message',
          projectId: targetProjectId,
          senderName: 'Source Owner',
          senderAgentId: 'sender-1',
          sourceProjectId,
          sourceProjectName: 'Source Project',
        },
        { requireActiveSession: true },
      );

      expect(activeSessionLookup.getActiveSession).toHaveBeenCalledWith('agent-1', targetProjectId);
      expect(launcher.ensureActiveSession).not.toHaveBeenCalled();
      expect(messageEnqueue.enqueue).toHaveBeenCalledWith([
        expect.objectContaining({ projectId: targetProjectId }),
      ]);
    });

    it('returns a stable project delivery failure without exposing path-bearing errors', async () => {
      const { service, launcher, eventsService } = buildService();
      (jest.spyOn(Logger.prototype, 'error') as jest.SpyInstance).mockClear();
      launcher.ensureActiveSession.mockRejectedValueOnce(
        new Error('ENOENT: missing /private/source/project/provider-bin'),
      );
      const sourceProjectId = '11111111-2222-4333-8444-555555555555';
      const targetProjectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Target Owner' }],
        {
          routingKind: 'project',
          sourceProjectId,
          sourceProjectName: 'Source Project',
          targetProjectId,
          targetProjectName: 'Target Project',
        },
        {
          kind: 'mcp.project',
          body: 'message',
          source: 'mcp.send_message',
          projectId: targetProjectId,
          senderName: 'Source Owner',
          senderAgentId: 'sender-1',
          sourceProjectId,
          sourceProjectName: 'Source Project',
        },
      );

      expect(outcome).toEqual({
        status: 'failed',
        results: [{ agentId: 'agent-1', status: 'failed', error: 'DELIVERY_FAILED' }],
      });
      expect(JSON.stringify(outcome)).not.toContain('/private/source/project');
      expect(Logger.prototype.error).toHaveBeenCalledWith({
        code: 'DELIVERY_FAILED',
        agentId: 'agent-1',
        projectId: targetProjectId,
      });
      expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain(
        '/private/source/project',
      );
      expect(eventsService.publish).toHaveBeenCalledTimes(1);
      expect(eventsService.publish.mock.calls[0][1]).not.toHaveProperty('body');
    });

    it('logs a stable code when project event publication fails', async () => {
      const { service, eventsService } = buildService();
      eventsService.publish.mockRejectedValueOnce(
        new Error('EACCES: /private/source/project/event-log'),
      );
      (jest.spyOn(Logger.prototype, 'error') as jest.SpyInstance).mockClear();
      const sourceProjectId = '11111111-2222-4333-8444-555555555555';
      const targetProjectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Target Owner' }],
        {
          routingKind: 'project',
          sourceProjectId,
          sourceProjectName: 'Source Project',
          targetProjectId,
          targetProjectName: 'Target Project',
        },
        {
          kind: 'mcp.project',
          body: 'message',
          source: 'mcp.send_message',
          projectId: targetProjectId,
          senderName: 'Source Owner',
          senderAgentId: 'sender-1',
          sourceProjectId,
          sourceProjectName: 'Source Project',
        },
      );

      expect(outcome.status).toBe('queued');
      expect(Logger.prototype.error).toHaveBeenCalledWith({
        senderAgentId: 'sender-1',
        descriptorAgentIds: ['agent-1'],
        resultAgentIds: ['agent-1'],
        error: 'EVENT_PUBLISH_FAILED',
      });
      expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain(
        '/private/source/project',
      );
    });

    it('returns the unchanged outcome when event publication fails', async () => {
      const { service, eventsService } = buildService();
      eventsService.publish.mockRejectedValueOnce(new Error('event store unavailable'));
      (jest.spyOn(Logger.prototype, 'error') as jest.SpyInstance).mockClear();

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Beta' }],
        { routingKind: 'direct' },
        message,
      );

      expect(outcome).toEqual({
        status: 'queued',
        results: [{ agentId: 'agent-1', status: 'queued' }],
      });
      expect(eventsService.publish).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalledWith({
        senderAgentId: 'sender-1',
        descriptorAgentIds: ['agent-1'],
        resultAgentIds: ['agent-1'],
        error: 'event store unavailable',
      });
      expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain(
        message.body,
      );
    });

    it('does not publish or fabricate a status when descriptors and results mismatch', async () => {
      const { service, resolver, eventsService } = buildService();
      resolver.resolve.mockResolvedValue({ agentIds: [] });
      (jest.spyOn(Logger.prototype, 'error') as jest.SpyInstance).mockClear();

      const outcome = await service.deliverAgentMessage(
        [{ agentId: 'agent-1', agentName: 'Beta' }],
        { routingKind: 'direct' },
        message,
      );

      expect(outcome).toEqual({ status: 'delivered', results: [] });
      expect(eventsService.publish).not.toHaveBeenCalled();
      expect(Logger.prototype.error).toHaveBeenCalledWith({
        senderAgentId: 'sender-1',
        descriptorAgentIds: ['agent-1'],
        resultAgentIds: [],
        error: 'Agent descriptor and delivery result IDs do not reconcile',
      });
    });

    it('keeps generic delivery event-free', async () => {
      const { service, eventsService } = buildService();

      await service.deliver(['agent-1'], message);

      expect(eventsService.publish).not.toHaveBeenCalled();
    });

    it('keeps empty agent-only delivery event-free', async () => {
      const { service, resolver, eventsService } = buildService();
      resolver.resolve.mockResolvedValue({ agentIds: [] });

      const outcome = await service.deliverAgentMessage(
        [],
        { routingKind: 'group', groupKind: 'explicit' },
        message,
      );

      expect(outcome).toEqual({ status: 'delivered', results: [] });
      expect(eventsService.publish).not.toHaveBeenCalled();
    });
  });
});
