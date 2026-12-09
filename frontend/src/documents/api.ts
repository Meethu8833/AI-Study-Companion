/**
 * Document API client.
 *
 * Every call goes through `authFetch`/`authUpload` from `src/auth/session.ts`, so the
 * access token, the de-duplicated refresh and the logged-out transition are the existing
 * ones. Nothing here touches a token directly and nothing is stored in the browser.
 */
import { ApiError, toApiError } from '../api/http'
import { authFetch, authUpload, type UploadProgress } from '../auth/session'
import type {
  Document,
  DocumentDeletedResponse,
  DocumentListResponse,
  DocumentSort,
} from './types'

/** Must match the backend's `MAX_UPLOAD_SIZE_BYTES` default (50 MiB). */
export const MAX_UPLOAD_SIZE_BYTES = 52_428_800
export const MAX_UPLOAD_SIZE_LABEL = '50 MB'
export const ACCEPTED_MIME_TYPE = 'application/pdf'
export const ACCEPTED_EXTENSION = '.pdf'

export const DEFAULT_PAGE_SIZE = 20

export type ListParams = {
  page?: number
  pageSize?: number
  search?: string
  sort?: DocumentSort
  signal?: AbortSignal
}

export async function listDocuments(params: ListParams = {}): Promise<DocumentListResponse> {
  const query = new URLSearchParams()
  query.set('page', String(params.page ?? 1))
  query.set('page_size', String(params.pageSize ?? DEFAULT_PAGE_SIZE))
  if (params.sort) query.set('sort', params.sort)
  const search = params.search?.trim()
  if (search) query.set('search', search)

  const response = await authFetch(`/documents?${query.toString()}`, { signal: params.signal })
  if (!response.ok) throw await toApiError(response)
  return (await response.json()) as DocumentListResponse
}

export async function renameDocument(id: string, title: string): Promise<Document> {
  const response = await authFetch(`/documents/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  if (!response.ok) throw await toApiError(response)
  return (await response.json()) as Document
}

export async function deleteDocument(id: string): Promise<DocumentDeletedResponse> {
  const response = await authFetch(`/documents/${id}`, { method: 'DELETE' })
  if (!response.ok) throw await toApiError(response)
  return (await response.json()) as DocumentDeletedResponse
}

/**
 * Fetch a document's bytes for inline display.
 *
 * Returned as a Blob so the caller can create an object URL. The token travels in the
 * `Authorization` header, never in the URL: a token in a query string would end up in
 * browser history, in the referrer and in any server log.
 */
export async function fetchDocumentBlob(
  id: string,
  kind: 'preview' | 'download' = 'preview',
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await authFetch(`/documents/${id}/${kind}`, { signal })
  if (!response.ok) throw await toApiError(response)
  const blob = await response.blob()
  // Force the type: a Blob typed as something else would not be rendered by the viewer,
  // and the bytes have already been validated as a PDF by the server.
  return blob.type === ACCEPTED_MIME_TYPE ? blob : new Blob([blob], { type: ACCEPTED_MIME_TYPE })
}

/**
 * Fetch a document's bytes for the PDF.js viewer.
 *
 * An `ArrayBuffer` rather than a Blob, because that is what `getDocument({ data })`
 * takes. Going through a Blob and an object URL would mean PDF.js re-fetching the bytes
 * from a `blob:` URL it would have to be handed — an extra copy of up to 50 MiB, and an
 * extra URL to remember to revoke. Passing the buffer keeps one copy and nothing to
 * revoke.
 *
 * The token travels in the `Authorization` header, exactly as for the other calls here.
 * No URL ever carries it, so nothing lands in history, the referrer or a server log.
 *
 * Note: PDF.js takes ownership of the buffer and may transfer it to the worker, after
 * which it is detached. Callers must not keep or re-read it.
 */
export async function fetchDocumentBytes(
  id: string,
  kind: 'preview' | 'download' = 'preview',
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await authFetch(`/documents/${id}/${kind}`, { signal })
  if (!response.ok) throw await toApiError(response)
  return await response.arrayBuffer()
}

export type UploadOutcome =
  | { ok: true; document: Document }
  | { ok: false; message: string; retryable: boolean }

/**
 * Upload one PDF.
 *
 * One request per file, so one rejected file never fails the rest of a batch. The
 * backend's answer is authoritative: the client-side checks in `validation.ts` exist only
 * to give faster feedback.
 */
export async function uploadDocument(options: {
  file: File
  signal?: AbortSignal
  onProgress?: (progress: UploadProgress) => void
}): Promise<UploadOutcome> {
  const body = new FormData()
  body.append('file', options.file, options.file.name)

  const { status, body: payload } = await authUpload('/documents', {
    body,
    signal: options.signal,
    onProgress: options.onProgress,
  })

  if (status === 201) {
    return { ok: true, document: payload as Document }
  }
  return { ok: false, message: errorMessageFor(status, payload), retryable: isRetryable(status) }
}

/**
 * Whether re-sending the identical request could ever succeed.
 *
 * 4xx answers describe the file or the request, so a retry would fail the same way and the
 * UI must not offer one. A 5xx or a transport failure may be transient.
 */
export function isRetryable(status: number): boolean {
  if (status === 0) return true // network failure
  if (status === 408 || status === 429) return true
  return status >= 500
}

/** A user-facing message for an upload failure, preferring the server's own `detail`. */
function errorMessageFor(status: number, payload: unknown): string {
  const detail = (payload as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string' && detail) return detail
  if (Array.isArray(detail)) {
    const first = (detail as Array<{ msg?: string }>)[0]
    if (first?.msg) return first.msg.replace(/^Value error, /, '')
  }
  if (status === 413) return `This file is larger than the ${MAX_UPLOAD_SIZE_LABEL} limit.`
  if (status === 409) return 'You have already uploaded this file.'
  if (status === 401) return 'Your session has ended. Please log in again.'
  if (status === 0) return "Can't reach the server. Check your connection and try again."
  return 'The upload failed. Please try again.'
}

/** Turn any thrown value from this module into a message safe to display. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error && error.message) return error.message
  return 'Something went wrong. Please try again.'
}
