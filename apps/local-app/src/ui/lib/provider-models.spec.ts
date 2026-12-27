import { QueryClient } from '@tanstack/react-query';
import { providerModelQueries } from './provider-models';

const read = (response: Partial<Response>) =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } }).fetchQuery(
    providerModelQueries.list(async () => response as Response, 'p1', 'home'),
  );
const answer = (body: unknown) => ({ ok: true, json: async () => body });

describe('providerModelQueries.list', () => {
  it.each([
    ['an empty list', [], []],
    ['stored rows', [{ id: 'm1', name: ' opus ', position: 0 }], [{ id: 'm1', name: 'opus' }]],
  ])('reads %s', async (_case, body, models) => {
    await expect(read(answer(body))).resolves.toEqual(models);
  });

  it.each<[string, Partial<Response>]>([
    ['an HTTP error', { ok: false, status: 500, json: async () => ({ message: 'boom' }) }],
    [
      'a body that is not JSON',
      {
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
      },
    ],
    ['a body that is not a list', answer({ items: [] })],
    ['a bare string entry', answer(['opus'])],
    ['an entry without an id', answer([{ name: 'opus' }])],
    ['an entry with a blank name', answer([{ id: 'm1', name: ' ' }])],
    ['a null entry', answer([null])],
  ])('fails on %s', async (_case, response) => {
    await expect(read(response)).rejects.toThrow();
  });
});
