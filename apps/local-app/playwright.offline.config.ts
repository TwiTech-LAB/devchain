import { defineConfig, devices } from '@playwright/test';

/**
 * The UI specs that need no DevChain: every request is answered in the browser. This config
 * starts only its own UI server. It never reuses a running server, and the API port of that
 * server refuses connections, so a missing mock cannot reach the DevChain of this machine.
 */
const UI_PORT = 5196;
const API_PORT = process.env.OFFLINE_API_PORT || '39517';

export default defineConfig({
  testDir: './test/e2e',
  testMatch: [
    'chat-terminal-narrow-layout.spec.ts',
    'external-rich-edit.spec.ts',
    'external-task-detail-visual.spec.ts',
    'remote-vms-visual.spec.ts',
  ],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // A missing or different picture fails. `--update-snapshots` still writes it on request.
  updateSnapshots: 'none',
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: `http://127.0.0.1:${UI_PORT}`, screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `node test/offline-ui-server.mjs ${UI_PORT}`,
    env: { VITE_API_PORT: API_PORT },
    url: `http://127.0.0.1:${UI_PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
