// The UI server of playwright.offline.config.ts: Vite without a DevChain API behind it.
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const uiPort = Number(process.argv[2]);
const apiPort = Number(process.env.VITE_API_PORT);

const answers = await new Promise((resolve) => {
  const socket = connect(apiPort, '127.0.0.1');
  socket.once('connect', () => {
    socket.destroy();
    resolve(true);
  });
  socket.once('error', () => resolve(false));
});
if (answers) {
  console.error(
    `Port ${apiPort} must refuse connections, but a program answers on it. ` +
      'Stop that program, or set OFFLINE_API_PORT to an unused port.',
  );
  process.exit(1);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({
  root,
  // A page that reloads during a test loses its state, so a file that changes must not reload it.
  server: { host: '127.0.0.1', port: uiPort, strictPort: true, hmr: false, watch: null },
});
await server.listen();
