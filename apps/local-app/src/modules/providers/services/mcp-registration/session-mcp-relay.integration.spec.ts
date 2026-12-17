// Spawn the installed relay against loopback to exercise stdio framing and process environment isolation.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRACK_MCP_SESSION_HEADER, trackMcpPath } from '../../../../common/track-mcp';
import { installRelay } from './session-mcp-relay';

jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), homedir: () => process.env.HOME }));

it('forwards two independent launch IDs and leaves ordinary MCP outside the track', async () => {
  const home = await mkdtemp(join(tmpdir(), 'devchain-stdio-'));
  const env = jest.replaceProperty(process, 'env', { ...process.env, HOME: home });
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let line = '';
    for await (const chunk of req) line += chunk;
    const message = JSON.parse(line);
    calls.push({
      path: req.url,
      header: req.headers[TRACK_MCP_SESSION_HEADER],
      params: message.params,
    });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const trackId = randomUUID();
    const wrong = randomUUID();
    const childIds = [randomUUID(), randomUUID()];
    const { command, args } = await installRelay(base + '/mcp');
    const params = { name: 'devchain_list_agents', arguments: { sessionId: wrong } };
    const invoke = (id: string, bound: boolean) =>
      new Promise<unknown>((resolve, reject) => {
        const child = execFile(
          command,
          args,
          {
            env: {
              DEVCHAIN_API_URL: base,
              DEVCHAIN_SESSION_ID: id,
              ...(bound && { DEVCHAIN_MCP_TRACK_ID: trackId }),
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin!.end(
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) + '\n',
        );
      });
    const results = await Promise.all([
      ...childIds.map((id) => invoke(id, true)),
      invoke(wrong, false),
    ]);
    expect(new Set(results)).toEqual(
      new Set([JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }) + '\n']),
    );
    expect(calls).toHaveLength(3);
    expect(calls).toEqual(
      expect.arrayContaining([
        ...childIds.map((header) => ({ path: trackMcpPath(trackId), header, params })),
        { path: '/mcp', header: undefined, params },
      ]),
    );
  } finally {
    server.close();
    env.restore();
    await rm(home, { recursive: true, force: true });
  }
});
