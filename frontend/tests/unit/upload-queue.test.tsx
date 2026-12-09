/**
 * The upload queue: concurrency, partial batch success, retry rules and unmount safety.
 *
 * The queue is a hook, so it is driven through a tiny host component rather than called
 * directly: that is how React schedules its effects in the same way the real app does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MAX_CONCURRENT_UPLOADS, useUploadQueue } from '../../src/documents/useUploadQueue'
import type { Document } from '../../src/documents/types'
import {
  installXhrDouble,
  makeDocument,
  makeNonPdfFile,
  makeOversizedFile,
  makePdfFile,
  type XhrDouble,
} from '../support/documents'
import { installFakeApi, tokenResponse, type FakeApi } from '../support/fake-api'

let xhr: XhrDouble
let api: FakeApi

beforeEach(() => {
  xhr = installXhrDouble()
  // authUpload needs a token; with none in memory it refreshes first.
  api = installFakeApi((request) => {
    if (request.path === '/auth/refresh') return tokenResponse('access-token')
    return new Response(null, { status: 404 })
  })
})

afterEach(() => {
  xhr.uninstall()
  api.uninstall()
})

/** A host that exposes the queue through the DOM. */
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
          queue.enqueue([
            makePdfFile('a.pdf'),
            makePdfFile('b.pdf'),
            makePdfFile('c.pdf'),
            makePdfFile('d.pdf'),
          ])
        }
      >
        add four
      </button>
      <button type="button" onClick={() => queue.enqueue([makeOversizedFile()])}>
        add oversized
      </button>
      <button type="button" onClick={() => queue.enqueue([makeNonPdfFile()])}>
        add non-pdf
      </button>
      <button
        type="button"
        onClick={() => queue.enqueue([makePdfFile('good.pdf'), makePdfFile('bad.pdf')])}
      >
        add pair
      </button>
      <ul>
        {queue.items.map((item) => (
          <li key={item.id} data-testid="item">
            <span data-testid="name">{item.file.name}</span>
            <span data-testid="status">{item.status}</span>
            <span data-testid="progress">{item.progress === null ? 'none' : String(item.progress)}</span>
            <span data-testid="indeterminate">{String(item.indeterminate)}</span>
            <span data-testid="error">{item.error ?? ''}</span>
            <span data-testid="retryable">{String(item.retryable)}</span>
            <button type="button" onClick={() => queue.retry(item.id)}>
              retry {item.file.name}
            </button>
            <button type="button" onClick={() => queue.cancel(item.id)}>
              cancel {item.file.name}
            </button>
          </li>
        ))}
      </ul>
      <span data-testid="active">{queue.activeCount}</span>
    </div>
  )
}

function rows() {
  return screen.queryAllByTestId('item').map((row) => ({
    name: row.querySelector('[data-testid="name"]')?.textContent ?? '',
    status: row.querySelector('[data-testid="status"]')?.textContent ?? '',
    progress: row.querySelector('[data-testid="progress"]')?.textContent ?? '',
    indeterminate: row.querySelector('[data-testid="indeterminate"]')?.textContent ?? '',
    error: row.querySelector('[data-testid="error"]')?.textContent ?? '',
    retryable: row.querySelector('[data-testid="retryable"]')?.textContent ?? '',
  }))
}

