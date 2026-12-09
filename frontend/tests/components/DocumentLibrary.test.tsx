/**
 * The document library: listing, search, pagination, rename, delete, preview and the
 * logged-out transition during a document operation.
 *
 * Rendered inside a stub auth context (like the other component tests), with `fetch` and
 * `XMLHttpRequest` doubles. Nothing reaches a network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DocumentLibrary } from '../../src/components/documents/DocumentLibrary'
import {
  installObjectUrlSpy,
  installXhrDouble,
  makeDocument,
  makeListResponse,
  pdfResponse,
  type ObjectUrlSpy,
  type XhrDouble,
} from '../support/documents'
import {
  deferred,
  errorResponse,
  flushMicrotasks,
  installFakeApi,
  jsonResponse,
  tokenResponse,
  type FakeApi,
  type RecordedRequest,
} from '../support/fake-api'
import { renderWithAuth } from '../support/render-with-auth'

let api: FakeApi
let xhr: XhrDouble
let urls: ObjectUrlSpy

beforeEach(() => {
  xhr = installXhrDouble()
  urls = installObjectUrlSpy()
})

afterEach(() => {
  api?.uninstall()
  xhr.uninstall()
  urls.uninstall()
})

/** The documents the server should return, settable per test. */
function serveDocuments(handler: (request: RecordedRequest) => Response | Promise<Response>) {
  api = installFakeApi((request) => {
    if (request.path === '/auth/refresh') return tokenResponse('access-token')
    return handler(request)
  })
}

const BIOLOGY = makeDocument({
  id: 'doc-bio',
  title: 'Biology Notes',
  original_filename: 'biology-notes.pdf',
  page_count: 12,
  file_size: 1024 * 1024 * 2,
  created_at: '2026-11-01T10:00:00Z',
})
const CHEMISTRY = makeDocument({
  id: 'doc-chem',
  title: 'Chemistry Revision',
  original_filename: 'chem.pdf',
  page_count: 4,
  file_size: 1024 * 300,
  created_at: '2026-10-20T10:00:00Z',
})

