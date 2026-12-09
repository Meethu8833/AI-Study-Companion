/**
 * Framework-free auth client.
 *
 * - The access token lives only in this module's memory (never localStorage/sessionStorage).
 * - The refresh token is an HttpOnly cookie the browser sends to /auth/* when
 *   `credentials: 'include'` is set; JavaScript never sees it.
 * - Refreshes are de-duplicated within the tab and serialized across tabs (Web Locks), because
 *   the server rotates the refresh token and treats reuse of an old one as theft.
 * - Logout is broadcast to other tabs over a BroadcastChannel that carries no token or user data.
 */
import { ApiError, API_BASE_URL, apiFetch, NETWORK_ERROR_MESSAGE, toApiError } from '../api/http'
import type { TokenResponse, User } from './types'

const REFRESH_LOCK_NAME = 'ai-study-companion:auth-refresh'
const LOGOUT_CHANNEL_NAME = 'ai-study-companion:auth'
/** The only message ever sent between tabs. Contains no token and no user information. */
const LOGOUT_SIGNAL = 'logout'

let accessToken: string | null = null
let refreshInFlight: Promise<string | null> | null = null
let restoreInFlight: Promise<User | null> | null = null
const sessionEndedListeners = new Set<() => void>()

/**
 * Incremented whenever the session is deliberately ended (logout here or in another tab).
 * A refresh that started before the change resolves into a stale epoch and is discarded,
 * so it can't restore a session the user has just left.
 */
let sessionEpoch = 0

/** Called when a protected request finds the session gone (refresh failed), or another tab logs out. */
export function onSessionEnded(listener: () => void): () => void {
  sessionEndedListeners.add(listener)
  return () => sessionEndedListeners.delete(listener)
}

function notifySessionEnded(): void {
  sessionEndedListeners.forEach((listener) => listener())
}

/** Local-only teardown: forget the token, invalidate in-flight refreshes, tell this tab's listeners. */
function endSession(): void {
  accessToken = null
  sessionEpoch += 1
  refreshInFlight = null
  restoreInFlight = null
  notifySessionEnded()
}

let logoutChannel: BroadcastChannel | null = null

function getLogoutChannel(): BroadcastChannel | null {
  // Not supported in older Safari and in non-browser environments (tests, SSR): degrade silently.
  if (typeof BroadcastChannel === 'undefined') return null
  logoutChannel ??= new BroadcastChannel(LOGOUT_CHANNEL_NAME)
  return logoutChannel
}

/**
 * Listen for logouts in other tabs. A received signal only tears down local state; it never
 * echoes a message back and never calls /auth/logout, so there is no loop and no duplicate
 * revocation request (the originating tab has already revoked the shared server session).
 */
export function startCrossTabSync(): () => void {
  const channel = getLogoutChannel()
  if (!channel) return () => {}

  const onMessage = (event: MessageEvent<unknown>) => {
    if (event.data !== LOGOUT_SIGNAL) return
    endSession()
  }
  channel.addEventListener('message', onMessage)
  return () => channel.removeEventListener('message', onMessage)
}

function broadcastLogout(): void {
  try {
    getLogoutChannel()?.postMessage(LOGOUT_SIGNAL)
  } catch {
    // A closed channel must not fail the logout.
  }
}

function withCrossTabLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(REFRESH_LOCK_NAME, task)
  }
  return task()
}

async function requestNewAccessToken(): Promise<string | null> {
  try {
    const response = await apiFetch('/auth/refresh', { method: 'POST', credentials: 'include' })
    if (!response.ok) return null
    return ((await response.json()) as TokenResponse).access_token
  } catch {
    return null
  }
}

/**
 * Exchange the refresh cookie for a new access token. Concurrent callers share one request.
 *
 * A result is only stored when it is still relevant: a `null` (failed or lost race) never
 * clears a token that a newer refresh has already installed, and no result survives a logout
 * that happened while the request was in flight.
 */
export function refreshAccessToken(): Promise<string | null> {
  // Join the in-flight request instead of starting a second one: each refresh consumes a
  // rotating refresh token, so a redundant call risks server-side reuse detection.
  if (refreshInFlight) return refreshInFlight

  const startedEpoch = sessionEpoch
  const pending: Promise<string | null> = withCrossTabLock(requestNewAccessToken)
    .then((token) => {
      if (sessionEpoch !== startedEpoch) return null // logged out meanwhile: discard
      if (token) accessToken = token
      // A failed refresh leaves any newer valid token in place; authFetch reports the failure.
      return token
    })
    .finally(() => {
      if (refreshInFlight === pending) refreshInFlight = null
    })
  refreshInFlight = pending
  return pending
}

/**
 * fetch() for protected endpoints: sends the access token and, on a 401, refreshes once and
 * retries once. Never loops.
 */
export async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = (token: string) => {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    return apiFetch(path, { ...init, headers })
  }

  const firstToken = accessToken ?? (await refreshAccessToken()) ?? accessToken
  if (!firstToken) {
    endSession()
    throw new ApiError(401, 'Your session has ended. Please log in again.')
  }

  const response = await send(firstToken)
  if (response.status !== 401) return response

  // Another request may already have refreshed while this one was in flight.
  const retryToken =
    accessToken && accessToken !== firstToken
      ? accessToken
      : ((await refreshAccessToken()) ?? (accessToken !== firstToken ? accessToken : null))
  if (!retryToken) {
    endSession()
    return response
  }
  return send(retryToken)
}

/**
 * Upload progress reported by {@link authUpload}.
 *
 * `determinate` is false when the browser gives no usable total, in which case `loaded` is
 * still meaningful but `fraction` must not be shown as a percentage. No percentage is ever
 * invented from elapsed time.
 */
