/**
 * Regression: one selected file must produce exactly one upload request, including under
 * React's development StrictMode.
 *
 * The bug this pins down (D-033): the queue's `pump` started requests from inside a
 * `setItems` updater. React deliberately invokes updaters twice in StrictMode to surface
 * impure ones, so every upload was sent twice — the browser showed a 201 for the first
 * request and a 409 (duplicate, detected by checksum) for the second, leaving the document
 * in the library but the queue item marked failed.
 *
 * These tests render inside `<StrictMode>` on purpose; the rest of the suite in
 * `upload-queue.test.tsx` renders without it, which is why the defect was invisible there.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StrictMode } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MAX_CONCURRENT_UPLOADS, useUploadQueue } from '../../src/documents/useUploadQueue'
import type { Document } from '../../src/documents/types'
import {
  installXhrDouble,
  makeDocument,
  makePdfFile,
  type XhrDouble,
} from '../support/documents'
import { installFakeApi, tokenResponse, type FakeApi } from '../support/fake-api'

let xhr: XhrDouble
let api: FakeApi

beforeEach(() => {
  xhr = installXhrDouble()
  api = installFakeApi((request) => {
    if (request.path === '/auth/refresh') return tokenResponse('access-token')
    return new Response(null, { status: 404 })
  })
})

afterEach(() => {
  xhr.uninstall()
  api.uninstall()
})

function QueueHost({ onUploaded }: { onUploaded?: (document: Document) => void } = {}) {
  const queue = useUploadQueue({ onUploaded })
  return (
    <div>
      <button type="button" onClick={() => queue.enqueue([makePdfFile('one.pdf')])}>
        add one
      </button>
      <button
        type="button"
        onClick={() =>
          queue.enqueue([makePdfFile('a.pdf'), makePdfFile('b.pdf'), makePdfFile('c.pdf')])
        }
      >
        add three
      </button>
      <ul>
        {queue.items.map((item) => (
          <li key={item.id} data-testid="item">
            <span data-testid="name">{item.file.name}</span>
            <span data-testid="status">{item.status}</span>
            <button type="button" onClick={() => queue.retry(item.id)}>
              retry {item.file.name}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function rows() {
  return screen.queryAllByTestId('item').map((row) => ({
    name: row.querySelector('[data-testid="name"]')?.textContent ?? '',
    status: row.querySelector('[data-testid="status"]')?.textContent ?? '',
  }))
}

/**
 * Let every microtask and timer callback drain, so a duplicate request scheduled behind
 * the first one would have been recorded by the time the assertion runs.
 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('upload queue under StrictMode', () => {
  it('sends exactly one request for one selected file', async () => {
    render(
      <StrictMode>
        <QueueHost />
      </StrictMode>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))

    await waitFor(() => expect(xhr.uploads).toHaveLength(1))
    await settle()

    // The duplicate second request is what produced the 409 in the browser.
    expect(xhr.uploads).toHaveLength(1)
    expect(xhr.uploads[0].fileName).toBe('one.pdf')
    expect(xhr.pending()).toHaveLength(1)
  })

  it('sends one request per file for a multi-file selection', async () => {
    render(
      <StrictMode>
        <QueueHost />
      </StrictMode>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'add three' }))

    await waitFor(() => expect(xhr.uploads).toHaveLength(MAX_CONCURRENT_UPLOADS))
    await settle()

    // Concurrency still holds, and the two in flight are two different files.
    expect(xhr.uploads).toHaveLength(MAX_CONCURRENT_UPLOADS)
    expect(new Set(xhr.uploads.map((upload) => upload.fileName)).size).toBe(
      MAX_CONCURRENT_UPLOADS,
    )

    // Finishing one frees exactly one slot, and the third file is sent exactly once.
    await act(async () => {
      xhr.uploads[0].respond(201, makeDocument())
    })
    await waitFor(() => expect(xhr.uploads).toHaveLength(3))
    await settle()
    expect(xhr.uploads).toHaveLength(3)
    expect(new Set(xhr.uploads.map((upload) => upload.fileName)).size).toBe(3)
  })

  it('still sends exactly one request for a deliberate retry', async () => {
    render(
      <StrictMode>
        <QueueHost />
      </StrictMode>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].respond(503, { detail: 'The file could not be stored.' })
    })
    await waitFor(() => expect(rows()[0].status).toBe('error'))

    await userEvent.click(screen.getByRole('button', { name: 'retry one.pdf' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(2))
    await settle()

    // A retry is one more request, not two: the duplicate guard must not block it either.
    expect(xhr.uploads).toHaveLength(2)

    await act(async () => {
      xhr.uploads[1].respond(201, makeDocument())
    })
    await waitFor(() => expect(rows()[0].status).toBe('done'))
  })

  it('reports success once, with no duplicate 409 for the same file', async () => {
    const uploaded: Document[] = []
    render(
      <StrictMode>
        <QueueHost onUploaded={(document) => uploaded.push(document)} />
      </StrictMode>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].respond(201, makeDocument({ title: 'one' }))
    })

    await waitFor(() => expect(rows()[0].status).toBe('done'))
    await settle()

    // The bug ended here with status 'error' ("already uploaded") despite the 201.
    expect(rows()[0].status).toBe('done')
    expect(xhr.uploads).toHaveLength(1)
    expect(uploaded).toHaveLength(1)
  })
})
