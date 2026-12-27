import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { refreshPricing } from '../../../../scripts/fetch-pricing-data';

const RATES = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
const OLD = { _meta: { snapshotDate: '2026-01-02' }, 'claude-retired': RATES };

describe('pricing:update', () => {
  let dir: string;
  let outputPath: string;
  let log: jest.SpyInstance;
  const refresh = () => refreshPricing({ outputPath, now: new Date('2026-03-04T23:59:00Z') });
  const written = () => JSON.parse(fs.readFileSync(outputPath, 'utf8')) as unknown;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-refresh-'));
    outputPath = path.join(dir, 'pricing.json');
    fs.writeFileSync(outputPath, JSON.stringify(OLD));
    log = jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each<[string, () => Promise<Response>]>([
    ['the download fails', () => Promise.reject(new Error('offline'))],
    ['the server answers with an error', async () => new Response('', { status: 503 })],
    ['the answer has no supported model', async () => new Response('{}')],
  ])('keeps the old date and prices when %s', async (_case, answer) => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(answer);
    await refresh();
    expect(written()).toEqual(OLD);
  });

  it('sets the date on success and does not count it as a kept model', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ 'claude-new': RATES })));
    await refresh();
    expect(written()).toEqual({
      _meta: { snapshotDate: '2026-03-04' },
      'claude-new': RATES,
      'claude-retired': RATES,
    });
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('1 retired models kept'));
  });
});
