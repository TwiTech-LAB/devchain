import { operatorExecution } from '../../../common/http/operator-request';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql, type Column, type SQL } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { createLogger } from '../../../common/logging/logger';
import type {
  EventHandlerLogDto,
  EventHandlerStatus,
  EventLogDto,
  EventLogListFilters,
  EventLogListResult,
} from '../dtos/event-log.dto';
import { transientEventNames } from '../catalog';
import { EventsStreamService } from './events-stream.service';
import { CommittedEventStore } from './committed-event.store';
import type { PreparedEvent } from './durable-event-registry.service';

const logger = createLogger('EventLogService');
const EVENT_RETENTION_MS = 30 * 86_400_000;
const EVENT_CLEANUP_BATCH_SIZE = 100;
const EVENT_CLEANUP_CATCH_UP_MS = 5_000;
const EVENT_CLEANUP_MAINTENANCE_MS = 86_400_000;
const EVENT_CLEANUP_RETRY_MS = 60_000;

function safeStringify(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value);
  } catch (error) {
    logger.warn({ error }, 'Failed to serialize value for event log');
    return JSON.stringify({ error: 'unserializable', message: String(error) });
  }
}

type EventHandlerColumns = Record<'status' | 'handler' | 'deliveryKey' | 'detail', Column>;

/**
 * The status a diagnostic handler row is listed with. Before `skipped` existed, the executor
 * stored a cooldown skip as `failure`; only such a row, with valid JSON detail holding boolean
 * `skipped: true`, `skipReason: "cooldown"` and no `error`, reads as `skipped`. Stored rows are
 * never rewritten. The inner CASE keeps `json_type` away from invalid JSON, which it rejects.
 */
function listedHandlerStatus(h: EventHandlerColumns): SQL<string> {
  return sql<string>`CASE WHEN ${h.status} = 'failure'
      AND ${h.handler} = 'SubscriberExecutorService:execute'
      AND ${h.deliveryKey} IS NULL
      AND CASE WHEN json_valid(${h.detail}) THEN
        json_type(${h.detail}, '$.skipped') = 'true'
        AND json_type(${h.detail}, '$.skipReason') = 'text'
        AND json_extract(${h.detail}, '$.skipReason') = 'cooldown'
        AND json_type(${h.detail}, '$.error') IS NULL
      ELSE 0 END
    THEN 'skipped' ELSE ${h.status} END`;
}

// Catalog events use projectId. Older records can use ownerProjectId. Inspect both
// keys so duplicate keys and conflicting aliases cannot disagree with JSON.parse.
function eventOwner(payload: Column): SQL<string | null> {
  return sql<string | null>`(
    SELECT CASE WHEN count(*) = count(DISTINCT key)
      AND min(type = 'text') AND min(atom) = max(atom) AND length(trim(min(atom))) > 0
      THEN min(atom) END
    FROM json_each(CASE WHEN json_valid(${payload}) THEN ${payload} END)
    WHERE key IN ('projectId', 'ownerProjectId')
  )`;
}

