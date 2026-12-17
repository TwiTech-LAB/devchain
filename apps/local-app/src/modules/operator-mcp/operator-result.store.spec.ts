import { OperatorResultStore } from './operator-result.store';

const capacity = 64 * 1024 * 1024;
const lifetime = 10 * 60 * 1000;
const owner = { operationId: 'fixtures.read', callerKind: 'local' } as const;

describe('OperatorResultStore', () => {
  let store: OperatorResultStore;

  beforeEach(() => {
    jest.useFakeTimers();
    store = new OperatorResultStore();
  });

  afterEach(() => {
    store.onModuleDestroy();
    jest.useRealTimers();
  });

  function save(text: string): string {
    const [content] = store.save(owner, text).content;
    if (content.type !== 'text') throw new Error('Expected a text part');
    const [, trailer] = content.text.split('\n===== result part =====\n');
    return (JSON.parse(trailer) as { resultId: string }).resultId;
  }

  function read(resultId: string, authorize = jest.fn()) {
    return store.read({ ...owner, resultId, offset: 0 }, authorize);
  }

  it('renews expiry after an authorized read and removes the entry at the deadline', () => {
    const resultId = save('fixture result');
    const authorize = jest.fn();
    jest.advanceTimersByTime(lifetime - 1);
    expect(read(resultId, authorize).isError).toBeUndefined();
    expect(authorize).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(lifetime - 1);
    expect(jest.getTimerCount()).toBe(0);
    expect(() => read(resultId, authorize)).toThrow(
      expect.objectContaining({ code: 'RESULT_EXPIRED', status: 410 }),
    );
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing deadline when authorization rejects a continuation', () => {
    const resultId = save('fixture result');
    jest.advanceTimersByTime(lifetime - 1);
    const authorize = jest.fn(() => {
      throw new Error('Authorization refused');
    });
    expect(() => read(resultId, authorize)).toThrow('Authorization refused');

    jest.advanceTimersByTime(1);
    expect(() => read(resultId)).toThrow(expect.objectContaining({ code: 'RESULT_EXPIRED' }));
  });

  it('evicts the oldest entry to fit exactly 64 MiB of UTF-8 bytes', () => {
    const quarter = 'é'.repeat(capacity / 8);
    const first = save(quarter);
    const second = save(quarter);
    const third = save(quarter);
    expect(read(first).isError).toBeUndefined();
    const newest = save(quarter + quarter);

    expect(() => read(first)).toThrow(
      expect.objectContaining({ code: 'RESULT_EXPIRED', status: 410 }),
    );
    for (const resultId of [second, third, newest]) {
      expect(read(resultId).isError).toBeUndefined();
    }
  });

  it('rejects a result above 64 MiB without evicting existing entries', () => {
    const resultId = save('fixture result');
    expect(() => save('é'.repeat(capacity / 2 + 1))).toThrow(
      expect.objectContaining({
        code: 'RESULT_TOO_LARGE',
        status: 413,
        details: { totalBytes: capacity + 2 },
      }),
    );
    expect(read(resultId).isError).toBeUndefined();
    expect(jest.getTimerCount()).toBe(1);
  });
});
