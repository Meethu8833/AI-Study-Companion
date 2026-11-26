/**
 * Ports, URLs and the test-only backend environment for the end-to-end run.
 *
 * Everything here is deliberately separate from development: a different API port, a
 * different Vite port, and a different database name. No development data is read or
 * written, and no development secret is used.
 */
import { randomBytes } from 'node:crypto'

/** Backend under test. Not 8020, so a running development server is never used by mistake. */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 8021)
/** Static frontend under test. Not 5173, so a running `npm run dev` is never used by mistake. */
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5174)

export const API_ORIGIN = `http://localhost:${API_PORT}`
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`
export const API_BASE_URL = `${API_ORIGIN}/api/v1`

/** Suffix of the throwaway database. The development database name never appears alone. */
export const E2E_DB_SUFFIX = '_e2e'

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
  }
}
