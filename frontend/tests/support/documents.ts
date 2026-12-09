/**
 * Helpers for the document tests: fixture documents, fake PDF files and an XHR double.
 *
 * `jsdom` has no `XMLHttpRequest.upload` progress events and no real file reading, so
 * uploads are driven through the double below. It is scripted and synchronous, so every
 * assertion is about behaviour rather than timing.
 */
import { vi } from 'vitest'
import type { Document, DocumentListResponse } from '../../src/documents/types'

export function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    id: `doc-${Math.random().toString(36).slice(2, 10)}`,
    title: 'Biology Notes',
    original_filename: 'Biology Notes.pdf',
    mime_type: 'application/pdf',
    file_size: 1024 * 512,
    page_count: 12,
    checksum: 'a'.repeat(64),
    status: 'uploaded',
    created_at: '2026-11-01T10:00:00Z',
    updated_at: '2026-11-01T10:00:00Z',
    ...overrides,
  }
}

export function makeListResponse(
  items: Document[],
  overrides: Partial<DocumentListResponse> = {},
): DocumentListResponse {
  return {
    items,
    total: items.length,
    page: 1,
    page_size: 20,
    pages: items.length === 0 ? 0 : 1,
    sort: '-created_at',
    search: null,
    ...overrides,
  }
}

/**
 * A `Response` carrying PDF bytes, built so `response.blob()` works under jsdom.
 *
 * The body must be a string, not a `Blob`: jsdom's `Blob` has no `.stream()`, which Node's
 * `Response` needs in order to read it ("object.stream is not a function"). A string body
 * plus an explicit Content-Type gives a real blob of the right type.
 */
export function pdfResponse(content = '%PDF-1.7 fake document', status = 200): Response {
  return new Response(content, { status, headers: { 'Content-Type': 'application/pdf' } })
}

/** A `File` that behaves like a chosen PDF. The bytes are never parsed in these tests. */
export function makePdfFile(name = 'notes.pdf', sizeBytes = 2048): File {
  const file = new File([new Uint8Array(sizeBytes)], name, { type: 'application/pdf' })
  // jsdom computes size from the blob parts, but make it explicit for oversized fixtures
  // where allocating the real bytes would be wasteful.
  Object.defineProperty(file, 'size', { value: sizeBytes, configurable: true })
  return file
}

/** A file that is over the 50 MB limit without allocating 50 MB. */
export function makeOversizedFile(name = 'huge.pdf'): File {
  return makePdfFile(name, 60 * 1024 * 1024)
}

export function makeNonPdfFile(name = 'notes.txt'): File {
  const file = new File(['hello'], name, { type: 'text/plain' })
  Object.defineProperty(file, 'size', { value: 5, configurable: true })
  return file
}

export type RecordedUpload = {
  url: string
  authorization: string | null
  /** Resolve the request with a status and JSON body. */
  respond: (status: number, body?: unknown) => void
  /** Fail the request at the transport level. */
  fail: () => void
  /** Emit an upload progress event. */
  progress: (loaded: number, total: number, lengthComputable?: boolean) => void
  aborted: () => boolean
  fileName: string | null
}

export type XhrDouble = {
  /** Every upload started, oldest first. */
  readonly uploads: RecordedUpload[]
  /** Uploads that have neither responded nor failed nor been aborted. */
  pending(): RecordedUpload[]
  uninstall: () => void
}

/**
 * Replace `XMLHttpRequest` with a scripted double for the duration of one test.
 *
 * Recording each request and leaving it open until the test resolves it is what makes the
 * concurrency assertions possible: with two uploads held open, a third must not start.
 */
export function installXhrDouble(): XhrDouble {
  const uploads: RecordedUpload[] = []

  class FakeXhr {
    static readonly UNSENT = 0
    status = 0
    responseText = ''
    responseType = ''
    private listeners = new Map<string, Set<(event: unknown) => void>>()
    private uploadListeners = new Map<string, Set<(event: unknown) => void>>()
    private headers = new Map<string, string>()
    private url = ''
    private settled = false
    private wasAborted = false

    readonly upload = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        const set = this.uploadListeners.get(type) ?? new Set()
        set.add(listener)
        this.uploadListeners.set(type, set)
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        this.uploadListeners.get(type)?.delete(listener)
      },
    }

    open(_method: string, url: string): void {
      this.url = url
    }

    setRequestHeader(name: string, value: string): void {
      this.headers.set(name.toLowerCase(), value)
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
      const set = this.listeners.get(type) ?? new Set()
      set.add(listener)
      this.listeners.set(type, set)
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners.get(type)?.delete(listener)
    }

    private emit(target: Map<string, Set<(event: unknown) => void>>, type: string, event: unknown): void {
      for (const listener of target.get(type) ?? []) listener(event)
    }

    abort(): void {
      if (this.settled) return
      this.settled = true
      this.wasAborted = true
      this.emit(this.listeners, 'abort', {})
    }

    send(body: FormData): void {
      const file = body.get('file')
      uploads.push({
        url: this.url,
        authorization: this.headers.get('authorization') ?? null,
        fileName: file instanceof File ? file.name : null,
        aborted: () => this.wasAborted,
        progress: (loaded, total, lengthComputable = true) => {
          this.emit(this.uploadListeners, 'progress', { loaded, total, lengthComputable })
        },
        respond: (status, responseBody) => {
          if (this.settled) return
          this.settled = true
          this.status = status
          this.responseText = responseBody === undefined ? '' : JSON.stringify(responseBody)
          this.emit(this.listeners, 'load', {})
        },
        fail: () => {
          if (this.settled) return
          this.settled = true
          this.emit(this.listeners, 'error', {})
        },
      })
    }
  }

  const original = Reflect.get(globalThis, 'XMLHttpRequest')
  Reflect.set(globalThis, 'XMLHttpRequest', FakeXhr)

  return {
    uploads,
    pending: () => uploads.filter((upload) => !upload.aborted()),
    uninstall: () => {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, 'XMLHttpRequest')
      } else {
        Reflect.set(globalThis, 'XMLHttpRequest', original)
      }
    },
  }
}

/** Object-URL lifecycle recorder, for the Blob-URL cleanup tests. */
export type ObjectUrlSpy = {
  created: string[]
  revoked: string[]
  /** URLs made but not yet revoked — must be empty after a preview closes. */
  leaked(): string[]
  uninstall: () => void
}

export function installObjectUrlSpy(): ObjectUrlSpy {
  const created: string[] = []
  const revoked: string[] = []
  let counter = 0

  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL

  URL.createObjectURL = vi.fn(() => {
    counter += 1
    const url = `blob:fake/${counter}`
    created.push(url)
    return url
  }) as unknown as typeof URL.createObjectURL

  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url)
  }) as unknown as typeof URL.revokeObjectURL

  return {
    created,
    revoked,
    leaked: () => created.filter((url) => !revoked.includes(url)),
    uninstall: () => {
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    },
  }
}
