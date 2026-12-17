import { CommitShaParamSchema, WorkingTreeQuerySchema } from './git.dto';

describe('WorkingTreeQuerySchema', () => {
  const projectId = '550e8400-e29b-41d4-a716-446655440000';

  it('accepts a track UUID and keeps the default filter', () => {
    const trackId = '550e8400-e29b-41d4-a716-446655440001';
    expect(WorkingTreeQuerySchema.parse({ projectId, trackId })).toEqual({
      projectId,
      trackId,
      filter: 'all',
    });
  });

  it('rejects a malformed track instead of falling back to Main', () => {
    expect(WorkingTreeQuerySchema.safeParse({ projectId, trackId: 'invalid' }).success).toBe(false);
  });
});

// Schema-level tests directly protect the custom regex used before invoking git.
describe('CommitShaParamSchema', () => {
  it.each([
    ['abcd', true],
    ['ABCDEF0123456789', true],
    ['a'.repeat(40), true],
    ['abc', false],
    ['a'.repeat(41), false],
    ['abcdg', false],
    ['abcd;id', false],
    ['--help', false],
    ['abcd\n', false],
    [' abcd', false],
  ])('validates the git SHA boundary for %j', (sha, accepted) => {
    expect(CommitShaParamSchema.safeParse({ sha }).success).toBe(accepted);
  });
});
