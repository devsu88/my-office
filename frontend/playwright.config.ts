import { defineConfig } from '@playwright/test'

// End-to-end tests (`npm run e2e` builds the SPA first): the built SPA served by the real backend
// with fake models (backend/tests/e2e_server.py), driven in the system Google Chrome, so no
// Playwright browser download is needed. One worker: the tests share the backend and its database.
const port = 8766

export default defineConfig({
  testDir: 'e2e',
  testMatch: /.*\.e2e\.ts/, // not *.spec.ts, which Vitest would also collect
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  reporter: 'list', // the html reporter would open a browser on failure and hang verify.sh
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: 'chrome',
  },
  webServer: {
    command: `uv run python -m tests.e2e_server --port ${port}`,
    cwd: '../backend',
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false, // a leftover server would answer with old code
    // SIGTERM lets uvicorn shut down and the server remove its temp data dir. The timeout leaves
    // room for the ingest worker's own 5 s stop before Playwright falls back to SIGKILL.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
  },
})
