import type { LoggerService } from '@nestjs/common';
import type { EventLogService } from '../events/services/event-log.service';
import { withoutDisabledRecipients } from './delivery-outcome';
import type { DeliveryOutcome, RecipientResult } from './dtos/delivery.types';

const SAFE_DELIVERY_ERROR_CODES = [
  'SESSION_NOT_RUNNING',
  'SESSION_NOT_FOUND',
  'SESSION_LAUNCH_FAILED',
  'DELIVERY_FAILED',
] as const;

type SafeDeliveryErrorCode = (typeof SAFE_DELIVERY_ERROR_CODES)[number];

type DeliveryHandlerDetail = {
  readonly poolStatus: DeliveryOutcome['status'];
  readonly recipientCount?: number;
  readonly failedCount?: number;
  readonly failedAgentIds?: readonly string[];
  readonly errorCode?: SafeDeliveryErrorCode;
};

const SAFE_DELIVERY_ERROR_CODE_SET = new Set<string>(SAFE_DELIVERY_ERROR_CODES);
const SESSION_LAUNCH_ERROR_PATTERN = /^Unable to ensure active session for agent \S+$/;

/** A code that is safe to store: an error message can hold paths or message text. */
export function classifyDeliveryErrorCode(error: unknown): SafeDeliveryErrorCode {
  const { message, code } =
    typeof error === 'string'
      ? { message: error, code: undefined }
      : ((error ?? {}) as { message?: unknown; code?: unknown });
  if (typeof message === 'string') {
    if (SAFE_DELIVERY_ERROR_CODE_SET.has(message)) return message as SafeDeliveryErrorCode;
    if (SESSION_LAUNCH_ERROR_PATTERN.test(message)) return 'SESSION_LAUNCH_FAILED';
  }
  return typeof code === 'string' && SAFE_DELIVERY_ERROR_CODE_SET.has(code)
    ? (code as SafeDeliveryErrorCode)
    : 'DELIVERY_FAILED';
}

function aggregateErrorCode(results: readonly RecipientResult[]): SafeDeliveryErrorCode {
  const codes = new Set(results.map((recipient) => classifyDeliveryErrorCode(recipient.error)));
  return codes.size === 1 ? [...codes][0] : 'DELIVERY_FAILED';
}

function buildDeliveryDetail(result: DeliveryOutcome): DeliveryHandlerDetail {
  if (result.status !== 'failed' && result.status !== 'partial') {
    return { poolStatus: result.status };
  }

  const failedResults = result.results.filter((recipient) => recipient.status === 'failed');
  return {
    poolStatus: result.status,
    recipientCount: result.results.length,
    failedCount: failedResults.length,
    failedAgentIds: failedResults.map((recipient) => recipient.agentId),
    errorCode: aggregateErrorCode(failedResults),
  };
}

/**
 * Records what a notice delivery did in the event log. `deliver()` returns a failed status and
 * does not throw. A notice that no recipient could be tried for gets no record.
 */
export async function recordDeliveryOutcome(
  {
    eventLogService,
    logger,
  }: {
    eventLogService: Pick<EventLogService, 'recordHandledOk' | 'recordHandledFail'>;
    logger: Pick<LoggerService, 'log' | 'error' | 'debug'>;
  },
  params: {
    eventId: string | undefined;
    handler: string;
    startedAt: string;
    result: DeliveryOutcome;
    logContext: Record<string, unknown>;
    successMessage: string;
    failureMessage: string;
  },
): Promise<void> {
  const result = withoutDisabledRecipients(params.result);
  if (result.results.length === 0) {
    logger.debug?.(
      params.logContext,
      params.result.results.length > 0
        ? 'Skipping notification: recipient agent is disabled'
        : 'Skipping notification: no recipient',
    );
    return;
  }
  const detail = buildDeliveryDetail(result);
  const failed = result.status === 'failed' || result.status === 'partial';

  if (params.eventId) {
    const recordParams = {
      eventId: params.eventId,
      handler: params.handler,
      detail,
      startedAt: params.startedAt,
      endedAt: new Date().toISOString(),
    };
    if (failed) {
      await eventLogService.recordHandledFail(recordParams);
    } else {
      await eventLogService.recordHandledOk(recordParams);
    }
  }

  if (failed) {
    logger.error({ ...params.logContext, ...detail }, params.failureMessage);
    return;
  }

  logger.log({ ...params.logContext, poolStatus: result.status }, params.successMessage);
}