function safeParse(value: string | null): unknown {
  if (value === null) {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch (error) {
    logger.warn({ error, value }, 'Failed to parse stored JSON; returning raw string');
    return value;
  }
}

@Injectable()
export class EventLogService implements OnModuleInit, OnModuleDestroy {
  private cleanupTimer?: NodeJS.Timeout;
  private destroyed = false;

  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    private readonly eventsStreamService: EventsStreamService,
    private readonly committedEventStore: CommittedEventStore,
  ) {}

  async onModuleInit(): Promise<void> {
    this.destroyed = false;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }

    await this.runCleanupBatchAndScheduleNext();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  async cleanupExpiredEvents(): Promise<number> {
    const cutoffIso = new Date(Date.now() - EVENT_RETENTION_MS).toISOString();
    const { events, eventHandlers } = await import('../../storage/db/schema');
    const { and, eq, inArray, isNotNull, lt, notExists } = await import('drizzle-orm');

    const transientResult = await this.db
      .delete(events)
      .where(inArray(events.name, [...transientEventNames]))
      .limit(EVENT_CLEANUP_BATCH_SIZE);
    const transientDeleted = transientResult.changes;
    const remaining = EVENT_CLEANUP_BATCH_SIZE - transientDeleted;
    if (remaining === 0) {
      return transientDeleted;
    }

    const agedResult = await this.db
      .delete(events)
      .where(
        and(
          lt(events.publishedAt, cutoffIso),
          notExists(
            this.db
              .select({ id: eventHandlers.id })
              .from(eventHandlers)
              .where(
                and(
                  eq(eventHandlers.eventId, events.id),
                  isNotNull(eventHandlers.deliveryKey),
                  inArray(eventHandlers.status, ['pending', 'running', 'retry']),
                ),
              ),
          ),
        ),
      )
      .limit(remaining);
    return transientDeleted + agedResult.changes;
  }

  private async runCleanupBatchAndScheduleNext(): Promise<void> {
    let delayMs: number;
    try {
      const deletedCount = await this.cleanupExpiredEvents();
      if (this.destroyed) {
        return;
      }
      delayMs =
        deletedCount === EVENT_CLEANUP_BATCH_SIZE
          ? EVENT_CLEANUP_CATCH_UP_MS
          : EVENT_CLEANUP_MAINTENANCE_MS;
    } catch (error) {
      if (this.destroyed) {
        return;
      }
      logger.warn({ error }, 'Failed event retention cleanup batch');
      delayMs = EVENT_CLEANUP_RETRY_MS;
    }

    if (this.destroyed) {
      return;
    }
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      void this.runCleanupBatchAndScheduleNext();
    }, delayMs);
    this.cleanupTimer.unref?.();
  }

  async recordPublished(params: {
    name: string;
    payload: unknown;
    requestId?: string | null;
    publishedAt?: string;
    id?: string;
  }): Promise<{ id: string; publishedAt: string }> {
    const eventId = params.id ?? randomUUID();
    const publishedAt = params.publishedAt ?? new Date().toISOString();
    const prepared = {
      id: eventId,
      name: params.name,
      payload: params.payload,
      requestId: params.requestId ?? null,
      publishedAt,
    } as PreparedEvent;
    await this.recordPrepared(prepared);
    return { id: eventId, publishedAt };
  }

  async recordPrepared(event: PreparedEvent): Promise<void> {
    await this.committedEventStore.appendCommitted(event);

    this.announceCommitted(event);
  }

  announceCommitted(event: PreparedEvent): void {
    this.eventsStreamService.broadcastEventCreated({
      id: event.id,
      name: event.name,
      publishedAt: event.publishedAt,
      requestId: event.requestId,
      payload: event.payload,
    });

    logger.debug({ eventId: event.id, name: event.name }, 'Recorded published event');
  }

  async recordHandledOk(params: {
    eventId: string;
    handler: string;
    detail?: unknown;
    startedAt?: string;
    endedAt?: string;
  }): Promise<{ id: string }> {
    return this.recordHandled({
      ...params,
      status: 'success',
    });
  }

  async recordHandledFail(params: {
    eventId: string;
    handler: string;
    detail?: unknown;
    startedAt?: string;
    endedAt?: string;
  }): Promise<{ id: string }> {
    return this.recordHandled({
      ...params,
      status: 'failure',
    });
  }

  /** Stores one diagnostic handler row, then broadcasts the same status. */
  async recordHandled(params: {
    eventId: string;
    handler: string;
    status: EventHandlerStatus;
    detail?: unknown;
    startedAt?: string;
    endedAt?: string;
  }): Promise<{ id: string }> {
    const { eventHandlers } = await import('../../storage/db/schema');
    const handlerId = randomUUID();
    const nowIso = new Date().toISOString();
    const startedAt = params.startedAt ?? nowIso;
    const endedAt = params.endedAt ?? nowIso;

    await this.db.insert(eventHandlers).values({
      id: handlerId,
      eventId: params.eventId,
      handler: params.handler,
      status: params.status,
      detail: safeStringify(params.detail),
      startedAt,
      endedAt,
    });

    logger.debug(
      { handlerId, eventId: params.eventId, handler: params.handler, status: params.status },
      'Recorded event handler entry',
    );

    this.eventsStreamService.broadcastHandlerResult({
      id: handlerId,
      eventId: params.eventId,
      handler: params.handler,
      status: params.status,
      detail: params.detail ?? null,
      startedAt,
      endedAt,
    });
    return { id: handlerId };
  }

  async listEvents(filters: EventLogListFilters): Promise<EventLogListResult> {
    const { events, eventHandlers } = await import('../../storage/db/schema');
    const { and, eq, exists, gte, lte, inArray, isNull, desc } = await import('drizzle-orm');
    const { alias } = await import('drizzle-orm/sqlite-core');
    const { safeJsonFieldEquals } = await import('../../storage/db/sqlite-json');

    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;

    const eventConditions: SQL<unknown>[] = [];
    const execution = operatorExecution('events.list');
    const scope = execution?.filter;
    const owner = eventOwner(events.payloadJson);
    if (filters.ownerProjectId) {
      const allowed = !scope || scope.projectIds.includes(filters.ownerProjectId);
      eventConditions.push(allowed ? eq(owner, filters.ownerProjectId) : sql`false`);
    } else if (scope) {
      const allowed = sql`(SELECT value FROM json_each(${JSON.stringify(scope.projectIds)}))`;
      eventConditions.push(inArray(owner, allowed));
    }
    if (filters.name) {
      eventConditions.push(eq(events.name, filters.name));
    }
    if (filters.actorId) {
      eventConditions.push(safeJsonFieldEquals(events.payloadJson, '$.actor.id', filters.actorId));
    }
    if (filters.from) {
      eventConditions.push(gte(events.publishedAt, filters.from));
    }
    if (filters.to) {
      eventConditions.push(lte(events.publishedAt, filters.to));
    }

    // One diagnostic row must match both the handler and the status filter.
    if (filters.handler || filters.status) {
      const h = alias(eventHandlers, 'filtered_handler');
      const handlerConditions: SQL<unknown>[] = [eq(h.eventId, events.id), isNull(h.deliveryKey)];
      if (filters.handler) {
        handlerConditions.push(eq(h.handler, filters.handler));
      }
      if (filters.status) {
        handlerConditions.push(sql`${listedHandlerStatus(h)} = ${filters.status}`);
      }
      eventConditions.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(h)
            .where(and(...handlerConditions)),
        ),
      );
    }

    const whereClause =
      eventConditions.length > 1 ? and(...eventConditions) : (eventConditions[0] ?? undefined);

    const eventRows: (typeof events.$inferSelect)[] = [];
    let total = 0;
    if (execution) {
      // Read bounded batches in stable order. Only eligible historical rows advance
      // the public offset or contribute to the total.
      const eligible = execution.eventFilter();
      const batchSize = 256;
      let cursor: SQL | undefined;
      for (;;) {
        const batch = this.db
          .select()
          .from(events)
          .where(and(whereClause, cursor))
          .orderBy(desc(events.publishedAt), desc(events.id))
          .limit(batchSize)
          .all();
        for (const row of batch) {
          if (!eligible(row.name, safeParse(row.payloadJson))) continue;
          if (total >= offset && eventRows.length < limit) eventRows.push(row);
          total++;
        }
        if (batch.length < batchSize) break;
        const last = batch[batch.length - 1];
        cursor = sql`(${events.publishedAt}, ${events.id}) < (${last.publishedAt}, ${last.id})`;
      }
    } else {
      const result = await this.db
        .select({ count: sql<number>`count(*)` })
        .from(events)
        .where(whereClause);
      total = Number(result[0]?.count ?? 0);
      eventRows.push(
        ...(await this.db
          .select()
          .from(events)
          .where(whereClause)
          .orderBy(desc(events.publishedAt))
          .limit(limit)
          .offset(offset)),
      );
    }

    const eventIds = eventRows.map((row) => row.id);
    const handlerRows: {
      id: string;
      eventId: string;
      handler: string;
      status: string;
      detail: string | null;
      startedAt: string;
      endedAt: string | null;
    }[] =
      eventIds.length > 0
        ? await this.db
            .select({
              id: eventHandlers.id,
              eventId: eventHandlers.eventId,
              handler: eventHandlers.handler,
              status: listedHandlerStatus(eventHandlers),
              detail: eventHandlers.detail,
              startedAt: eventHandlers.startedAt,
              endedAt: eventHandlers.endedAt,
            })
            .from(eventHandlers)
            .where(and(inArray(eventHandlers.eventId, eventIds), isNull(eventHandlers.deliveryKey)))
            .orderBy(eventHandlers.startedAt)
        : [];

    const handlersByEvent = handlerRows.reduce<Record<string, EventHandlerLogDto[]>>((acc, row) => {
      const existing = acc[row.eventId] ?? [];
      existing.push({
        id: row.id,
        eventId: row.eventId,
        handler: row.handler,
        status: row.status as EventHandlerStatus,
        detail: safeParse(row.detail),
        startedAt: row.startedAt,
        endedAt: row.endedAt,
      });
      acc[row.eventId] = existing;
      return acc;
    }, {});

    const items: EventLogDto[] = eventRows.map((row) => ({
      id: row.id,
      name: row.name,
      payload: safeParse(row.payloadJson),
      requestId: row.requestId ?? null,
      publishedAt: row.publishedAt,
      handlers: handlersByEvent[row.id] ?? [],
    }));

    return {
      items,
      total,
      limit,
      offset,
    };
  }
}
