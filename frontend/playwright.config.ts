import { defineConfig, devices } from '@playwright/test'
import { API_BASE_URL, WEB_ORIGIN, WEB_PORT } from './tests/e2e/env'

/**
 * Real-browser tests against a production build of the frontend and a test-only backend.
 *
 * `globalSetup` creates the isolated `<POSTGRES_DB>_e2e` database, migrates it and starts
 * the backend (see tests/e2e/global-setup.ts). The frontend is served by `vite preview`,
 * so the tests exercise the same bundle that would be deployed.
 *
 * Chromium only, as agreed for this task. Adding Firefox/WebKit is a `projects` entry plus
 * `npx playwright install`.
 */
export default defineConfig({
  testDir: './tests/e2e',
  // Tests share one backend and one database, so they run one at a time: a parallel
  // worker truncating or registering users would make the others non-deterministic.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0, // a retry would hide the flakiness it is meant to paper over
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  globalSetup: './tests/e2e/global-setup.ts',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: WEB_ORIGIN,
    // Artifacts are kept only for failures, and the traces/screenshots below contain no
    // real credentials: every test account is created with a generated throwaway password.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /mobile\./,
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 7'] },
      testMatch: /mobile\./,
    },
  ],
  webServer: {
    // The built bundle, with the API pointed at the test-only backend.
    command: 'npm run build && npx vite preview --port ' + WEB_PORT + ' --strictPort',
    url: WEB_ORIGIN,
    env: { VITE_API_BASE_URL: API_BASE_URL },
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
})
