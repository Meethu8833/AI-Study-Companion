/**
 * Refresh handling (D-014, D-020) and logout failure reporting.
 *
 * Regression tests 4-8. Each refresh consumes a rotating refresh token server-side and a
 * reused token is treated as theft, so the exact number of `/auth/refresh` requests is
 * part of the contract, not an implementation detail.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { installBrowserDoubles } from '../support/browser-doubles'
import {
  deferred,
  errorResponse,
  flushMicrotasks,
  installFakeApi,
  jsonResponse,
  noContentResponse,
  TEST_USER,
  tokenResponse,
  type FakeApi,
} from '../support/fake-api'
import { openTab } from '../support/tabs'

let restoreDoubles: () => void = () => {}
let api: FakeApi | null = null

afterEach(() => {
  api?.uninstall()
  api = null
  restoreDoubles()
  restoreDoubles = () => {}
})

describe('logout failures', () => {
  it('rejects when the server could not be reached, but still clears local state', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) => {
      if (request.path === '/auth/logout') throw new TypeError('Failed to fetch')
      if (request.path === '/auth/login') return tokenResponse('access-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      return errorResponse(404, request.path)
    })

    const session = await openTab()
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })

    await session.login('ada@example.test', 'correct-horse-battery')
    // The caller must learn that the server session may still exist, so the UI can say so
    // instead of claiming a revocation that never happened.
    await expect(session.logout()).rejects.toThrow(/reach the server/i)
    // The device is nonetheless signed out: no usable token may be left behind.
    expect(ended).toBe(1)

    unsubscribe()
  })

  it('rejects when the server answers with an error status', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) => {
      if (request.path === '/auth/logout') return errorResponse(500, 'Internal Server Error')
      if (request.path === '/auth/login') return tokenResponse('access-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      return errorResponse(404, request.path)
    })

    const session = await openTab()
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })
    await session.login('ada@example.test', 'correct-horse-battery')

    await expect(session.logout()).rejects.toThrow()
    expect(ended).toBe(1)

    unsubscribe()
  })
})

describe('refresh de-duplication', () => {
  it('shares one in-flight request between concurrent callers', async () => {
    restoreDoubles = installBrowserDoubles()
    const gate = deferred<void>()
    api = installFakeApi(async (request) => {
      if (request.path !== '/auth/refresh') return errorResponse(404, request.path)
      await gate.promise
      return tokenResponse('shared-token')
    })

    const session = await openTab()
    const first = session.refreshAccessToken()
    await flushMicrotasks()
    const second = session.refreshAccessToken()
    gate.resolve()

    expect(await Promise.all([first, second])).toEqual(['shared-token', 'shared-token'])
    // A second request would rotate the cookie again and can trip the server's reuse
    // detection, logging the user out of a session that was perfectly healthy.
    expect(api.countOf('/auth/refresh')).toBe(1)
  })

  it('sends the refresh cookie and no Authorization header', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('t') : errorResponse(404, request.path),
    )

    const session = await openTab()
    await session.refreshAccessToken()

    const [refresh] = api.callsTo('/auth/refresh')
    expect(refresh.method).toBe('POST')
    expect(refresh.credentials).toBe('include') // without this the browser omits the cookie
    expect(refresh.authorization).toBeNull()
  })
})

describe('stale refresh responses', () => {
  it('does not let a failed refresh clear a newer valid token', async () => {
    restoreDoubles = installBrowserDoubles()
    const gate = deferred<void>()
    api = installFakeApi(async (request) => {
      if (request.path === '/auth/refresh') {
        await gate.promise // still outstanding while the user logs in again
        return errorResponse(401, 'Session expired. Please log in again.')
      }
      if (request.path === '/auth/login') return tokenResponse('token-from-new-login')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      return errorResponse(404, request.path)
    })

    const session = await openTab()
    const losingRefresh = session.refreshAccessToken()
    await flushMicrotasks()

    await session.login('ada@example.test', 'correct-horse-battery')
    expect(api.callsTo('/auth/me').at(-1)?.authorization).toBe('Bearer token-from-new-login')

    gate.resolve()
    expect(await losingRefresh).toBeNull() // the failure is still reported to its caller

    // Before D-020 the client assigned the refresh result unconditionally, so this null
    // wiped the valid token from the newer login and logged out a working session.
    api.reset()
    await session.fetchCurrentUser()
    expect(api.callsTo('/auth/me').at(-1)?.authorization).toBe('Bearer token-from-new-login')
  })

  it('discards a refresh that resolves after logout', async () => {
    restoreDoubles = installBrowserDoubles()
    const gate = deferred<void>()
    api = installFakeApi(async (request) => {
      if (request.path === '/auth/refresh') {
        await gate.promise
        return tokenResponse('token-arriving-too-late')
      }
      if (request.path === '/auth/logout') return noContentResponse()
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      return errorResponse(404, request.path)
    })

    const session = await openTab()
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })

    const inFlight = session.refreshAccessToken()
    await session.logout()
    expect(ended).toBe(1)

    gate.resolve()
    // A late success must not resurrect a session the user deliberately left.
    expect(await inFlight).toBeNull()
    expect(api.countOf('/auth/refresh')).toBe(1)

    // And the discarded token must never be attached to a request.
    const sentTokens = api.requests.map((request) => request.authorization).filter(Boolean)
    expect(sentTokens).not.toContain('Bearer token-arriving-too-late')

    unsubscribe()
  })
})

describe('authFetch retry behaviour', () => {
  it('refreshes once and retries once on 401, then stops', async () => {
    restoreDoubles = installBrowserDoubles()
    let refreshCount = 0
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') {
        refreshCount += 1
        return tokenResponse(`token-${refreshCount}`)
      }
      return errorResponse(401, 'Not authenticated') // the endpoint keeps refusing
    })

    const session = await openTab()
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })

    const response = await session.authFetch('/auth/me')

    expect(response.status).toBe(401)
    expect(api.countOf('/auth/me')).toBe(2) // the original attempt plus exactly one retry
    expect(api.countOf('/auth/refresh')).toBeLessThanOrEqual(2) // bounded: no loop
    // A 401 that survives a *successful* refresh is the endpoint's answer, not a dead
    // session, so the app must not be thrown back to the login screen.
    expect(ended).toBe(0)

    unsubscribe()
  })

  it('ends the session when there is no token and the refresh fails', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi(() => errorResponse(401, 'Session expired. Please log in again.'))

    const session = await openTab()
    let ended = 0
    const unsubscribe = session.onSessionEnded(() => {
      ended += 1
    })

    await expect(session.authFetch('/auth/me')).rejects.toThrow(/session has ended/i)
    expect(ended).toBe(1)

    unsubscribe()
  })
})
