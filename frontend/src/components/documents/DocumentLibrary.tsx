import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_PAGE_SIZE,
  deleteDocument,
  describeError,
  fetchDocumentBlob,
  listDocuments,
  MAX_UPLOAD_SIZE_LABEL,
  renameDocument,
} from '../../documents/api'
import { downloadFilenameFor, triggerBlobDownload } from '../../documents/download'
import { SORT_OPTIONS, type Document, type DocumentSort } from '../../documents/types'
import { useUploadQueue } from '../../documents/useUploadQueue'
import { FormAlert } from '../FormField'
import { DocumentList } from './DocumentList'
import { DocumentPreview } from './DocumentPreview'
import { UploadArea } from './UploadArea'
import { UploadQueue } from './UploadQueue'

/** How long to wait after the last keystroke before searching. */
const SEARCH_DEBOUNCE_MS = 300

/**
 * "My Study Materials": upload, search, sort, page, preview, download, rename and delete.
 *
 * All state is local React state (D-017: no state-management library). The list is
 * refetched after any change rather than patched in place, so what the user sees always
 * matches the server — including another tab's uploads and the server's own ordering.
 */
export function DocumentLibrary() {
  const [documents, setDocuments] = useState<Document[]>([])
  const [total, setTotal] = useState(0)
  const [pages, setPages] = useState(0)
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState<DocumentSort>('-created_at')
  const [searchInput, setSearchInput] = useState('')
  const [activeSearch, setActiveSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState<Document | null>(null)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Debounce the search box, so typing does not fire a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setActiveSearch(searchInput.trim())
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [searchInput])

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setListError(null)
      try {
        const response = await listDocuments({
          page,
          pageSize: DEFAULT_PAGE_SIZE,
          search: activeSearch,
          sort,
          signal,
        })
        if (!mounted.current || signal?.aborted) return
        setDocuments(response.items)
        setTotal(response.total)
        setPages(response.pages)
        // A deletion can empty the last page; step back rather than show nothing.
        if (response.items.length === 0 && response.page > 1 && response.total > 0) {
          setPage(response.pages > 0 ? response.pages : 1)
        }
      } catch (error) {
        if (!mounted.current || signal?.aborted) return
        setListError(describeError(error))
      } finally {
        if (mounted.current && !signal?.aborted) setLoading(false)
      }
    },
    [page, activeSearch, sort],
  )

  // oxlint reports react(set-state-in-effect) here, and the warning is **retained on
  // purpose** rather than suppressed or worked around.
  //
  // `load()` sets `loading` and clears `listError` before fetching. That is right for the
  // three event-driven callers below (rename, delete, upload-finished), where it is a
  // state update from the event that caused it. This effect is the fourth caller: it runs
  // the same fetch when `page`, `activeSearch` or `sort` changes.
  //
  // The rule cannot tell those apart — it sees only a setState reachable from an effect.
  // Fetching the list *is* synchronisation with an external system, which is the case the
  // rule's own help text excludes. The alternatives are all worse: dropping the spinner
  // reset leaves a stale list visible during the request, and duplicating the fetch into
  // an effect-only variant means two copies of the error and pagination handling. A
  // disable comment would hide a real rule from future code in this file.
  //
  // Revisit if this component moves to a data-fetching library with its own loading state
  // (not a Phase 3 change: that would be a new dependency, see AGENTS.md rule 3).
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const queue = useUploadQueue({
    // A finished upload belongs in the list straight away.
    onUploaded: () => {
      if (!mounted.current) return
      void load()
    },
  })

  async function handleRename(document: Document, title: string) {
    setBusyId(document.id)
    setNotice(null)
    try {
      await renameDocument(document.id, title)
      if (!mounted.current) return
      setNotice(`Renamed to “${title}”.`)
      await load()
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  async function handleDelete(document: Document) {
    setBusyId(document.id)
    setNotice(null)
    try {
      await deleteDocument(document.id)
      if (!mounted.current) return
      // Close a preview of the document that just went away, which also revokes its
      // object URL through the preview's cleanup.
      if (previewing?.id === document.id) setPreviewing(null)
      setNotice(`Deleted “${document.title}”.`)
      await load()
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  async function handleDownload(document: Document) {
    setNotice(null)
    setBusyId(document.id)
    try {
      // Downloaded through an authenticated request, then handed to the browser as an
      // object URL: a plain <a href> to the API would carry no Authorization header.
      const blob = await fetchDocumentBlob(document.id, 'download')
      // Named after the current title, so a renamed document downloads under its new
      // name; `original_filename` never changes on rename.
      const revoke = triggerBlobDownload(blob, downloadFilenameFor(document))
      // Revoked on a delay: revoking immediately can cancel the download in some
      // browsers before it has started reading.
      setTimeout(revoke, 10_000)
    } catch (error) {
      if (mounted.current) setListError(describeError(error))
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const showingEmptyLibrary = !loading && total === 0 && !activeSearch && !listError
  const showingNoMatches = !loading && total === 0 && Boolean(activeSearch) && !listError

  return (
    <section className="w-full max-w-4xl">
      <header className="mb-4">
        <h2 className="text-2xl font-bold tracking-tight text-slate-900">My Study Materials</h2>
        <p className="mt-1 text-sm text-slate-600">
          Upload your PDFs to build your private library. PDF files only, up to{' '}
          {MAX_UPLOAD_SIZE_LABEL} each.
        </p>
      </header>

      <UploadArea onFilesSelected={queue.enqueue} />
      <UploadQueue
        items={queue.items}
        onRetry={queue.retry}
        onCancel={queue.cancel}
        onRemove={queue.remove}
        onClearFinished={queue.clearFinished}
      />

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex-1">
          <label htmlFor="document-search" className="block text-sm font-medium text-slate-700">
            Search by title
          </label>
          <input
            id="document-search"
            type="search"
            value={searchInput}
            placeholder="e.g. Biology"
            onChange={(event) => setSearchInput(event.target.value)}
            className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200"
          />
        </div>
        <div>
          <label htmlFor="document-sort" className="block text-sm font-medium text-slate-700">
            Sort by
          </label>
          <select
            id="document-sort"
            value={sort}
            onChange={(event) => {
              setSort(event.target.value as DocumentSort)
              setPage(1)
            }}
            className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-900 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200 sm:w-48"
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {notice ? (
        <div className="mt-4">
          <FormAlert tone="success">{notice}</FormAlert>
        </div>
      ) : null}
      {listError ? (
        <div className="mt-4">
          <FormAlert tone="error">{listError}</FormAlert>
        </div>
      ) : null}

      <div className="mt-4">
        {loading ? (
          <p role="status" className="py-8 text-center text-sm text-slate-500">
            Loading your documents…
          </p>
        ) : null}

        {showingEmptyLibrary ? (
          <p className="rounded-xl border border-dashed border-slate-300 bg-white py-10 text-center text-sm text-slate-600">
            No documents yet. Upload a PDF above to get started.
          </p>
        ) : null}

        {showingNoMatches ? (
          <p className="rounded-xl border border-dashed border-slate-300 bg-white py-10 text-center text-sm text-slate-600">
            No documents match “{activeSearch}”.
          </p>
        ) : null}

        {!loading && documents.length > 0 ? (
          <>
            <p className="mb-2 text-xs text-slate-500">
              {total} {total === 1 ? 'document' : 'documents'}
              {activeSearch ? ` matching “${activeSearch}”` : ''}
            </p>
            <DocumentList
              documents={documents}
              onPreview={setPreviewing}
              onDownload={(document) => void handleDownload(document)}
              onRename={handleRename}
              onDelete={handleDelete}
              busyId={busyId}
            />
          </>
        ) : null}

        {pages > 1 ? (
          <nav aria-label="Pagination" className="mt-4 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={page <= 1 || loading}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Previous
            </button>
            <span className="text-sm text-slate-600">
              Page {page} of {pages}
            </span>
            <button
              type="button"
              onClick={() => setPage((current) => Math.min(pages, current + 1))}
              disabled={page >= pages || loading}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Next
            </button>
          </nav>
        ) : null}
      </div>

      {previewing ? (
        // `key` is load-bearing, not a list artefact: it makes switching document remount
        // the preview, so its loading/error state resets through useState rather than a
        // setState inside an effect. See the comment in DocumentPreview.
        <DocumentPreview
          key={previewing.id}
          document={previewing}
          onClose={() => setPreviewing(null)}
        />
      ) : null}
    </section>
  )
}
