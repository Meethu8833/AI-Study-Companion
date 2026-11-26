/**
 * Session restoration on page load (regression test 9) and the storage guarantee from
 * D-014: tokens live in memory only.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { installBrowserDoubles } from '../support/browser-doubles'
import {
  errorResponse,
  happyPathHandler,
  installFakeApi,
  jsonResponse,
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

describe('restoreSession', () => {
  it('returns the user and de-duplicates concurrent callers', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi(happyPathHandler())

    const session = await openTab()
    const [first, second] = await Promise.all([session.restoreSession(), session.restoreSession()])

    expect(first).toEqual(TEST_USER)
    expect(second).toEqual(TEST_USER)
    // React StrictMode runs the mount effect twice; one refresh must still be enough,
    // because each one rotates the refresh cookie.
    expect(api.countOf('/auth/refresh')).toBe(1)
    expect(api.countOf('/auth/me')).toBe(1)
  })

  it('returns null when there is no valid refresh cookie', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi(() => errorResponse(401, 'Session expired. Please log in again.'))

    const session = await openTab()
    expect(await session.restoreSession()).toBeNull()
    expect(api.countOf('/auth/me')).toBe(0) // no point asking without a token
  })

  it('returns null when the refresh works but /auth/me does not', async () => {
    restoreDoubles = installBrowserDoubles()
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('t') : errorResponse(401, 'Not authenticated'),
    )

    const session = await openTab()
    expect(await session.restoreSession()).toBeNull()
  })

  it('works in a browser without the Web Locks API', async () => {
    restoreDoubles = installBrowserDoubles({ webLocks: false })
    api = installFakeApi(happyPathHandler())

    const session = await openTab()
    expect(await session.restoreSession()).toEqual(TEST_USER)
  })
})

describe('token storage', () => {
  it('never writes the access token to localStorage or sessionStorage', async () => {
    restoreDoubles = installBrowserDoubles()
    const secret = 'super-secret-access-token'
    api = installFakeApi((request) => {
      if (request.path === '/auth/login' || request.path === '/auth/refresh') return tokenResponse(secret)
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      return errorResponse(404, request.path)
    })

    const session = await openTab()
    await session.login('ada@example.test', 'correct-horse-battery')
    await session.refreshAccessToken()
    await session.fetchCurrentUser()

    // An injected script must find nothing to steal: this is why D-014 keeps the token in
    // module scope and the refresh token in an HttpOnly cookie.
    for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
      const dump: string[] = []
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (key === null) continue
        dump.push(key, storage.getItem(key) ?? '')
      }
      expect(dump.join('\u0000')).not.toContain(secret)
      expect(storage.length).toBe(0)
    }
    expect(globalThis.document.cookie).not.toContain(secret)

    // The token is used, though: it is attached to protected requests.
    expect(api.callsTo('/auth/me').at(-1)?.authorization).toBe(`Bearer ${secret}`)
  })
})
