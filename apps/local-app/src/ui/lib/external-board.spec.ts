import {
  readBoardReturnState,
  boardReturnUrlFromState,
  externalLinkedTaskState,
  hasInAppHistoryBack,
} from './external-board';

describe('boardReturnUrlFromState', () => {
  it('returns the validated native /board URL when state carries one', () => {
    expect(boardReturnUrlFromState({ boardReturnUrl: '/board' })).toBe('/board');
    expect(boardReturnUrlFromState({ boardReturnUrl: '/board?st=s1' })).toBe('/board?st=s1');
  });

  it('returns null for missing, non-object, non-string, and off-board values', () => {
    expect(boardReturnUrlFromState(undefined)).toBeNull();
    expect(boardReturnUrlFromState(null)).toBeNull();
    expect(boardReturnUrlFromState('/board')).toBeNull();
    expect(boardReturnUrlFromState({})).toBeNull();
    expect(boardReturnUrlFromState({ boardReturnUrl: 7 })).toBeNull();
    expect(boardReturnUrlFromState({ boardReturnUrl: '//host/board' })).toBeNull();
    expect(boardReturnUrlFromState({ boardReturnUrl: '/board#h' })).toBeNull();
    expect(boardReturnUrlFromState({ boardReturnUrl: '/board/sub' })).toBeNull();
  });
});

describe('native Board return context', () => {
  const boardReturnUrl = '/board?v=list&st=s1&pg=2';
  it.each(['default', 'filters'])('copies only the confirmed owner and %s mode', (board) => {
    const entry = { projectId: 'p1', board };
    const expected = { boardReturnUrl, boardReturnEntry: entry };
    const source = { ...entry, implicitMain: true, extra: 'private' };
    expect(externalLinkedTaskState(boardReturnUrl, source)).toEqual(expected);
    expect(readBoardReturnState({ boardReturnUrl, boardReturnEntry: source, other: 1 })).toEqual(
      expected,
    );
    expect(readBoardReturnState({ boardReturnUrl, other: 1 })).toEqual({ boardReturnUrl });
  });

  it.each([
    null,
    'filters',
    {},
    { projectId: ' ', board: 'filters' },
    { projectId: 1, board: 'filters' },
    { projectId: 'p1', board: 'unknown' },
  ])(
    'rejects malformed entry %p instead of replaying its query as a fresh link',
    (boardReturnEntry) => {
      expect(readBoardReturnState({ boardReturnUrl, boardReturnEntry })).toBeUndefined();
    },
  );

  it.each([
    'https://host/board',
    '//host/board',
    '/board#fragment',
    '/board?x=1#h',
    '/board/jira',
    '/board/jira/linked/e1',
  ])('rejects a non-native target %s even with a valid entry', (url) => {
    expect(boardReturnUrlFromState({ boardReturnUrl: url })).toBeNull();
    expect(
      readBoardReturnState({
        boardReturnUrl: url,
        boardReturnEntry: { projectId: 'p1', board: 'filters' },
      }),
    ).toBeUndefined();
  });
});

describe('hasInAppHistoryBack', () => {
  afterEach(() => window.history.replaceState(null, ''));

  it('returns true only for a positive integer history index', () => {
    window.history.replaceState({ idx: 1 }, '');
    expect(hasInAppHistoryBack()).toBe(true);
    window.history.replaceState({ idx: 4 }, '');
    expect(hasInAppHistoryBack()).toBe(true);
  });

  it('returns false for missing, null, zero, and malformed idx values', () => {
    window.history.replaceState(null, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({ idx: null }, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({}, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({ idx: 0 }, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({ idx: -2 }, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({ idx: '2' }, '');
    expect(hasInAppHistoryBack()).toBe(false);
    window.history.replaceState({ idx: 1.5 }, '');
    expect(hasInAppHistoryBack()).toBe(false);
  });
});
