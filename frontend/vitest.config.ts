import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

/**
 * Unit and component tests.
 *
 * Kept separate from vite.config.ts so the application build never loads test config and
 * the Tailwind plugin never runs for tests (components are asserted by role and text, not
 * by generated CSS).
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: false, // tests import describe/it/expect explicitly, like the rest of the codebase
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    // Playwright owns tests/e2e; running them under Vitest would start no browser.
    exclude: ['tests/e2e/**', 'node_modules/**'],
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
})