export type UploadProgress = {
  loaded: number
  total: number | null
  /** 0..1, only when `determinate` is true. */
  fraction: number | null
  determinate: boolean
}

export type UploadOptions = {
  body: FormData
  signal?: AbortSignal
  onProgress?: (progress: UploadProgress) => void
}

export type UploadResult = {
  status: number
  /** Parsed JSON body, or null when the response had none. */
  body: unknown
}

export class UploadAbortedError extends Error {
  constructor() {
    super('Upload cancelled.')
    this.name = 'UploadAbortedError'
  }
}

/**
 * One XMLHttpRequest with the access token attached.
 *
 * `fetch` cannot report upload progress, so uploads use XHR. It deliberately shares all of
 * this module's state rather than managing its own: the same in-memory `accessToken`, the
 * same de-duplicated `refreshAccessToken()` and the same `endSession()`. There is no second
 * token store and no second refresh path, so an upload cannot trigger the duplicate
 * rotation that the server treats as token theft (D-014/D-020).
 */
function sendUpload(path: string, token: string, options: UploadOptions): Promise<UploadResult> {
  return new Promise<UploadResult>((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', `${API_BASE_URL}${path}`)
    request.setRequestHeader('Authorization', `Bearer ${token}`)
    // Content-Type is deliberately not set: the browser must add the multipart boundary.
    request.responseType = 'text'

    const abort = () => request.abort()
    options.signal?.addEventListener('abort', abort, { once: true })

    const cleanUp = () => options.signal?.removeEventListener('abort', abort)

    if (options.onProgress) {
      request.upload.addEventListener('progress', (event) => {
        // lengthComputable is false for some proxies and for chunked bodies; in that case
        // the caller shows an indeterminate state rather than a made-up number.
        const determinate = event.lengthComputable && event.total > 0
        options.onProgress?.({
          loaded: event.loaded,
          total: determinate ? event.total : null,
          fraction: determinate ? event.loaded / event.total : null,
          determinate,
        })
      })
    }

    request.addEventListener('load', () => {
      cleanUp()
      let body: unknown = null
      try {
        body = request.responseText ? JSON.parse(request.responseText) : null
      } catch {
        body = null
      }
      resolve({ status: request.status, body })
    })
    request.addEventListener('error', () => {
      cleanUp()
      reject(new ApiError(0, NETWORK_ERROR_MESSAGE))
    })
    request.addEventListener('abort', () => {
      cleanUp()
      reject(new UploadAbortedError())
    })
    request.addEventListener('timeout', () => {
      cleanUp()
      reject(new ApiError(0, NETWORK_ERROR_MESSAGE))
    })

    request.send(options.body)
  })
}

/**
 * Upload a file to a protected endpoint with real progress, refreshing once on a 401.
 *
 * Mirrors `authFetch`'s contract: at most one refresh and at most one retry, so a dead
 * session fails fast instead of looping. A retry re-sends the body, which is safe here
 * because the server rejects a duplicate upload by checksum.
 */
export async function authUpload(path: string, options: UploadOptions): Promise<UploadResult> {
  if (options.signal?.aborted) throw new UploadAbortedError()

  const firstToken = accessToken ?? (await refreshAccessToken()) ?? accessToken
  if (!firstToken) {
    endSession()
    throw new ApiError(401, 'Your session has ended. Please log in again.')
  }

  const result = await sendUpload(path, firstToken, options)
  if (result.status !== 401) return result

  const retryToken =
    accessToken && accessToken !== firstToken
      ? accessToken
      : ((await refreshAccessToken()) ?? (accessToken !== firstToken ? accessToken : null))
  if (!retryToken) {
    endSession()
    return result
  }
  return sendUpload(path, retryToken, options)
}

export async function fetchCurrentUser(): Promise<User> {
  const response = await authFetch('/auth/me')
  if (!response.ok) throw await toApiError(response)
  return (await response.json()) as User
}

/** On page load: try the refresh cookie. Resolves to null when there is no valid session. */
export function restoreSession(): Promise<User | null> {
  if (restoreInFlight) return restoreInFlight

  const pending: Promise<User | null> = (async () => {
    const token = await refreshAccessToken()
    if (!token) return null
    try {
      return await fetchCurrentUser()
    } catch {
      return null
    }
  })().finally(() => {
    if (restoreInFlight === pending) restoreInFlight = null
  })
  restoreInFlight = pending
  return pending
}

export async function login(email: string, password: string): Promise<User> {
  const response = await apiFetch('/auth/login', {
    method: 'POST',
    credentials: 'include', // required for the browser to store the refresh cookie
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!response.ok) throw await toApiError(response)
  // A fresh login supersedes anything in flight from the previous session.
  sessionEpoch += 1
  refreshInFlight = null
  accessToken = ((await response.json()) as TokenResponse).access_token
  return fetchCurrentUser()
}

export async function register(name: string, email: string, password: string): Promise<User> {
  const response = await apiFetch('/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password }),
  })
  if (!response.ok) throw await toApiError(response)
  return (await response.json()) as User
}

/**
 * Revoke the server session and forget the access token.
 *
 * Local state is cleared and other tabs are notified even when the request fails, so the
 * browser never keeps a usable token. The caller is told whether the server actually
 * revoked the session.
 */
export async function logout(): Promise<void> {
  try {
    const response = await apiFetch('/auth/logout', { method: 'POST', credentials: 'include' })
    if (!response.ok) throw await toApiError(response)
  } finally {
    endSession()
    broadcastLogout()
  }
}
