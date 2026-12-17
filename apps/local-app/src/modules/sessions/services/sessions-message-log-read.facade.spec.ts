import { MessageLogService } from './message-log.service';
import { SessionsMessageLogReadFacade } from './sessions-message-log-read.facade';
import type { MessageLogEntry } from './message-pool.types';

const AGENT_ID = 'agent-1';
const PROJECT_ID = 'project-1';

function entry(over: Partial<MessageLogEntry>): MessageLogEntry {
  return {
    id: over.id ?? 'log-1',
    timestamp: over.timestamp ?? 100,
    projectId: PROJECT_ID,
    agentId: AGENT_ID,
    agentName: 'Coder',
    text: over.text ?? 'hi',
    source: over.source ?? 'mobile',
    status: over.status ?? 'delivered',
    immediate: true,
    ...over,
  };
}

describe('SessionsMessageLogReadFacade', () => {
  // The in-memory ledger exercises scope filtering without database or terminal setup.
  function build(log: MessageLogEntry[]) {
    const messageLog = new MessageLogService();
    for (const row of log) messageLog.addEntry(row);
    return new SessionsMessageLogReadFacade(messageLog);
  }

  it('returns only requested clientMessageIds, scoped to mobile, projected to the wire shape', () => {
    const facade = build([
      entry({ id: 'l1', clientMessageId: 'c1', status: 'delivered', deliveredAt: 200 }),
      entry({ id: 'l2', clientMessageId: 'c2', status: 'queued' }),
      entry({ id: 'l3', clientMessageId: 'c3' }),
      entry({ id: 'l4', clientMessageId: 'c1', source: 'rest' }),
      entry({ id: 'l5', clientMessageId: 'c1', agentId: 'other-agent' }),
      entry({ id: 'l6', clientMessageId: 'c1', projectId: 'other-project' }),
    ]);

    const result = facade.queryPendingMobile(AGENT_ID, PROJECT_ID, ['c1', 'c2']);

    expect(result).toEqual([
      {
        messageId: 'l2',
        clientMessageId: 'c2',
        text: 'hi',
        status: 'queued',
        timestamp: 100,
      },
      {
        messageId: 'l1',
        clientMessageId: 'c1',
        text: 'hi',
        status: 'delivered',
        timestamp: 100,
        deliveredAt: 200,
      },
    ]);
  });

  it('drops mobile entries that carry no clientMessageId', () => {
    const facade = build([entry({ id: 'l1', clientMessageId: undefined })]);
    expect(facade.queryPendingMobile(AGENT_ID, PROJECT_ID, ['c1'])).toEqual([]);
  });

  it('projects failureCode when present', () => {
    const facade = build([
      entry({
        id: 'l1',
        clientMessageId: 'c1',
        status: 'failed',
        failureCode: 'no_active_session',
      }),
    ]);
    expect(facade.queryPendingMobile(AGENT_ID, PROJECT_ID, ['c1'])[0]).toMatchObject({
      status: 'failed',
      failureCode: 'no_active_session',
    });
  });
});
