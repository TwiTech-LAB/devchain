import { QueryClient } from '@tanstack/react-query';
import { dispatchRealtimeEnvelope } from '@/ui/lib/realtime-invalidation-registry';
import {
  createEpicDetailInvalidationRegistry,
  epicDetailQueryKey,
  subEpicsQueryKey,
} from './useEpicDetailSync';

// Layer: UI unit. The registry is the routing rule from project epic frames to
// the one open epic read; the page spec proves the socket wiring end to end.
describe('createEpicDetailInvalidationRegistry', () => {
  const registry = createEpicDetailInvalidationRegistry('project-1', 'epic-1');

  function staleAfter(type: string, payload: Record<string, unknown>, topic?: string) {
    const queryClient = new QueryClient();
    const detail = epicDetailQueryKey('epic-1');
    const children = subEpicsQueryKey('epic-1');
    const otherDetail = epicDetailQueryKey('epic-2');
    const otherChildren = subEpicsQueryKey('epic-2');
    for (const key of [detail, children, otherDetail, otherChildren])
      queryClient.setQueryData(key, {});
    dispatchRealtimeEnvelope(
      { topic: topic ?? 'project/project-1/epics', type, payload, ts: '2026-11-23T00:00:00.000Z' },
      registry,
      queryClient,
    );
    const stale = (key: string[]) => queryClient.getQueryState(key)?.isInvalidated;
    expect(stale(otherDetail)).toBe(false);
    expect(stale(otherChildren)).toBe(false);
    const result = { detail: stale(detail), children: stale(children) };
    queryClient.clear();
    return result;
  }

  const changes = { trackId: { previous: 'track-1', current: null } };
  it.each([
    [
      'a transfer of the open parent',
      'updated',
      { epicId: 'epic-1', parentId: null, changes },
      undefined,
      true,
      true,
    ],
    [
      'a transfer of another parent',
      'updated',
      { epicId: 'epic-2', parentId: null, changes },
      undefined,
      false,
      false,
    ],
    [
      'a transfer of the open child',
      'updated',
      { epicId: 'epic-1', parentId: 'root', changes },
      undefined,
      true,
      false,
    ],
    ['an update of the open epic', 'updated', { epicId: 'epic-1' }, undefined, true, false],
    [
      'a replica apply of the project',
      'remote-synced',
      { projectId: 'project-1' },
      undefined,
      true,
      false,
    ],
    ['an update of another epic', 'updated', { epicId: 'epic-2' }, undefined, false, false],
    [
      'an update in another project',
      'updated',
      { epicId: 'epic-1' },
      'project/p-2/epics',
      false,
      false,
    ],
    [
      'the removal of a track of the project',
      'track.removed',
      { projectId: 'project-1', trackId: 'track-1' },
      'project/project-1/state',
      true,
      true,
    ],
    [
      'the removal of a track in another project',
      'track.removed',
      { projectId: 'p-2', trackId: 'track-1' },
      'project/p-2/state',
      false,
      false,
    ],
  ])('handles %s', (_name, type, payload, topic, detail, children) => {
    expect(staleAfter(type, payload, topic)).toEqual({ detail, children });
  });
});
