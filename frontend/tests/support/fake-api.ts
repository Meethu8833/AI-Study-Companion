/**
 * A scripted `fetch` double for the auth API.
 *
 * Every response is produced locally, so tests never reach a server and never depend on
 * timing. Requests are recorded so a test can assert how many times an endpoint was
 * called — which is the whole point of the de-duplication and no-duplicate-logout tests.
 */
import { vi } from 'vitest'
import type { User } from '../../src/auth/types'

export const TEST_USER: User = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Ada Lovelace',
  email: 'ada@example.test',
  created_at: '2026-01-01T00:00:00Z',
}

export type RecordedRequest = {
  /** Path after the API base URL, e.g. `/auth/refresh`. */
  path: string
  method: string
  authorization: string | null
  credentials: RequestCredentials | undefined
}

export type Handler = (request: RecordedRequest) => Response | Promise<Response>

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function tokenResponse(accessToken: string): Response {
  return jsonResponse({ access_token: accessToken, token_type: 'bearer', expires_in: 900 })
}

export function noContentResponse(): Response {
  return new Response(null, { status: 204 })
}

export function errorResponse(status: number, detail: string): Response {
  return jsonResponse({ detail }, status)
}

export type FakeApi = {
  /** Every request the client made, oldest first. */
  readonly requests: RecordedRequest[]
  /** Requests whose path matches exactly. */
  callsTo(path: string): RecordedRequest[]
  countOf(path: string): number
  reset(): void
  /** Replace the handler mid-test (e.g. to make the next logout fail). */
  setHandler(handler: Handler): void
  uninstall(): void
}

/**
 * Install a fetch double on globalThis for the duration of one test.
 *
 * The handler receives the request; returning a rejected promise (or throwing) simulates
 * a transport failure, which `apiFetch` turns into an `ApiError` with status 0.
 */
export function installFakeApi(handler: Handler): FakeApi {
  const requests: RecordedRequest[] = []
  let current = handler

  const fetchDouble = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString()
    const path = url.replace(/^.*\/api\/v1/, '')
    const recorded: RecordedRequest = {
      path,
      method: (init?.method ?? 'GET').toUpperCase(),
      authorization: new Headers(init?.headers).get('Authorization'),
      credentials: init?.credentials,
    }
    requests.push(recorded)
    return current(recorded)
  })

  const original = globalThis.fetch
  globalThis.fetch = fetchDouble as unknown as typeof fetch

  return {
    requests,
    callsTo: (path) => requests.filter((request) => request.path === path),
    countOf: (path) => requests.filter((request) => request.path === path).length,
    reset: () => {
      requests.length = 0
    },
    setHandler: (next) => {
      current = next
    },
    uninstall: () => {
      globalThis.fetch = original
    },
  }
}

/**
 * An empty document library.
 *
 * Any test that renders the signed-in `App` needs this: the library loads on mount, and an
 * unhandled request would surface as an error alert that has nothing to do with what the
 * test is checking.
 */
export function emptyDocumentsResponse(): Response {
  return jsonResponse({
    items: [],
    total: 0,
    page: 1,
    page_size: 20,
    pages: 0,
    sort: '-created_at',
    search: null,
  })
}

/** True for any request to the documents listing, whatever its query string. */
export function isDocumentsListing(path: string): boolean {
  return path.startsWith('/documents?') || path === '/documents'
}

/** A handler that serves a working session: login, refresh, /me and logout all succeed. */
export function happyPathHandler(options: { accessToken?: string; user?: User } = {}): Handler {
  const { accessToken = 'access-token', user = TEST_USER } = options
  return (request) => {
    if (isDocumentsListing(request.path)) return emptyDocumentsResponse()
    switch (request.path) {
      case '/auth/login':
      case '/auth/refresh':
        return tokenResponse(accessToken)
      case '/auth/logout':
        return noContentResponse()
      case '/auth/me':
        return jsonResponse(user)
      case '/auth/register':
        return jsonResponse(user, 201)
      default:
        return errorResponse(404, `unexpected request to ${request.path}`)
    }
  }
}

/** A promise plus its resolver, for holding a response open while other work happens. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Let all already-queued microtasks run. No timers, so there is nothing arbitrary to wait for. */
export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}
