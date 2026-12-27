import { QueryClient, type QueryKey } from '@tanstack/react-query';
import { dispatchRealtimeEnvelope } from './realtime-invalidation-registry';
import {
  boardCacheKeys as keys,
  createBoardInvalidationRegistry,
  refreshBoardCache,
} from './board-cache';

const list = keys.list('project', 'active');
const archived = keys.list('project', 'archived');
const first = keys.children('project', 'first');
const second = keys.children('project', 'second');
const batch = keys.counts('project', 'home', 'active', ['first', 'second']);
const other = [
  keys.list('other', 'active'),
  keys.list('project', 'active', 'remote'),
  keys.counts('project', 'remote', 'active', ['first', 'second']),
  keys.counts('other', 'home', 'active', ['first', 'second']),
  keys.children('other', 'first'),
  keys.children('project', 'first', 'remote'),
];
const roster = [
  ['tracks', 'project', 'list'],
  ['agents', 'project', 'list', 'all'],
];
function fixture() {
  const client = new QueryClient();
  const registry = createBoardInvalidationRegistry({ projectId: 'project', parentFilter: 'first' });
  const cached = [list, archived, first, second, batch, ...other, ...roster];
  for (const key of cached) client.setQueryData(key, {});
  function dispatch(
    type: string,
    payload: Record<string, unknown>,
    topic = 'project/project/epics',
  ) {
    dispatchRealtimeEnvelope(
      { topic, type, payload, ts: new Date().toISOString() },
      registry,
      client,
    );
  }
  function expectInvalidated(...expected: QueryKey[]) {
    expect(cached.filter((key) => client.getQueryState(key)?.isInvalidated)).toEqual(expected);
  }
  return { client, dispatch, expectInvalidated };
}

describe('Board cache ownership', () => {
  it.each(['created', 'updated', 'deleted'])(
    'refreshes only the project, affected child list and count batch on %s',
    (type) => {
      const f = fixture();
      f.dispatch(type, { parentId: 'first' });
      f.expectInvalidated(list, archived, first, batch);
    },
  );

  it('refreshes both expanded lists and their common batch after a move', () => {
    const f = fixture();
    f.dispatch('updated', {
      parentId: 'second',
      changes: { parentId: { previous: 'first', current: 'second' } },
    });
    f.expectInvalidated(list, archived, first, second, batch);
  });

  it('preserves counts for a title-only event and rechecks the selected parent on partial events', () => {
    const f = fixture();
    f.dispatch('updated', { parentId: null, changes: { title: { current: 'New' } } });
    f.expectInvalidated(list, archived, first);
  });

  it('refreshes all project lists and counts on a replica apply', () => {
    const f = fixture();
    f.dispatch('remote-synced', { projectId: 'project' });
    f.expectInvalidated(list, archived, first, second, batch);
  });

  it('refreshes the agent lists and the epics, whose assignee and version change, on agent delete', () => {
    const f = fixture();
    f.dispatch('agent.deleted', { agentId: 'agent' }, 'project/project/state');
    f.expectInvalidated(list, archived, first, second, batch, roster[1]);
  });

  it('includes the roster on track removal', () => {
    const f = fixture();
    f.dispatch('track.removed', { trackId: 'track' }, 'project/project/state');
    f.expectInvalidated(list, archived, first, second, batch, ...roster);
  });

  it.each([
    ['project/other/epics', 'updated'],
    ['project/project/epics/extra', 'updated'],
    ['project/project/agents', 'updated'],
    ['project/project/epics', 'archived'],
  ])('ignores unrelated %s %s events', (topic, type) => {
    const f = fixture();
    f.dispatch(type, { parentId: 'first' }, topic);
    f.expectInvalidated();
  });

  it('binds a registry to the backend and project captured at construction', () => {
    const f = fixture();
    const registry = createBoardInvalidationRegistry({ projectId: 'project', backend: 'remote' });
    dispatchRealtimeEnvelope(
      { topic: 'project/project/epics', type: 'updated', payload: { parentId: 'first' }, ts: '' },
      registry,
      f.client,
    );
    f.expectInvalidated(other[1], other[2], other[5]);
  });

  it('refreshes independent draft lookups only in the owning project and backend', async () => {
    const f = fixture();
    const selected = keys.draftParent('project', 'home', 'track', 1, 'b');
    const remote = keys.draftParent('project', 'remote', 'track', 1, 'b');
    const foreign = keys.draftParent('other', 'home', 'track', 1, 'b');
    for (const key of [selected, remote, foreign]) f.client.setQueryData(key, {});
    f.dispatch('updated', { epicId: 'b', parentId: null });
    expect(f.client.getQueryState(selected)?.isInvalidated).toBe(true);
    expect(f.client.getQueryState(remote)?.isInvalidated).toBe(false);
    expect(f.client.getQueryState(foreign)?.isInvalidated).toBe(false);
  });

  it('does nothing without a project', async () => {
    const f = fixture();
    await refreshBoardCache(f.client, { projectId: null });
    expect(createBoardInvalidationRegistry({ projectId: undefined })).toEqual([]);
    f.expectInvalidated();
  });
});
