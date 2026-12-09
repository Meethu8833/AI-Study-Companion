import { defineConfig, devices } from '@playwright/test'
import { API_BASE_URL, WEB_ORIGIN, WEB_PORT } from './tests/e2e/env'

/**
 * Slow-motion, visible acceptance run for manual Phase 3 verification.
 *
 * This is a **separate** configuration on purpose: `playwright.config.ts` and
 * `npm run test:e2e` are untouched, so the automated suite keeps running headless, fast
 * and unattended. Nothing here is part of CI.
 *
 * It reuses the e2e infrastructure wholesale — the same `globalSetup`, the same isolated
 * `<POSTGRES_DB>_e2e` database, the same throwaway storage directory under the OS temp
 * directory and the same per-run JWT secret (tests/e2e/env.ts). Development data is never
 * touched.
 *
 * Ports are shifted away from the automated run (see `E2E_*_PORT` below) so an acceptance
 * run and an `npm run test:e2e` run cannot collide if both are started.
 */

/**
 * The browser channel.
 *
 * Previously this preferred locally installed Google Chrome, because the old preview
 * depended on the browser's built-in PDF plugin and Playwright's bundled Chromium ships
 * none. That reason is gone: PDF.js renders onto a canvas with its own worker, so the
 * viewer behaves identically on bundled Chromium and on Chrome, and
 * `navigator.pdfViewerEnabled` is irrelevant to it.
 *
 * Bundled Chromium is therefore the default — it is the same browser the automated suite
 * uses, so what you inspect is what CI checks. Set ACCEPTANCE_CHANNEL=chrome (or msedge)
 * to watch it in a branded browser instead; the "Open in new tab" fallback hands the PDF
 * to that browser's own viewer, which is the one part of the UI where having a real
 * PDF plugin still changes what you see.
 */
function resolveChannel(): string | undefined {
  const requested = process.env.ACCEPTANCE_CHANNEL
  if (!requested || requested === 'chromium') return undefined
  return requested
}

const CHANNEL = resolveChannel()

/** Every Playwright action is slowed to this, so each step is watchable. */
const SLOW_MO_MS = Number(process.env.ACCEPTANCE_SLOW_MO ?? 1500)

export default defineConfig({
  testDir: './tests/acceptance',
  testMatch: /.*\.acceptance\.spec\.ts/,

  // One scenario, run start to finish in order, in a single visible window.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [['list']],

  globalSetup: './tests/e2e/global-setup.ts',

  /*
   * A separate artifact directory from the automated run.
   *
   * Playwright cleans its `outputDir` when a run starts and writes live trace/video
   * recordings into it. The default is `test-results/` for both configs, so an acceptance
   * run and an `npm run test:e2e` run started together deleted each other's in-progress
   * recordings — observed as `ENOENT ... recording.trace` and a failed run. Together with
   * the separate ports and the separate database suffix, this makes the two suites fully
   * independent even when started concurrently by accident.
   */
  outputDir: './test-results/acceptance',

  /*
   * No per-test timeout.
   *
   * The preview checkpoint calls `page.pause()` and waits for a human to inspect the PDF
   * and scroll its pages. Any finite timeout would eventually kill the browser mid
   * inspection, which is exactly what this run exists to avoid. `expect` keeps its own
   * (generous) timeout, so a genuinely stuck assertion still fails rather than hanging
   * forever — the suite does not wait on a condition indefinitely.
   */
  timeout: 0,
  globalTimeout: 0,
  expect: { timeout: 20_000 },

  use: {
    baseURL: WEB_ORIGIN,
    headless: false,
    launchOptions: { slowMo: SLOW_MO_MS },
    viewport: { width: 1440, height: 900 },

    /*
     * Full artefacts for the whole run, not just failures: the point is to review what
     * happened afterwards.
     *
     * These are safe to record. Every account is created in-test with a generated
     * throwaway password (tests/e2e/fixtures.ts), the backend runs on a per-run JWT
     * secret that is never written to disk, and the access token lives only in page
     * memory and the Authorization header — it is never typed into a field, so it never
     * appears on screen. The acceptance spec additionally masks the password fields in
     * screenshots. test-results/ and playwright-report/ are already gitignored.
     */
    video: { mode: 'on', size: { width: 1440, height: 900 } },
    trace: 'on',
    screenshot: 'only-on-failure', // explicit checkpoint screenshots are taken in the spec
    actionTimeout: 0,
    navigationTimeout: 30_000,
  },

  projects: [
    {
      name: 'acceptance-desktop',
      use: {
        /*
         * NOTE ON THE USER AGENT, which has caused confusion in a past run.
         *
         * `devices['Desktop Chrome']` is an emulation preset, and its `userAgent` is a
         * fixed "Windows NT 10.0; Win64; x64" string whatever the host OS is. So a run
         * started from a Linux terminal reports a Windows UA. That is this config's
         * choice, not a property of the machine or a fault in the application. The
         * preset is kept because it also carries the viewport, screen and DPR that make
         * the run representative of a desktop user.
         */
        ...devices['Desktop Chrome'],
        ...(CHANNEL ? { channel: CHANNEL } : {}),
        headless: false,
        viewport: { width: 1440, height: 900 },
      },
    },
  ],

  webServer: {
    /*
     * Builds into its OWN directory, not the default `dist/`.
     *
     * `VITE_API_BASE_URL` is baked into the bundle at build time, so two runs building
     * into one `dist/` overwrite each other's API URL: the second build wins and the
     * first run's browser then talks to the wrong backend, which surfaces as "Can't
     * reach the server" on every test. Separate ports do not help, because the port is
     * inside the artifact. This is the last shared resource between the two suites —
     * with it, ports, the database suffix and the artifact directory all separated, an
     * acceptance run and `npm run test:e2e` are safe to run at the same time.
     */
    command:
      'npx vite build --outDir dist-acceptance --emptyOutDir && ' +
      'npx vite preview --outDir dist-acceptance --port ' + WEB_PORT + ' --strictPort',
    url: WEB_ORIGIN,
    env: { VITE_API_BASE_URL: API_BASE_URL },
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
})
