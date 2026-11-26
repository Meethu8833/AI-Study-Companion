/**
 * Cross-tab logout (D-019).
 *
 * Regression tests 1-3: a logout in one tab must end the session in the others, must not
 * make them repeat the server-side revocation, and must not break where
 * `BroadcastChannel` is missing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { installBrowserDoubles } from '../support/browser-doubles'
import { happyPathHandler, installFakeApi, type FakeApi } from '../support/fake-api'
import { openSyncedTab, openTab } from '../support/tabs'

let restoreDoubles: () => void = () => {}
let api: FakeApi | null = null

afterEach(() => {
  api?.uninstall()
  api = null
  restoreDoubles()
  restoreDoubles = () => {}
})

describe('cross-tab logout', () => {
  it('ends the session in another tab without a second /auth/logout request', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi(happyPathHandler())

    const tabA = await openSyncedTab()
    const tabB = await openSyncedTab()

    await tabA.session.login('ada@example.test', 'correct-horse-battery')
    await tabB.session.login('ada@example.test', 'correct-horse-battery')
    expect(tabB.endedCount()).toBe(0) // logging in is not a session end

    api.reset()
    await tabA.session.logout()

    expect(tabB.endedCount()).toBe(1)
    // The receiving tab must not revoke again: the server session is shared and tab A
    // already revoked it. A second call would be a wasted request at best.
    expect(api.countOf('/auth/logout')).toBe(1)

    tabA.stop()
    tabB.stop()
  })

  it('leaves the other tab with no usable access token', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi(happyPathHandler())

    const tabA = await openSyncedTab()
    const tabB = await openSyncedTab()
    await tabA.session.login('ada@example.test', 'correct-horse-battery')
    await tabB.session.login('ada@example.test', 'correct-horse-battery')
    await tabA.session.logout()

    // Tab B's in-memory token is gone, so its next protected call has to refresh first
    // rather than reuse a token the user has logged out of.
    api.reset()
    await tabB.session.authFetch('/auth/me').catch(() => undefined)
    expect(api.countOf('/auth/refresh')).toBe(1)

    tabA.stop()
    tabB.stop()
  })

  it('degrades to a no-op when BroadcastChannel is unavailable', async () => {
    restoreDoubles = installBrowserDoubles({ broadcastChannel: false })
    api = installFakeApi(happyPathHandler())

    expect(Reflect.get(globalThis, 'BroadcastChannel')).toBeUndefined()

    const session = await openTab()
    const stopSync = session.startCrossTabSync()
    expect(typeof stopSync).toBe('function')

    // Logging out must still work and must still clear local state; only the
    // notification to other tabs is lost (documented fallback to expiry convergence).
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })
    await session.login('ada@example.test', 'correct-horse-battery')
    await expect(session.logout()).resolves.toBeUndefined()
    expect(ended).toBe(1)

    unsubscribe()
    stopSync()
  })
})
