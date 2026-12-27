import type {
  ProjectChangeInput,
  ProjectChangePair,
} from '../../project-changes/project-change-entry';
import { toEpicUpdate } from '../../storage/db/record-project-change';
import type { PreparedEvent } from './durable-event-registry.service';

type JournaledEventName =
  | 'epic.created'
  | 'epic.updated'
  | 'epic.deleted'
  | 'track.created'
  | 'track.updated'
  | 'track.removed';
type JournaledEvent = { [K in JournaledEventName]: PreparedEvent<K> }[JournaledEventName];
type EpicUpdatedEvent = PreparedEvent<'epic.updated'>;

/** What the writer of an event knows about its change and the stored event does not state. */
export interface EventChangeDetail {
  /** The status step of a `track.updated` event, which carries IDs only. */
  trackStatus?: ProjectChangePair;
  /** Whether an epic update changed content that is not a pair of its entry. */
  edited?: boolean;
}

const set = (after: string | null | undefined): ProjectChangePair => ({
  before: null,
  after: after ?? null,
});

function epicUpdate(
  { payload }: EpicUpdatedEvent,
  edited: boolean | undefined,
): ProjectChangeInput | null {
  const { statusId, agentId, parentId, trackId, kind, externalTask, ...edits } = payload.changes;
  const pairs = Object.entries({
    status: statusId,
    assignee: agentId,
    parent: parentId,
    track: trackId,
    kind,
  }).flatMap(([field, pair]) =>
    pair ? [[field, { before: pair.previous, after: pair.current }] as const] : [],
  );
  // Without the detail, empty changes are a tag-only write.
  const contentChanged =
    edited ?? (Object.values(edits).some(Boolean) || Object.keys(payload.changes).length === 0);
  return toEpicUpdate(
    { ref: payload.epicId, trackId: payload.trackId ?? null },
    Object.fromEntries(pairs),
    contentChanged || externalTask !== undefined,
  );
}

/**
 * Maps a stored event to its journal entry, without titles or names. Returns null for an event
 * that is not a journaled fact or that states no change.
 */
export function toEventProjectChange(
  prepared: PreparedEvent,
  { trackStatus, edited }: EventChangeDetail = {},
): { projectId: string; change: ProjectChangeInput } | null {
  // PreparedEvent does not relate its name to its payload. This union does.
  const event = prepared as JournaledEvent;
  let change: ProjectChangeInput | null;
  switch (event.name) {
    case 'epic.created': {
      const { epicId, trackId, statusId, agentId, parentId, kind } = event.payload;
      change = {
        kind: 'epic',
        code: 'created',
        ref: epicId,
        // No track pair: its empty side would read as a move out of Main.
        trackId: trackId ?? null,
        changes: {
          status: set(statusId),
          assignee: set(agentId),
          parent: set(parentId),
          kind: set(kind),
        },
      };
      break;
    }
    case 'epic.updated':
      change = epicUpdate(event, edited);
      break;
    case 'epic.deleted': {
      const { epicId, trackId } = event.payload;
      change = { kind: 'epic', code: 'deleted', ref: epicId, trackId: trackId ?? null };
      break;
    }
    case 'track.created':
    case 'track.removed': {
      const { trackId } = event.payload;
      const code = event.name === 'track.created' ? 'created' : 'removed';
      change = { kind: 'track', code, ref: trackId, trackId };
      break;
    }
    case 'track.updated': {
      const { trackId } = event.payload;
      change = {
        kind: 'track',
        code: 'updated',
        reason: 'status',
        ref: trackId,
        trackId,
        ...(trackStatus && { changes: { status: trackStatus } }),
      };
      break;
    }
    default:
      return null;
  }
  return change && { projectId: event.payload.projectId, change };
}
