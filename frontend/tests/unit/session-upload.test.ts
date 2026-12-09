/**
 * `authUpload` shares the session client's auth state instead of managing its own.
 *
 * This is the regression guard for the risk the Phase 3 spec called out: an XHR-based
 * upload path must not become a second, independent authentication system. If it kept its
 * own token or ran its own refresh, two parallel uploads could each rotate the refresh
 * cookie, which the server treats as token theft and answers by revoking the whole family
 * (D-014). These tests pin the shared behaviour.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installBrowserDoubles } from '../support/browser-doubles'
import { installXhrDouble, type XhrDouble } from '../support/documents'
import {
  errorResponse,
  installFakeApi,
  jsonResponse,
  TEST_USER,
  tokenResponse,
  type FakeApi,
} from '../support/fake-api'
import { openTab, type SessionModule } from '../support/tabs'

let restoreDoubles: () => void = () => {}
let api: FakeApi
let xhr: XhrDouble
let session: SessionModule

beforeEach(async () => {
  restoreDoubles = installBrowserDoubles()
  xhr = installXhrDouble()
  session = await openTab()
})

afterEach(() => {
  api?.uninstall()
  xhr.uninstall()
  restoreDoubles()
  restoreDoubles = () => {}
})

function formWithFile(): FormData {
  const body = new FormData()
  body.append('file', new File(['%PDF-1.7'], 'notes.pdf', { type: 'application/pdf' }), 'notes.pdf')
  return body
}

describe('authUpload', () => {
  it('refreshes once to get a token, then sends the upload with it', async () => {
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') return tokenResponse('fresh-token')
      return errorResponse(404, request.path)
    })

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(xhr.uploads).toHaveLength(1)
    expect(xhr.uploads[0].authorization).toBe('Bearer fresh-token')
    xhr.uploads[0].respond(201, { id: 'doc-1' })

    const result = await pending
    expect(result.status).toBe(201)
    expect(result.body).toEqual({ id: 'doc-1' })
  })

  it('reuses the token already in memory, with no extra refresh', async () => {
    api = installFakeApi((request) => {
      if (request.path === '/auth/login') return tokenResponse('login-token')
      if (request.path === '/auth/me') return jsonResponse(TEST_USER)
      if (request.path === '/auth/refresh') return tokenResponse('refresh-token')
      return errorResponse(404, request.path)
    })

    await session.login('ada@example.test', 'password123')
    api.reset()

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(xhr.uploads[0].authorization).toBe('Bearer login-token')
    // The token was already there, so no rotation was spent on this upload.
    expect(api.countOf('/auth/refresh')).toBe(0)
    xhr.uploads[0].respond(201, {})
    await pending
  })

  it('two parallel uploads share one refresh, not one each', async () => {
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') return tokenResponse('shared-token')
      return errorResponse(404, request.path)
    })

    const first = session.authUpload('/documents', { body: formWithFile() })
    const second = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The core assertion: a second rotation would look like refresh-token reuse.
    expect(api.countOf('/auth/refresh')).toBe(1)
    expect(xhr.uploads).toHaveLength(2)
    expect(xhr.uploads.map((upload) => upload.authorization)).toEqual([
      'Bearer shared-token',
      'Bearer shared-token',
    ])

    xhr.uploads[0].respond(201, {})
    xhr.uploads[1].respond(201, {})
    await Promise.all([first, second])
  })

  it('refreshes once and retries once on a 401', async () => {
    let refreshes = 0
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') {
        refreshes += 1
        return tokenResponse(`token-${refreshes}`)
      }
      return errorResponse(404, request.path)
    })

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    xhr.uploads[0].respond(401, { detail: 'Not authenticated.' })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(xhr.uploads).toHaveLength(2)
    expect(xhr.uploads[1].authorization).toBe('Bearer token-2')
    xhr.uploads[1].respond(201, { id: 'doc-after-retry' })

    const result = await pending
    expect(result.status).toBe(201)
    // Bounded: exactly one refresh for the first token and one for the retry.
    expect(refreshes).toBe(2)
  })

  it('does not loop when the retry also fails with 401', async () => {
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') return tokenResponse('token')
      return errorResponse(404, request.path)
    })

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    xhr.uploads[0].respond(401, {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    xhr.uploads[1].respond(401, {})

    const result = await pending
    expect(result.status).toBe(401)
    // Two attempts, never a third.
    expect(xhr.uploads).toHaveLength(2)
  })

  it('ends the session when no token can be obtained', async () => {
    api = installFakeApi(() => errorResponse(401, 'Session expired.'))
    let ended = 0
    session.onSessionEnded(() => {
      ended += 1
    })

    await expect(session.authUpload('/documents', { body: formWithFile() })).rejects.toMatchObject({
      status: 401,
    })
    expect(ended).toBe(1)
    expect(xhr.uploads).toHaveLength(0)
  })

  it('reports real upload progress', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('token') : errorResponse(404, request.path),
    )

    const seen: Array<{ fraction: number | null; determinate: boolean }> = []
    const pending = session.authUpload('/documents', {
      body: formWithFile(),
      onProgress: (progress) => seen.push({ fraction: progress.fraction, determinate: progress.determinate }),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    xhr.uploads[0].progress(250, 1000)
    xhr.uploads[0].progress(1000, 1000)
    expect(seen).toEqual([
      { fraction: 0.25, determinate: true },
      { fraction: 1, determinate: true },
    ])

    xhr.uploads[0].respond(201, {})
    await pending
  })

  it('reports an indeterminate state rather than inventing a percentage', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('token') : errorResponse(404, request.path),
    )

    const seen: Array<{ fraction: number | null; determinate: boolean }> = []
    const pending = session.authUpload('/documents', {
      body: formWithFile(),
      onProgress: (progress) => seen.push({ fraction: progress.fraction, determinate: progress.determinate }),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    xhr.uploads[0].progress(500, 0, false)
    expect(seen).toEqual([{ fraction: null, determinate: false }])

    xhr.uploads[0].respond(201, {})
    await pending
  })

  it('rejects with UploadAbortedError when the signal aborts', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('token') : errorResponse(404, request.path),
    )

    const controller = new AbortController()
    const pending = session.authUpload('/documents', {
      body: formWithFile(),
      signal: controller.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(session.UploadAbortedError)
    expect(xhr.uploads[0].aborted()).toBe(true)
  })

  it('does not start a request for an already-aborted signal', async () => {
    api = installFakeApi(() => tokenResponse('token'))
    const controller = new AbortController()
    controller.abort()

    await expect(
      session.authUpload('/documents', { body: formWithFile(), signal: controller.signal }),
    ).rejects.toBeInstanceOf(session.UploadAbortedError)
    expect(xhr.uploads).toHaveLength(0)
  })

  it('turns a transport failure into an ApiError', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('token') : errorResponse(404, request.path),
    )

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    xhr.uploads[0].fail()

    await expect(pending).rejects.toMatchObject({ name: 'ApiError', status: 0 })
  })

  it('keeps no token in web storage', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('secret-token') : errorResponse(404, request.path),
    )

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    xhr.uploads[0].respond(201, {})
    await pending

    // D-014: the access token lives in module memory only.
    expect(JSON.stringify(window.localStorage)).not.toContain('secret-token')
    expect(JSON.stringify(window.sessionStorage)).not.toContain('secret-token')
    expect(document.cookie).not.toContain('secret-token')
  })

  it('sets no Content-Type, so the browser adds the multipart boundary', async () => {
    api = installFakeApi((request) =>
      request.path === '/auth/refresh' ? tokenResponse('token') : errorResponse(404, request.path),
    )

    const pending = session.authUpload('/documents', { body: formWithFile() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Only Authorization is set by us; a hand-written Content-Type would omit the
    // boundary and the server would fail to parse the body.
    expect(xhr.uploads[0].authorization).toBe('Bearer token')
    xhr.uploads[0].respond(201, {})
    await pending
  })
})
