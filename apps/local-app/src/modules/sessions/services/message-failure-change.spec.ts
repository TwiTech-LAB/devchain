import { NotFoundError } from '../../../common/errors/error-types';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { Agent } from '../../storage/models/domain.models';
import { recordMessageFailure, type MessageFailure } from './message-failure-change';

const OWN = { id: 'own-agent', projectId: 'project', trackId: 'own-track' };
const PEER = { id: 'own-peer', projectId: 'project', trackId: 'peer-track' };
const FOREIGN = { id: 'foreign-agent', projectId: 'other', trackId: 'foreign-track' };

// Layer: backend unit. The agent rows are the only input besides the message, and a failed row
// lookup cannot be produced for one agent over a real database.
describe('recordMessageFailure', () => {
  const lookup = {
    getAgentSync: (id: string): Agent => {
      if (id === 'broken-agent') throw new Error('database is locked');
      const agent = [OWN, PEER, FOREIGN].find((row) => row.id === id);
      if (!agent) throw new NotFoundError('Agent', id);
      return agent as Agent;
    },
  };

  function record(sender: string, recipient: string, recipientProject = 'project') {
    const journal = new ProjectChangeJournal();
    const failure: MessageFailure = {
      outcome: 'failed',
      failure: 'tmux_error',
      origin: { projectId: 'project', sender },
      recipient: { agentId: recipient, projectId: recipientProject },
      messageId: 'message',
    };
    recordMessageFailure(journal, lookup, failure);
    const { generation } = journal.readAfter('project', null, 0);
    const { entries } = journal.readAfter('project', generation, 0);
    expect(entries).toHaveLength(1);
    const { ref, trackId, related, key } = entries[0];
    expect(ref).toBe(related?.recipient);
    expect(key).toBe(related?.messageId && 'message:message');
    return { trackId, ...related };
  }

  it.each(['operator', 'system', 'guest', 'deleted-agent', PEER.id])(
    'keeps the sender %s and the message',
    (sender) => {
      expect(record(sender, OWN.id)).toEqual({
        trackId: OWN.trackId,
        sender,
        recipient: OWN.id,
        messageId: 'message',
      });
    },
  );

  it('keeps a recipient that was deleted while its message waited', () => {
    expect(record(OWN.id, 'deleted-agent')).toEqual({
      trackId: null,
      sender: OWN.id,
      recipient: 'deleted-agent',
      messageId: 'message',
    });
  });

  it.each([
    ['foreign', FOREIGN.id],
    ['unreadable', 'broken-agent'],
  ])('records the outcome without the ID, the track and the message of a %s agent', (_, id) => {
    const other = 'other_project';
    expect(record(id, OWN.id)).toEqual({
      trackId: OWN.trackId,
      sender: other,
      recipient: OWN.id,
    });
    // The project of the message says that this recipient is the sender's own.
    expect(record(OWN.id, id)).toEqual({
      trackId: OWN.trackId,
      sender: OWN.id,
      recipient: other,
    });
    expect(record(id, id)).toEqual({ trackId: null, sender: other, recipient: other });
  });

  it('hides a deleted recipient of a cross-project message', () => {
    expect(record(OWN.id, 'deleted-agent', 'other')).toEqual({
      trackId: OWN.trackId,
      sender: OWN.id,
      recipient: 'other_project',
    });
  });
});
