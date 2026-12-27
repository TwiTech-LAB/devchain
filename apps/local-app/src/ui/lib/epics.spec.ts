import { QueryClient } from '@tanstack/react-query';
import { createOpenEpicInvalidationRegistry, epicQueryKeys } from './epics';
import { dispatchRealtimeEnvelope } from './realtime-invalidation-registry';

// Layer: UI unit. A real QueryClient and the frames that the server sends prove
// the refresh rules; the page spec proves the socket wiring end to end.
describe('createOpenEpicInvalidationRegistry', () => {
  const EPICS = 'project/project-1/epics';
  const STATE = 'project/project-1/state';
  const OPEN = 'epic-1';

  function staleAfter(topic: string, type: string, payload: Record<string, unknown>) {
    const client = new QueryClient();
    const keys = {
      detail: epicQueryKeys.detail(OPEN),
      children: epicQueryKeys.children(OPEN),
      otherDetail: epicQueryKeys.detail('epic-2'),
      otherChildren: epicQueryKeys.children('epic-2'),
    };
    for (const key of Object.values(keys)) client.setQueryData<unknown>(key, {});
    dispatchRealtimeEnvelope(
      { topic, type, payload, ts: '2026-11-23T00:00:00.000Z' },
      createOpenEpicInvalidationRegistry('project-1', OPEN),
      client,
    );
    const stale = Object.entries(keys)
      .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
      .map(([name]) => name);
    client.clear();
    return stale;
  }

  const child = { epicId: 'child', parentId: OPEN };
  const move = (previous: string | null, current: string | null) => ({
    epicId: 'child',
    parentId: current,
    changes: { parentId: { previous, current } },
  });
  const transfer = { trackId: { previous: 'track-1', current: null } };
  const cleared = { agentId: { previous: 'agent-1', current: null } };

  it.each<[string, string, string, Record<string, unknown>, string[]]>([
    ['a created child', EPICS, 'created', child, ['children']],
    ['an updated child', EPICS, 'updated', child, ['children']],
    ['a deleted child', EPICS, 'deleted', child, ['children']],
    ['a child that moves in', EPICS, 'updated', move('epic-2', OPEN), ['children']],
    ['a child that moves to another parent', EPICS, 'updated', move(OPEN, 'epic-2'), ['children']],
    ['a child that becomes a top-level epic', EPICS, 'updated', move(OPEN, null), ['children']],
    [
      'a child whose assignee a cascade cleared',
      EPICS,
      'updated',
      { epic: { id: 'child', parentId: OPEN }, changes: cleared },
      ['children'],
    ],
    [
      'the open epic when a cascade cleared its assignee',
      EPICS,
      'updated',
      { epic: { id: OPEN, parentId: 'root' }, changes: cleared },
      ['detail'],
    ],
    ['an update of the open epic', EPICS, 'updated', { epicId: OPEN }, ['detail']],
    [
      'a transfer of the open parent',
      EPICS,
      'updated',
      { epicId: OPEN, parentId: null, changes: transfer },
      ['detail', 'children'],
    ],
    [
      'a transfer of the open child',
      EPICS,
      'updated',
      { epicId: OPEN, parentId: 'root', changes: transfer },
      ['detail'],
    ],
    [
      'a transfer of another parent',
      EPICS,
      'updated',
      { epicId: 'epic-2', parentId: null, changes: transfer },
      [],
    ],
    ['a replica apply', EPICS, 'remote-synced', { projectId: 'project-1' }, ['detail', 'children']],
    ['a removed track', STATE, 'track.removed', { trackId: 'track-1' }, ['detail', 'children']],
    ['a deleted agent', STATE, 'agent.deleted', { agentId: 'agent-1' }, ['detail', 'children']],
    ['a child of another epic', EPICS, 'created', { epicId: 'child', parentId: 'epic-2' }, []],
    ['a child change in another project', 'project/p-2/epics', 'created', child, []],
    ['a removed track of another project', 'project/p-2/state', 'track.removed', {}, []],
  ])('handles %s', (_name, topic, type, payload, stale) => {
    expect(staleAfter(topic, type, payload)).toEqual(stale);
  });
});
