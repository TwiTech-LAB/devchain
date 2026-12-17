import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { EventLogService } from '../services/event-log.service';
import type { EventLogListResult } from '../dtos/event-log.dto';

// HTTP injection proves the wire contract: the status values the route accepts and the handler
// status each listed row carries.
describe('Event log API', () => {
  let api: ApiTestApp;
  let skippedEvent: string;
  let failedEvent: string;
  let legacyEvent: string;

  beforeAll(async () => {
    api = await createApiTestApp();
    const log = api.app.get(EventLogService);
    const record = async (name: string) =>
      (await log.recordPublished({ name, payload: { ownerProjectId: 'p-1' } })).id;

    skippedEvent = await record('fixture.skipped');
    await log.recordHandled({
      eventId: skippedEvent,
      handler: 'SubscriberExecutorService:execute',
      status: 'skipped',
      detail: { skipped: true, skipReason: 'epic_status', skipCount: 2, trackId: null },
    });
    failedEvent = await record('fixture.failed');
    await log.recordHandledFail({
      eventId: failedEvent,
      handler: 'SubscriberExecutorService:execute',
      detail: { skipped: true, skipReason: 'session_error', error: 'Session s-1 not found' },
    });
    legacyEvent = await record('fixture.legacy');
    await log.recordHandledFail({
      eventId: legacyEvent,
      handler: 'SubscriberExecutorService:execute',
      detail: { success: false, skipped: true, skipReason: 'cooldown' },
    });
  });

  afterAll(async () => {
    await api?.close();
  });

  async function list(query: string): Promise<EventLogListResult> {
    const response = await api.app.inject({ method: 'GET', url: `/api/events?${query}` });
    expect(response.statusCode).toBe(200);
    return response.json<EventLogListResult>();
  }

  it('filters by skipped and returns each handler with its listed status', async () => {
    const skipped = await list('status=skipped');

    expect(skipped.items.map((item) => item.id).sort()).toEqual([skippedEvent, legacyEvent].sort());
    expect(skipped.total).toBe(2);
    expect(skipped.items.flatMap((item) => item.handlers.map((h) => h.status))).toEqual([
      'skipped',
      'skipped',
    ]);
    expect(skipped.items.find((item) => item.id === skippedEvent)?.handlers[0].detail).toEqual({
      skipped: true,
      skipReason: 'epic_status',
      skipCount: 2,
      trackId: null,
    });
  });

  it('keeps a flagged real error under failure only', async () => {
    const failed = await list('status=failure');

    expect(failed.items.map((item) => item.id)).toEqual([failedEvent]);
    expect(failed.items[0].handlers[0]).toMatchObject({ status: 'failure' });
  });

  it('rejects an unknown status value', async () => {
    const response = await api.app.inject({ method: 'GET', url: '/api/events?status=skip' });

    expect(response.statusCode).toBe(400);
  });
});
