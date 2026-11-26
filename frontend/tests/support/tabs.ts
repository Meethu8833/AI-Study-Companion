/**
 * Loading `src/auth/session.ts` as independent "tabs".
 *
 * The session client deliberately keeps its access token and in-flight promises in module
 * scope (never in Web Storage), so one module instance *is* one tab. `vi.resetModules()`
 * before each import gives a fresh instance with its own token, which is how a two-tab
 * scenario can be exercised in a single process.
 */
import { vi } from 'vitest'

export type SessionModule = typeof import('../../src/auth/session')

/** Load a fresh, independent instance of the session client. */
export async function openTab(): Promise<SessionModule> {
  vi.resetModules()
  return import('../../src/auth/session')
}

/** A tab plus the bookkeeping a test needs: its session-ended count and its teardown. */
export type Tab = {
  session: SessionModule
  /** How many times this tab was told its session ended. */
  endedCount: () => number
  stop: () => void
}

/** Load a tab with cross-tab sync started and the session-ended listener attached. */
export async function openSyncedTab(): Promise<Tab> {
  const session = await openTab()
  let ended = 0
  const unsubscribe = session.onSessionEnded(() => {
    ended += 1
  })
  const stopSync = session.startCrossTabSync()
  return {
    session,
    endedCount: () => ended,
    stop: () => {
      unsubscribe()
      stopSync()
    },
  }
}
