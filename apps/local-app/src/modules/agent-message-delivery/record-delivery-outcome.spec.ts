import { AGENT_DISABLED_DELIVERY_ERROR } from '../sessions/services/message-pool.types';
import { aggregateDeliveryStatus } from './delivery-outcome';
import type { RecipientResult } from './dtos/delivery.types';
import { recordDeliveryOutcome } from './record-delivery-outcome';

const recipient = (status: RecipientResult['status'], error?: string): RecipientResult => ({
  agentId: `agent-${status}`,
  status,
  error,
});
const disabled = recipient('failed', AGENT_DISABLED_DELIVERY_ERROR);

describe('recordDeliveryOutcome', () => {
  it.each<[string, RecipientResult[], 'ok' | 'fail' | 'nothing']>([
    ['delivered', [recipient('delivered')], 'ok'],
    ['queued', [recipient('queued')], 'ok'],
    ['unconfirmed', [recipient('unconfirmed')], 'ok'],
    ['failed', [recipient('failed', 'SESSION_NOT_RUNNING')], 'fail'],
    ['partly failed', [recipient('delivered'), recipient('failed', 'boom')], 'fail'],
    ['delivered beside a disabled agent', [recipient('delivered'), disabled], 'ok'],
    ['only for a disabled agent', [disabled], 'nothing'],
    ['without any recipient', [], 'nothing'],
  ])('records a notice that is %s', async (_case, results, expected) => {
    const eventLogService = {
      recordHandledOk: jest.fn(),
      recordHandledFail: jest.fn(),
    };
    const logger = { log: jest.fn(), error: jest.fn(), debug: jest.fn() };

    await recordDeliveryOutcome(
      { eventLogService, logger },
      {
        eventId: 'event',
        handler: 'Handler',
        startedAt: new Date().toISOString(),
        result: { status: aggregateDeliveryStatus(results), results },
        logContext: {},
        successMessage: 'sent',
        failureMessage: 'failed',
      },
    );

    expect([
      eventLogService.recordHandledOk.mock.calls.length,
      eventLogService.recordHandledFail.mock.calls.length,
    ]).toEqual([expected === 'ok' ? 1 : 0, expected === 'fail' ? 1 : 0]);
  });
});
