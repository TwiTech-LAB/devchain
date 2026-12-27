import { test as base } from '@playwright/test';

/** The paths that the Vite server passes on to a DevChain API (`server.proxy` in vite.config.ts). */
const PROXIED = /^\/(api|health|socket\.io|r\/)/;

/**
 * A test whose browser contacts only the UI server. A request that the spec does not mock is
 * answered here with 503, because the answer of a DevChain that happens to run depends on its
 * data. A route of the spec itself wins over these.
 */
export const test = base.extend<{ noServer: void }>({
  noServer: [
    async ({ context, page, baseURL }, use, testInfo) => {
      const { origin, host } = new URL(baseURL!);
      await context.route(
        (url) => url.origin !== origin || PROXIED.test(url.pathname),
        (route) => route.fulfill({ status: 503, json: { message: 'Not part of this fixture' } }),
      );
      await context.route(
        (url) => url.pathname === '/health',
        (route) => route.fulfill({ json: { status: 'ok' } }),
      );
      // A connected Socket.IO peer that never sends an event.
      await context.routeWebSocket(
        (url) => url.host !== host || PROXIED.test(url.pathname),
        (socket) => {
          socket.send('0{"sid":"offline","upgrades":[],"pingInterval":25000,"pingTimeout":20000}');
          socket.onMessage((message) => {
            if (message === '40') socket.send('40{"sid":"offline-socket"}');
          });
        },
      );

      await use();

      // The browser lets a request continue to the server if the page closes before its route
      // answered. Leaving the page cancels such requests while the routes still exist.
      if (testInfo.status !== testInfo.expectedStatus) {
        const body = await page.screenshot().catch(() => undefined);
        if (body) await testInfo.attach('last-page', { body, contentType: 'image/png' });
      }
      await page.goto('about:blank');
    },
    { auto: true },
  ],
});
