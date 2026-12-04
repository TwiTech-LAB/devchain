import {
  ensureNoDuplicateAgentNames,
  planAndApplySessionPreservation,
} from './project-import-sessions';
import { ValidationError } from '../../../common/errors/error-types';

describe('ensureNoDuplicateAgentNames', () => {
  it('passes for unique names', () => {
    expect(() => ensureNoDuplicateAgentNames([{ name: 'Alpha' }, { name: 'Beta' }])).not.toThrow();
  });

  it('throws ValidationError on whitespace-trimmed duplicates', () => {
    expect(() => ensureNoDuplicateAgentNames([{ name: '  Alpha  ' }, { name: 'alpha' }])).toThrow(
      ValidationError,
    );
  });

  it('includes duplicate names in the error payload', () => {
    try {
      ensureNoDuplicateAgentNames([{ name: 'Alpha' }, { name: 'alpha' }, { name: 'Beta' }]);
      fail('Expected ValidationError');
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).details).toEqual(
        expect.objectContaining({
          duplicates: ['alpha'],
          hint: expect.stringContaining('unique'),
        }),
      );
    }
  });
});

describe('planAndApplySessionPreservation', () => {
  // The planner's storage boundary is enough to check routing and raw slug forwarding.
  // Every unmatched group must carry the import project: a parked row has no agent owner, so the
  // storage write scope can find the project only through the group.
  it('sends name matches to toReassign and every unmatched agent as a project-scoped group', async () => {
    const counts = { byName: 2, byFamily: 1, deleted: 3 };
    const storage = { applySessionPlan: jest.fn().mockResolvedValue(counts) };
    const parked = new Map([
      ['matched', ['sess-1']],
      ['spaces', ['sess-6']],
      ['family', ['sess-2']],
      ['blank', ['sess-3']],
      ['slugless', ['sess-4']],
      ['unknown', ['sess-5']],
    ]);
    const oldAgents = [
      { id: 'matched', name: '  CODER  ', familySlug: 'original' },
      { id: 'spaces', name: '   ', familySlug: null },
      { id: 'family', name: 'Removed', familySlug: '  Équipe  ' },
      { id: 'blank', name: 'Blank', familySlug: ' ' },
      { id: 'slugless', name: 'Slugless', familySlug: null },
    ];

    await expect(
      planAndApplySessionPreservation(
        'project',
        parked,
        oldAgents,
        { coder: 'new-coder', '': 'new-spaces' },
        storage,
      ),
    ).resolves.toEqual(counts);
    expect(storage.applySessionPlan).toHaveBeenCalledWith(
      [
        { sessionId: 'sess-1', newAgentId: 'new-coder' },
        { sessionId: 'sess-6', newAgentId: 'new-spaces' },
      ],
      [],
      [
        { projectId: 'project', familySlug: '  Équipe  ', sessionIds: ['sess-2'] },
        { projectId: 'project', familySlug: ' ', sessionIds: ['sess-3'] },
        { projectId: 'project', familySlug: null, sessionIds: ['sess-4'] },
        { projectId: 'project', familySlug: null, sessionIds: ['sess-5'] },
      ],
    );
  });
});
