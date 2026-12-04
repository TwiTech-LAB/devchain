import type { SessionDto } from '../../src/modules/sessions/dtos/sessions.dto';
import type { SessionPlanCounts } from '../../src/modules/storage/interfaces/storage.interface';

export function createMockSession(overrides: Partial<SessionDto> = {}): SessionDto {
  return {
    id: 'session-test-1',
    epicId: null,
    agentId: 'agent-test-1',
    tmuxSessionId: 'tmux-test-1',
    status: 'running',
    startedAt: '2024-01-01T00:00:00Z',
    endedAt: null,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

export function createMockSessionPlanCounts(
  overrides: Partial<SessionPlanCounts> = {},
): SessionPlanCounts {
  return { byName: 0, byFamily: 0, deleted: 0, ...overrides };
}
