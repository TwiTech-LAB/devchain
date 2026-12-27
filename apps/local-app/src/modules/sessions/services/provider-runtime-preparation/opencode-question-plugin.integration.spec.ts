import { execFile } from 'node:child_process';
import { mkdtempDisposable, readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { opencodeQuestionPlugin } from '../../../providers/adapters/opencode-question-plugin';
import { questionPluginPath, writeQuestionPlugin } from './opencode-question-plugin';

let workspace: Awaited<ReturnType<typeof mkdtempDisposable>>;
beforeEach(async () => {
  workspace = await mkdtempDisposable(join(tmpdir(), 'opencode-plugin-'));
});
afterEach(() => workspace.remove());

// Only the filesystem exposes partial publication or replacement during competing starts.
it('publishes one immutable OpenCode plugin per content version', async () => {
  const root = workspace.path;
  const directory = questionPluginPath(root);
  await Promise.all([writeQuestionPlugin(directory), writeQuestionPlugin(directory)]);
  const file = join(directory, 'index.js');
  const first = await stat(file);
  await writeQuestionPlugin(directory);
  const updated = opencodeQuestionPlugin + '\n';
  const next = questionPluginPath(root, updated);
  await writeQuestionPlugin(next, updated);
  expect(await readdir(root)).toHaveLength(2);
  expect(await readdir(directory)).toEqual(['index.js']);
  expect(await readFile(file, 'utf8')).toBe(opencodeQuestionPlugin);
  expect((await stat(file)).ino).toBe(first.ino);
  expect(await readFile(join(next, 'index.js'), 'utf8')).toBe(updated);
});

// A fresh Node process loads the actual ESM file. Loopback exercises the proxy, HTTP
// status, response framing and disconnect paths without a live OpenCode account.
it('sends only question identities and field types, and replies only for a complete answer', async () => {
  const directory = questionPluginPath(workspace.path);
  await writeQuestionPlugin(directory);
  const requests: unknown[] = [];
  const parts = [['Blue'], ['Apple', 'Pear, green'], ['my "words"\nü']];
  const responses: Record<string, string> = {
    good: JSON.stringify({ parts }),
    settled: JSON.stringify({ parts }),
    other: JSON.stringify({ parts }),
    lost: JSON.stringify({ parts }),
    empty: '{}',
    invalid: '{',
    extra: JSON.stringify({ parts, error: 'rejected' }),
    partial: JSON.stringify({ parts: [['Blue']] }),
    multiple: JSON.stringify({ parts: [['Blue', 'Red'], ['Apple'], ['text']] }),
    broken: JSON.stringify({ parts: [['Blue'], [null], ['text']] }),
    error: JSON.stringify({ parts }),
    disconnected: '',
  };
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const data = JSON.parse(body);
      requests.push({ method: req.method, path: req.url, data });
      const id = data.call.id;
      if (id === 'disconnected' || (id === 'lost' && 'accepted' in data)) return res.destroy();
      res.statusCode = id === 'error' ? 500 : 201;
      res.end(responses[id]);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const script = `
      import plugin from ${JSON.stringify(pathToFileURL(join(directory, 'index.js')).href)}
      const replies = []
      const ctx = {
        event: { async *subscribe({types}) {
          if (JSON.stringify(types) !== '["form.created"]') throw Error('unexpected events')
          for (const id of ${JSON.stringify([...Object.keys(responses), 'permission'])}) {
            yield {type:'form.created', data:{form:{
              id:'form-'+id, sessionID:'child', metadata:{kind:id==='permission'?id:'question',tool:{id,messageID:'msg'}},
              fields:['string','multiselect','string'].map((type,i)=>({key:'field'+i,type,description:'private'}))
            }}}
          }
        }},
        session: {form: {async reply(value) {
          replies.push(value)
          if (value.formID === 'form-settled') throw {_tag:'Form.AlreadySettledError'}
          if (value.formID === 'form-other') throw Error('unrelated')
        }}}
      }
      await plugin.setup({ ...ctx, session:{form:{}} })
      await plugin.setup(ctx)
      delete process.env.DEVCHAIN_SESSION_ID
      await plugin.setup(ctx)
      process.on('exit',()=>process.stdout.write(JSON.stringify(replies)))
    `;
    const runPlugin = () =>
      promisify(execFile)(
        process.execPath,
        ['--unhandled-rejections=strict', '--input-type=module', '-e', script],
        {
          env: {
            DEVCHAIN_API_URL: 'http://127.0.0.1:' + port,
            DEVCHAIN_SESSION_ID: 'devchain',
            HTTP_PROXY: 'http://127.0.0.1:1',
            NODE_USE_ENV_PROXY: '1',
          },
        },
      );
    const { stdout } = await runPlugin();
    const reports = [
      ['good', true],
      ['lost', true],
      ['settled', false],
    ] as const;
    expect(requests).toHaveLength(Object.keys(responses).length + reports.length);
    for (const [id, accepted] of reports)
      expect(requests).toContainEqual({
        method: 'POST',
        path: '/api/hooks/question-answer',
        data: {
          provider: 'opencode',
          sessionId: 'devchain',
          call: { session: 'child', message: 'msg', id },
          accepted,
        },
      });
    for (const id of Object.keys(responses))
      expect(requests).toContainEqual({
        method: 'POST',
        path: '/api/hooks/question-answer',
        data: {
          provider: 'opencode',
          sessionId: 'devchain',
          call: { session: 'child', message: 'msg', id },
          fields: ['string', 'multiselect', 'string'],
        },
      });
    const replies = JSON.parse(stdout);
    expect(replies).toHaveLength(4);
    for (const id of ['good', 'lost', 'settled', 'other'])
      expect(replies).toContainEqual({
        sessionID: 'child',
        formID: 'form-' + id,
        answer: { field0: 'Blue', field1: parts[1], field2: parts[2][0] },
      });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(JSON.parse((await runPlugin()).stdout)).toEqual([]);
  } finally {
    if (server.listening) server.close();
  }
});
