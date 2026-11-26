/**
 * Playwright global setup: an isolated database and a test-only backend.
 *
 * Steps:
 *  1. Read the developer's backend/.env for the PostgreSQL connection only.
 *  2. Drop and recreate `<POSTGRES_DB>_e2e`, then apply the Alembic migrations to it.
 *  3. Start uvicorn against that database with a per-run JWT secret on a test-only port.
 *
 * The development database is never connected to except to issue CREATE/DROP DATABASE for
 * the `_e2e` one, so development user data is never read, modified or deleted.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_BASE_URL, API_PORT, backendEnv, E2E_DB_SUFFIX } from './env'

const HERE = dirname(fileURLToPath(import.meta.url))
export const BACKEND_DIR = join(HERE, '..', '..', '..', 'backend')

/** Parse backend/.env well enough to read the PostgreSQL settings. No values are logged. */
function readBackendEnv(): Record<string, string> {
  const file = join(BACKEND_DIR, '.env')
  if (!existsSync(file)) {
    throw new Error(
      `backend/.env not found at ${file}. The end-to-end tests need the PostgreSQL ` +
        'connection settings from it (see README, "Run the end-to-end tests").',
    )
  }
  const values: Record<string, string> = {}
  for (const rawLine of readFileSync(file, 'utf8').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator === -1) continue
    const key = line.slice(0, separator).trim()
    let value = line.slice(separator + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

/** The Python interpreter of the backend virtualenv, which has the backend's dependencies. */
function pythonExecutable(): string {
  const venvPython = join(BACKEND_DIR, '.venv', 'bin', 'python')
  if (!existsSync(venvPython)) {
    throw new Error(`Backend virtualenv not found at ${venvPython}. Create it as the README describes.`)
  }
  return venvPython
}

/**
 * Run CREATE/DROP DATABASE for the throwaway database through psycopg, using the backend's
 * own virtualenv. The statement is parameterless and the name is built from the configured
 * database plus a fixed suffix, then quoted by psycopg's identifier quoting.
 */
function manageTestDatabase(env: Record<string, string>, databaseName: string, action: 'create' | 'drop'): void {
  const script = `
import os, sys
import psycopg
from psycopg import sql

target = sys.argv[1]
action = sys.argv[2]
conninfo = psycopg.conninfo.make_conninfo(
    host=os.environ["POSTGRES_HOST"],
    port=os.environ["POSTGRES_PORT"],
    user=os.environ["POSTGRES_USER"],
    password=os.environ["POSTGRES_PASSWORD"],
    dbname=os.environ["POSTGRES_DB"],
)
with psycopg.connect(conninfo, autocommit=True) as connection:
    name = sql.Identifier(target)
    connection.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(name))
    if action == "create":
        connection.execute(sql.SQL("CREATE DATABASE {}").format(name))
`
  const result = spawnSync(pythonExecutable(), ['-c', script, databaseName, action], {
    cwd: BACKEND_DIR,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`Could not ${action} the end-to-end database ${databaseName}:\n${result.stderr ?? ''}`)
  }
}

function migrate(env: Record<string, string>): void {
  const result = spawnSync(pythonExecutable(), ['-m', 'alembic', 'upgrade', 'head'], {
    cwd: BACKEND_DIR,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`Alembic migration of the end-to-end database failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`)
  }
}

async function waitForHealth(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no attempt made'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${API_BASE_URL}/health`)
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`The test backend did not become healthy on port ${API_PORT}: ${lastError}`)
}

let backend: ChildProcess | null = null

export default async function globalSetup(): Promise<() => Promise<void>> {
  const fileEnv = readBackendEnv()
  for (const key of ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB']) {
    if (!fileEnv[key]) throw new Error(`backend/.env is missing ${key}, which the end-to-end tests need.`)
  }
  const developmentDatabase = fileEnv.POSTGRES_DB
  const testDatabase = `${developmentDatabase}${E2E_DB_SUFFIX}`

  // Admin connection uses the development database only as an entry point for
  // CREATE DATABASE; no table in it is read or written.
  const adminEnv = {
    POSTGRES_HOST: fileEnv.POSTGRES_HOST,
    POSTGRES_PORT: fileEnv.POSTGRES_PORT,
    POSTGRES_USER: fileEnv.POSTGRES_USER,
    POSTGRES_PASSWORD: fileEnv.POSTGRES_PASSWORD,
    POSTGRES_DB: developmentDatabase,
  }
  manageTestDatabase(adminEnv, testDatabase, 'create')

  const appEnv = { ...adminEnv, ...backendEnv(testDatabase) }
  migrate(appEnv)

  backend = spawn(
    pythonExecutable(),
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(API_PORT), '--log-level', 'warning'],
    { cwd: BACKEND_DIR, env: { ...process.env, ...appEnv }, stdio: ['ignore', 'inherit', 'inherit'] },
  )
  backend.on('exit', (code, signal) => {
    if (code !== 0 && signal === null) {
      console.error(`The test backend exited unexpectedly with code ${code}.`)
    }
  })

  await waitForHealth()

  return async () => {
    if (backend && backend.exitCode === null) {
      backend.kill('SIGTERM')
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          backend?.kill('SIGKILL')
          resolve(undefined)
        }, 5_000)
        backend?.on('exit', () => {
          clearTimeout(timer)
          resolve(undefined)
        })
      })
    }
    // Leave no throwaway database behind.
    manageTestDatabase(adminEnv, testDatabase, 'drop')
  }
}
