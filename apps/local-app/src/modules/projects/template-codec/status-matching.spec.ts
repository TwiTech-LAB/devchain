import { bindStatuses, createStatusReferenceResolver, statusLabelKey } from './status-matching';

describe('status matching', () => {
  it('binds exact labels for the entire template before it considers a folded match', () => {
    const incoming = [
      { label: 'done', position: 2 },
      { label: 'Done', position: 1 },
    ];
    const existing = [{ id: 'existing', label: 'done', position: 0 }];

    const { bindings, unmatched } = bindStatuses(incoming, existing);

    expect(bindings).toEqual([
      { status: incoming[1], existing: undefined },
      { status: incoming[0], existing: existing[0] },
    ]);
    expect(unmatched).toEqual([]);
  });

  it.each(['Done', 'DONE'])(
    'binds each %s status once in position order and leaves the remaining row unmatched',
    (label) => {
      const incoming = [
        { label, position: 2 },
        { label, position: 1 },
      ];
      const existing = [
        { id: 'third', label: 'Done', position: 20 },
        { id: 'first', label: 'Done', position: 4 },
        { id: 'second', label: 'Done', position: 12 },
      ];

      const { bindings, unmatched } = bindStatuses(incoming, existing);

      expect(bindings).toEqual([
        { status: incoming[1], existing: existing[1] },
        { status: incoming[0], existing: existing[2] },
      ]);
      expect(unmatched).toEqual([existing[0]]);
    },
  );

  it('trims both labels before it binds an exact match', () => {
    const incoming = [{ label: ' Done  ', position: 0 }];
    const existing = [
      { id: 'lowercase', label: 'done', position: 1 },
      { id: 'exact', label: 'Done ', position: 5 },
    ];

    expect(statusLabelKey(' Done  ')).toBe('done');
    expect(bindStatuses(incoming, existing)).toEqual({
      bindings: [{ status: incoming[0], existing: existing[1] }],
      unmatched: [existing[0]],
    });
  });

  it('resolves incoming references by exact label, then by key, with the lowest position first', () => {
    const incoming = [
      { id: 'second-exact', label: 'Done', position: 3 },
      { id: 'first-key', label: 'done', position: 0 },
      { id: 'first-exact', label: ' Done ', position: 1 },
    ];
    const { resolve, resolveIncoming } = createStatusReferenceResolver(incoming, [
      { id: 'kept-exact', label: 'DONE', position: 5 },
    ]);

    expect(resolveIncoming(' Done ')).toBe(incoming[2]);
    expect(resolve('DONE')).toBe(incoming[1]);
  });

  it('uses retained rows for general references and skips mapping sources', () => {
    const incoming = [{ id: 'incoming', label: 'Current', position: 1 }];
    const kept = { id: 'kept', label: ' legacy ', position: 7 };
    const { resolve, resolveIncoming } = createStatusReferenceResolver(
      incoming,
      [
        { id: 'mapped', label: 'Legacy', position: 2 },
        { id: 'later', label: 'legacy', position: 12 },
        kept,
        { id: 'deleted', label: 'Deleted', position: 4 },
      ],
      { mapped: 'Current', deleted: 'Current' },
    );

    expect(resolve('Legacy')).toBe(kept);
    expect(resolveIncoming('Legacy')).toBeUndefined();
    expect(resolve('Deleted')).toBeUndefined();
  });
});