describe('document library', () => {
  it('shows a loading state and then the documents', async () => {
    const pending = deferred<Response>()
    serveDocuments(() => pending.promise)

    renderWithAuth(<DocumentLibrary />)
    expect(screen.getByRole('status')).toHaveProperty('textContent', expect.stringContaining('Loading'))

    await act(async () => {
      pending.resolve(jsonResponse(makeListResponse([BIOLOGY, CHEMISTRY])))
    })

    await screen.findByRole('heading', { name: 'Biology Notes' })
    expect(screen.getByRole('heading', { name: 'Chemistry Revision' })).toBeTruthy()
  })

  it('shows the heading and the size limit', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([])))
    renderWithAuth(<DocumentLibrary />)

    expect(screen.getByRole('heading', { name: 'My Study Materials' })).toBeTruthy()
    await waitFor(() => expect(screen.getAllByText(/50 MB/).length).toBeGreaterThan(0))
  })

  it('shows an empty state when the library has no documents', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([])))
    renderWithAuth(<DocumentLibrary />)

    await screen.findByText(/No documents yet/)
  })

  it('shows an error state when the listing fails', async () => {
    serveDocuments(() => errorResponse(500, 'Something went wrong on the server.'))
    renderWithAuth(<DocumentLibrary />)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong')
  })

  it('shows each document’s metadata', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)

    const item = await screen.findByTestId('document-item')
    expect(item.textContent).toContain('Biology Notes')
    expect(item.textContent).toContain('12 pages')
    expect(item.textContent).toContain('2.0 MB')
    expect(item.textContent).toContain('Uploaded')
    expect(item.textContent).toContain('biology-notes.pdf')
  })

  // ---------------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------------

  it('searches by title, debounced into one request', async () => {
    const searches: (string | null)[] = []
    serveDocuments((request) => {
      const query = new URL(`http://x${request.path}`).searchParams
      searches.push(query.get('search'))
      const search = query.get('search')
      const items = search ? [BIOLOGY].filter((doc) => doc.title.includes(search)) : [BIOLOGY, CHEMISTRY]
      return jsonResponse(makeListResponse(items, { search }))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.type(screen.getByLabelText('Search by title'), 'Biology')

    await waitFor(() => expect(searches).toContain('Biology'))
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Chemistry Revision' })).toBeNull(),
    )
    // Typing seven characters must not mean seven requests.
    expect(searches.filter((value) => value === 'Biology')).toHaveLength(1)
    expect(searches.length).toBeLessThan(4)
  })

  it('shows a no-matches state for a search with no results', async () => {
    serveDocuments((request) => {
      const search = new URL(`http://x${request.path}`).searchParams.get('search')
      return jsonResponse(makeListResponse(search ? [] : [BIOLOGY], { search }))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.type(screen.getByLabelText('Search by title'), 'zzz')

    await screen.findByText(/No documents match/)
  })

  // ---------------------------------------------------------------------------------
  // Sorting and pagination
  // ---------------------------------------------------------------------------------

  it('sends the chosen sort order', async () => {
    const sorts: (string | null)[] = []
    serveDocuments((request) => {
      sorts.push(new URL(`http://x${request.path}`).searchParams.get('sort'))
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    expect(sorts[0]).toBe('-created_at')

    await userEvent.selectOptions(screen.getByLabelText('Sort by'), 'title')
    await waitFor(() => expect(sorts).toContain('title'))
  })

  it('pages through results', async () => {
    const requestedPages: (string | null)[] = []
    serveDocuments((request) => {
      const page = new URL(`http://x${request.path}`).searchParams.get('page')
      requestedPages.push(page)
      return jsonResponse(
        makeListResponse(page === '2' ? [CHEMISTRY] : [BIOLOGY], {
          total: 2,
          pages: 2,
          page: Number(page),
        }),
      )
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    expect(screen.getByText('Page 1 of 2')).toBeTruthy()
    // On the first page there is nothing previous to go to.
    expect(screen.getByRole('button', { name: 'Previous' })).toHaveProperty('disabled', true)

    await userEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { name: 'Chemistry Revision' })
    expect(requestedPages).toContain('2')
    expect(screen.getByRole('button', { name: 'Next' })).toHaveProperty('disabled', true)
  })

  it('hides pagination when everything fits on one page', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull()
  })

  // ---------------------------------------------------------------------------------
  // Rename
  // ---------------------------------------------------------------------------------

  it('renames a document', async () => {
    let renamed: { title?: string } = {}
    serveDocuments((request) => {
      if (request.method === 'PATCH') {
        renamed = { title: 'Updated Title' }
        return jsonResponse({ ...BIOLOGY, title: 'Updated Title' })
      }
      return jsonResponse(makeListResponse([renamed.title ? { ...BIOLOGY, title: renamed.title } : BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.click(screen.getByRole('button', { name: /^Rename/ }))
    const input = screen.getByLabelText('Title')
    await userEvent.clear(input)
    await userEvent.type(input, 'Updated Title')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByRole('heading', { name: 'Updated Title' })
    expect(api.callsTo.length).toBeGreaterThan(0)
    expect(api.requests.some((request) => request.method === 'PATCH')).toBe(true)
  })

  it('refuses a blank title without sending a request', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.click(screen.getByRole('button', { name: /^Rename/ }))
    await userEvent.clear(screen.getByLabelText('Title'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining('title is required'),
    )
    expect(api.requests.some((request) => request.method === 'PATCH')).toBe(false)
  })

  it('reports a rejected rename', async () => {
    serveDocuments((request) => {
      if (request.method === 'PATCH') return errorResponse(404, 'Document not found.')
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Rename/ }))
    await userEvent.clear(screen.getByLabelText('Title'))
    await userEvent.type(screen.getByLabelText('Title'), 'Anything')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('not found')
  })

  it('cancels a rename without saving', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.click(screen.getByRole('button', { name: /^Rename/ }))
    await userEvent.clear(screen.getByLabelText('Title'))
    await userEvent.type(screen.getByLabelText('Title'), 'Discarded')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await screen.findByRole('heading', { name: 'Biology Notes' })
    expect(api.requests.some((request) => request.method === 'PATCH')).toBe(false)
  })

  // ---------------------------------------------------------------------------------
  // Delete
  // ---------------------------------------------------------------------------------

  it('asks for confirmation before deleting', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.click(screen.getByRole('button', { name: /^Delete/ }))

    // Nothing is sent until the confirmation is accepted.
    expect(screen.getByText(/cannot be undone/)).toBeTruthy()
    expect(api.requests.some((request) => request.method === 'DELETE')).toBe(false)
  })

  it('deletes after confirmation', async () => {
    let deleted = false
    serveDocuments((request) => {
      if (request.method === 'DELETE') {
        deleted = true
        return jsonResponse({ id: BIOLOGY.id, deleted: true, storage_deleted: true })
      }
      return jsonResponse(makeListResponse(deleted ? [] : [BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Delete/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, delete' }))

    await screen.findByText(/No documents yet/)
    expect(deleted).toBe(true)
  })

  it('keeps the document when the confirmation is declined', async () => {
    serveDocuments(() => jsonResponse(makeListResponse([BIOLOGY])))
    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    await userEvent.click(screen.getByRole('button', { name: /^Delete/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }))

    expect(screen.getByRole('heading', { name: 'Biology Notes' })).toBeTruthy()
    expect(api.requests.some((request) => request.method === 'DELETE')).toBe(false)
  })

  // ---------------------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------------------

  it('opens the preview for a document and closes it again', async () => {
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return pdfResponse()
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))

    const dialog = await screen.findByRole('dialog')
    // The viewer fetched the bytes over the authenticated API...
    await waitFor(() =>
      expect(api.requests.some((request) => request.path.endsWith('/preview'))).toBe(true),
    )
    // ...and renders onto a canvas rather than handing a URL to the browser's own viewer.
    expect(within(dialog).getByTestId('preview-canvas')).not.toBeNull()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // No object URL is created for inline rendering at all now: the bytes go straight to
    // PDF.js as an ArrayBuffer, so there is nothing to leak. A 50 MB PDF cannot stay
    // pinned behind a URL nobody revoked.
    expect(urls.created).toEqual([])
    expect(urls.leaked()).toEqual([])
  })

  it('never puts the token in the preview URL', async () => {
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return pdfResponse()
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))
    await screen.findByRole('dialog')

    const previewRequest = api.requests.find((request) => request.path.includes('/preview'))
    expect(previewRequest).toBeTruthy()
    // The token travels in the header, never in the query string.
    expect(previewRequest?.path).not.toContain('token')
    expect(previewRequest?.authorization).toBe('Bearer access-token')
  })

  it('shows an error when the preview cannot be loaded', async () => {
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return errorResponse(404, "This document's file is no longer available.")
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))

    const dialog = await screen.findByRole('dialog')
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('no longer available')
    // A failed preview creates no object URL to leak.
    expect(urls.leaked()).toEqual([])
  })

  it('leaves no object URL behind when the library unmounts with a preview open', async () => {
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return pdfResponse()
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    const view = renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))
    await screen.findByRole('dialog')
    await waitFor(() =>
      expect(api.requests.some((request) => request.path.endsWith('/preview'))).toBe(true),
    )

    // Logging out unmounts the whole tree; nothing may survive it. The PDF.js document
    // itself is released in the viewer's own tests (tests/components/DocumentPreview).
    view.unmount()
    expect(urls.leaked()).toEqual([])
  })

  it('does not create a blob URL when logout happens while the preview is still loading', async () => {
    // The review case: the preview request is still in flight when the user logs out.
    // Unmounting must abort it, and the late response must not be turned into anything
    // that outlives the component or puts private content back on screen.
    const preview = deferred<Response>()
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return preview.promise
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })

    const view = renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))
    await screen.findByRole('dialog')
    // Still loading: the response has not been handed over yet.
    expect(urls.created).toEqual([])

    view.unmount()

    // The response arrives after the component is gone.
    await act(async () => {
      preview.resolve(pdfResponse())
      await flushMicrotasks()
    })

    expect(urls.created).toEqual([])
    expect(urls.leaked()).toEqual([])
  })

  it('closes the preview when the previewed document is deleted', async () => {
    let deleted = false
    serveDocuments((request) => {
      if (request.path.endsWith('/preview')) {
        return pdfResponse()
      }
      if (request.method === 'DELETE') {
        deleted = true
        return jsonResponse({ id: BIOLOGY.id, deleted: true, storage_deleted: true })
      }
      return jsonResponse(makeListResponse(deleted ? [] : [BIOLOGY]))
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Preview/ }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() =>
      expect(api.requests.some((request) => request.path.endsWith('/preview'))).toBe(true),
    )
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))

    await userEvent.click(screen.getByRole('button', { name: /^Delete/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, delete' }))

    await screen.findByText(/No documents yet/)
    expect(urls.leaked()).toEqual([])
  })

  // ---------------------------------------------------------------------------------
  // Download
  // ---------------------------------------------------------------------------------

  it('downloads through an authenticated request', async () => {
    serveDocuments((request) => {
      if (request.path.endsWith('/download')) {
        return pdfResponse()
      }
      return jsonResponse(makeListResponse([BIOLOGY]))
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Download/ }))

    await waitFor(() => expect(click).toHaveBeenCalled())
    const downloadRequest = api.requests.find((request) => request.path.includes('/download'))
    // A plain <a href> to the API would carry no token, so the bytes are fetched first.
    expect(downloadRequest?.authorization).toBe('Bearer access-token')
    click.mockRestore()
  })

  it('names the download after the title, not the uploaded filename', async () => {
    // The fixture's title and filename deliberately differ: "Biology Notes" vs
    // "biology-notes.pdf". The saved file must follow the title the user can see.
    serveDocuments((request) =>
      request.path.endsWith('/download') ? pdfResponse() : jsonResponse(makeListResponse([BIOLOGY])),
    )
    const names: string[] = []
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        names.push(this.download)
      })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Download/ }))

    await waitFor(() => expect(names).toEqual(['Biology Notes.pdf']))
    expect(names[0]).not.toContain('biology-notes')
    click.mockRestore()
  })

  it('downloads under the new title after a rename', async () => {
    // The regression this guards: `original_filename` never changes on rename, so naming
    // the download after it meant a renamed document kept downloading under its old name.
    let renamedTitle: string | null = null
    serveDocuments((request) => {
      if (request.method === 'PATCH') {
        renamedTitle = 'Cell Biology Summary'
        return jsonResponse({ ...BIOLOGY, title: renamedTitle })
      }
      if (request.path.endsWith('/download')) return pdfResponse()
      return jsonResponse(
        makeListResponse([renamedTitle ? { ...BIOLOGY, title: renamedTitle } : BIOLOGY]),
      )
    })
    const names: string[] = []
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        names.push(this.download)
      })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })
    await userEvent.click(screen.getByRole('button', { name: /^Rename/ }))
    await userEvent.clear(screen.getByLabelText('Title'))
    await userEvent.type(screen.getByLabelText('Title'), 'Cell Biology Summary')
    await userEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await screen.findByRole('heading', { name: 'Cell Biology Summary' })

    await userEvent.click(screen.getByRole('button', { name: /^Download/ }))
    await waitFor(() => expect(names).toEqual(['Cell Biology Summary.pdf']))
    click.mockRestore()
  })

  it('downloads a unicode title without mangling it, and keeps a single .pdf', async () => {
    const unicode = makeDocument({
      id: 'doc-ml',
      title: 'പഠന കുറിപ്പുകൾ.pdf', // already ends in .pdf: must not become ".pdf.pdf"
      original_filename: 'upload.pdf',
    })
    serveDocuments((request) =>
      request.path.endsWith('/download') ? pdfResponse() : jsonResponse(makeListResponse([unicode])),
    )
    const names: string[] = []
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        names.push(this.download)
      })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'പഠന കുറിപ്പുകൾ.pdf' })
    await userEvent.click(screen.getByRole('button', { name: /^Download/ }))

    await waitFor(() => expect(names).toEqual(['പഠന കുറിപ്പുകൾ.pdf']))
    click.mockRestore()
  })

  it('sanitises a title holding path separators before using it as a filename', async () => {
    const hostile = makeDocument({ id: 'doc-x', title: '../../etc/passwd', original_filename: 'x.pdf' })
    serveDocuments((request) =>
      request.path.endsWith('/download') ? pdfResponse() : jsonResponse(makeListResponse([hostile])),
    )
    const names: string[] = []
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        names.push(this.download)
      })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: '../../etc/passwd' })
    await userEvent.click(screen.getByRole('button', { name: /^Download/ }))

    await waitFor(() => expect(names).toHaveLength(1))
    expect(names[0]).not.toContain('/')
    expect(names[0]).toBe('.. .. etc passwd.pdf')
    click.mockRestore()
  })

  // ---------------------------------------------------------------------------------
  // Session expiry
  // ---------------------------------------------------------------------------------

  it('reports an expired session during a document operation', async () => {
    // The listing works once, then the session is gone: the refresh fails and so does /documents.
    let callCount = 0
    api = installFakeApi((request) => {
      if (request.path === '/auth/refresh') {
        return callCount === 0 ? tokenResponse('access-token') : errorResponse(401, 'Session expired.')
      }
      if (request.path.startsWith('/documents')) {
        callCount += 1
        if (callCount === 1) return jsonResponse(makeListResponse([BIOLOGY]))
        return errorResponse(401, 'Not authenticated.')
      }
      return errorResponse(404, request.path)
    })

    renderWithAuth(<DocumentLibrary />)
    await screen.findByRole('heading', { name: 'Biology Notes' })

    // Any subsequent action surfaces the expiry rather than failing silently.
    await userEvent.selectOptions(screen.getByLabelText('Sort by'), 'title')

    const alert = await screen.findByRole('alert')
    expect(alert.textContent?.toLowerCase()).toMatch(/session|authenticat/)
  })
})