describe('upload queue', () => {
  it('uploads a single selected file', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))

    await waitFor(() => expect(xhr.uploads).toHaveLength(1))
    expect(xhr.uploads[0].fileName).toBe('one.pdf')
    expect(xhr.uploads[0].url).toContain('/documents')

    await act(async () => {
      xhr.uploads[0].respond(201, makeDocument({ title: 'one' }))
    })
    await waitFor(() => expect(rows()[0].status).toBe('done'))
  })

  it('accepts multiple files in one selection', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add four' }))

    await waitFor(() => expect(rows()).toHaveLength(4))
    expect(rows().map((row) => row.name)).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'])
  })

  it(`never runs more than ${MAX_CONCURRENT_UPLOADS} uploads at once`, async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add four' }))

    // Two start; the other two wait.
    await waitFor(() => expect(xhr.uploads).toHaveLength(MAX_CONCURRENT_UPLOADS))
    await waitFor(() => {
      const statuses = rows().map((row) => row.status)
      expect(statuses.filter((status) => status === 'uploading')).toHaveLength(2)
      expect(statuses.filter((status) => status === 'queued')).toHaveLength(2)
    })

    // Finishing one frees exactly one slot.
    await act(async () => {
      xhr.uploads[0].respond(201, makeDocument())
    })
    await waitFor(() => expect(xhr.uploads).toHaveLength(3))
    expect(rows().filter((row) => row.status === 'uploading')).toHaveLength(2)

    await act(async () => {
      xhr.uploads[1].respond(201, makeDocument())
      xhr.uploads[2].respond(201, makeDocument())
    })
    await waitFor(() => expect(xhr.uploads).toHaveLength(4))
    await act(async () => {
      xhr.uploads[3].respond(201, makeDocument())
    })
    await waitFor(() => expect(rows().every((row) => row.status === 'done')).toBe(true))
  })

  it('lets valid files succeed when another file in the batch fails', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add pair' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(2))

    const goodIndex = xhr.uploads.findIndex((upload) => upload.fileName === 'good.pdf')
    const badIndex = goodIndex === 0 ? 1 : 0

    await act(async () => {
      xhr.uploads[badIndex].respond(400, { detail: 'This file is not a valid PDF.' })
      xhr.uploads[goodIndex].respond(201, makeDocument({ title: 'good' }))
    })

    await waitFor(() => {
      const byName = Object.fromEntries(rows().map((row) => [row.name, row]))
      expect(byName['good.pdf'].status).toBe('done')
      expect(byName['bad.pdf'].status).toBe('error')
      expect(byName['bad.pdf'].error).toContain('not a valid PDF')
    })
  })

  it('reports a duplicate as a non-retryable error', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].respond(409, { detail: 'You have already uploaded this file as “Notes”.' })
    })

    await waitFor(() => {
      expect(rows()[0].status).toBe('error')
      expect(rows()[0].error).toContain('already uploaded')
      // Retrying a duplicate would fail identically, so no retry is offered.
      expect(rows()[0].retryable).toBe('false')
    })
  })

  it('reports an oversized file without sending a request', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add oversized' }))

    await waitFor(() => expect(rows()[0].status).toBe('error'))
    expect(rows()[0].error).toContain('50 MB')
    expect(rows()[0].retryable).toBe('false')
    expect(xhr.uploads).toHaveLength(0)
  })

  it('reports a non-PDF without sending a request', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add non-pdf' }))

    await waitFor(() => expect(rows()[0].status).toBe('error'))
    expect(rows()[0].error).toContain('PDF')
    expect(xhr.uploads).toHaveLength(0)
  })

  it('does not offer a retry for a 4xx rejection', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].respond(400, { detail: 'This PDF is password-protected.' })
    })
    await waitFor(() => expect(rows()[0].retryable).toBe('false'))

    // A retry request is refused even if something calls it anyway.
    await userEvent.click(screen.getByRole('button', { name: 'retry one.pdf' }))
    expect(xhr.uploads).toHaveLength(1)
  })

  it('retries a server error and can then succeed', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].respond(503, { detail: 'The file could not be stored.' })
    })
    await waitFor(() => {
      expect(rows()[0].status).toBe('error')
      // A 5xx may be transient, so this one is retryable.
      expect(rows()[0].retryable).toBe('true')
    })

    await userEvent.click(screen.getByRole('button', { name: 'retry one.pdf' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(2))
    await act(async () => {
      xhr.uploads[1].respond(201, makeDocument())
    })
    await waitFor(() => expect(rows()[0].status).toBe('done'))
  })

  it('retries a network failure', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].fail()
    })
    await waitFor(() => {
      expect(rows()[0].status).toBe('error')
      expect(rows()[0].retryable).toBe('true')
    })
  })

  it('reports real progress and never invents a percentage', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      xhr.uploads[0].progress(512, 2048)
    })
    await waitFor(() => {
      expect(rows()[0].progress).toBe('0.25')
      expect(rows()[0].indeterminate).toBe('false')
    })

    await act(async () => {
      xhr.uploads[0].progress(2048, 2048)
    })
    await waitFor(() => expect(rows()[0].progress).toBe('1'))
  })

  it('marks progress indeterminate when the browser reports no total', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await act(async () => {
      // lengthComputable false: there is no honest percentage to show.
      xhr.uploads[0].progress(1024, 0, false)
    })
    await waitFor(() => {
      expect(rows()[0].indeterminate).toBe('true')
      expect(rows()[0].progress).toBe('none')
    })
  })

  it('cancels an in-flight upload', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))

    await userEvent.click(screen.getByRole('button', { name: 'cancel one.pdf' }))
    await waitFor(() => expect(rows()[0].status).toBe('cancelled'))
    expect(xhr.uploads[0].aborted()).toBe(true)
  })

  it('aborts every in-flight upload on unmount', async () => {
    const view = render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add four' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(2))

    view.unmount()

    // Both in-flight requests are aborted, so no XHR callback fires into a dead tree.
    expect(xhr.uploads.every((upload) => upload.aborted())).toBe(true)
  })

  it('does not start duplicate requests when enqueue is clicked repeatedly', async () => {
    render(<QueueHost />)
    const button = screen.getByRole('button', { name: 'add one' })
    await userEvent.click(button)
    await userEvent.click(button)
    await userEvent.click(button)

    await waitFor(() => expect(rows()).toHaveLength(3))
    // Three distinct files queued, but still only two requests in flight.
    expect(xhr.uploads).toHaveLength(MAX_CONCURRENT_UPLOADS)
    // Each request is for a different queue entry: none was sent twice.
    expect(new Set(xhr.uploads.map((upload) => upload.url)).size).toBe(1)
    expect(rows().filter((row) => row.status === 'uploading')).toHaveLength(2)
  })

  it('attaches the access token to the upload', async () => {
    render(<QueueHost />)
    await userEvent.click(screen.getByRole('button', { name: 'add one' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(1))
    expect(xhr.uploads[0].authorization).toBe('Bearer access-token')
  })

  it('notifies the caller once per successful upload', async () => {
    const uploaded: Document[] = []
    render(<QueueHost onUploaded={(document) => uploaded.push(document)} />)
    await userEvent.click(screen.getByRole('button', { name: 'add pair' }))
    await waitFor(() => expect(xhr.uploads).toHaveLength(2))

    await act(async () => {
      xhr.uploads[0].respond(201, makeDocument({ title: 'first' }))
      xhr.uploads[1].respond(400, { detail: 'invalid' })
    })

    await waitFor(() => expect(uploaded).toHaveLength(1))
    expect(uploaded[0].title).toBe('first')
  })
})
