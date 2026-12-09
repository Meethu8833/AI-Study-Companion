/**
 * Ports, URLs and the test-only backend environment for the end-to-end run.
 *
 * Everything here is deliberately separate from development: a different API port, a
 * different Vite port, and a different database name. No development data is read or
 * written, and no development secret is used.
 */
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Backend under test. Not 8020, so a running development server is never used by mistake. */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 8021)
/** Static frontend under test. Not 5173, so a running `npm run dev` is never used by mistake. */
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5174)

export const API_ORIGIN = `http://localhost:${API_PORT}`
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`
export const API_BASE_URL = `${API_ORIGIN}/api/v1`

/**
 * Suffix of the throwaway database. The development database name never appears alone.
 *
 * `E2E_DB_SUFFIX` can be overridden so two runs can never share a database. That matters
 * because `globalSetup` DROPs and recreates this database: if an acceptance run and an
 * `npm run test:e2e` run used the same name, whichever started second would delete the
 * other's data mid-test. The ports are already separated, but the database name was the
 * remaining shared resource.
 *
 * `npm run test:acceptance` sets `E2E_DB_SUFFIX=_acceptance` (see package.json), so the
 * two suites are isolated by default even when started at the same time. The development
 * database is never a candidate: the suffix is non-empty and is always appended.
 */
const RAW_DB_SUFFIX = process.env.E2E_DB_SUFFIX ?? '_e2e'
if (!/^_[a-z0-9_]+$/.test(RAW_DB_SUFFIX)) {
  // A malformed suffix could make the test database name collide with the development
  // one, which globalSetup would then drop. Fail loudly instead.
  throw new Error(
    `E2E_DB_SUFFIX must match /^_[a-z0-9_]+$/ so it cannot collide with the development ` +
      `database; got "${RAW_DB_SUFFIX}".`,
  )
}
export const E2E_DB_SUFFIX = RAW_DB_SUFFIX

/**
 * Throwaway document storage for the run, created under the OS temporary directory.
 *
 * Deliberately **not** the configured DOCUMENT_STORAGE_ROOT: the end-to-end tests upload
 * real files, and writing them into the development storage directory would mix test
 * uploads into a developer's own library and leave them there. The directory is created in
 * globalSetup and removed on teardown, and its path contains the process id so two runs
 * never share one.
 */
export const E2E_STORAGE_ROOT = join(
  tmpdir(),
  `ai-study-companion-e2e-documents${E2E_DB_SUFFIX}-${process.pid}`,
)

/**
 * A signing secret generated per run. It is never written to a file, never printed and
 * never committed; the real `JWT_SECRET_KEY` from backend/.env is not used.
 */
export const E2E_JWT_SECRET = randomBytes(48).toString('base64url')

/** Environment for the backend process under test, layered over the developer's own .env. */
export function backendEnv(databaseName: string): Record<string, string> {
  return {
    ENVIRONMENT: 'development', // required for REFRESH_COOKIE_SECURE=false over plain HTTP
    POSTGRES_DB: databaseName,
    JWT_SECRET_KEY: E2E_JWT_SECRET,
    REFRESH_COOKIE_SECURE: 'false',
    CORS_ORIGINS: WEB_ORIGIN,
    ACCESS_TOKEN_EXPIRE_MINUTES: '15',
    REFRESH_TOKEN_EXPIRE_DAYS: '7',
    // Uploads land in a throwaway directory, never in the developer's storage root.
    DOCUMENT_STORAGE_ROOT: E2E_STORAGE_ROOT,
    MAX_UPLOAD_SIZE_BYTES: '52428800',
    MAX_PDF_PAGES: '5000',
  }
}
