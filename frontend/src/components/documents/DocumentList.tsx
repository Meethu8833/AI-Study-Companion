import { useState } from 'react'
import { formatFileSize, formatPageCount, formatStatus, formatUploadDate } from '../../documents/format'
import type { Document } from '../../documents/types'

/**
 * The document list, as cards that reflow to a single column on small screens.
 *
 * A table would need horizontal scrolling on a phone, so each document is a card with its
 * metadata and its four actions.
 */
export function DocumentList({
  documents,
  onPreview,
  onDownload,
  onRename,
  onDelete,
  busyId,
}: {
  documents: Document[]
  onPreview: (document: Document) => void
  onDownload: (document: Document) => void
  onRename: (document: Document, title: string) => Promise<void>
  onDelete: (document: Document) => Promise<void>
  busyId: string | null
}) {
  return (
    <ul className="space-y-3">
      {documents.map((document) => (
        <DocumentRow
          key={document.id}
          document={document}
          onPreview={onPreview}
          onDownload={onDownload}
          onRename={onRename}
          onDelete={onDelete}
          busy={busyId === document.id}
        />
      ))}
    </ul>
  )
}

function DocumentRow({
  document,
  onPreview,
  onDownload,
  onRename,
  onDelete,
  busy,
}: {
  document: Document
  onPreview: (document: Document) => void
  onDownload: (document: Document) => void
  onRename: (document: Document, title: string) => Promise<void>
  onDelete: (document: Document) => Promise<void>
  busy: boolean
}) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm-delete'>('view')
  const [draftTitle, setDraftTitle] = useState(document.title)
  const [rowError, setRowError] = useState<string | null>(null)

  async function submitRename() {
    const title = draftTitle.trim()
    if (!title) {
      setRowError('A title is required.')
      return
    }
    if (title === document.title) {
      setMode('view')
      return
    }
    setRowError(null)
    try {
      await onRename(document, title)
      setMode('view')
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'The rename failed.')
    }
  }

  async function confirmDelete() {
    setRowError(null)
    try {
      await onDelete(document)
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'The deletion failed.')
      setMode('view')
    }
  }

  const actionClass =
    'rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 disabled:cursor-not-allowed disabled:opacity-60'

  return (
    <li
      data-testid="document-item"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      {mode === 'rename' ? (
        <div className="space-y-2">
          <label htmlFor={`rename-${document.id}`} className="block text-sm font-medium text-slate-700">
            Title
          </label>
          <input
            id={`rename-${document.id}`}
            value={draftTitle}
            autoFocus
            maxLength={255}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submitRename()
              if (event.key === 'Escape') {
                setDraftTitle(document.title)
                setMode('view')
                setRowError(null)
              }
            }}
            className="block w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200"
          />
          <div className="flex gap-2">
            <button type="button" onClick={() => void submitRename()} disabled={busy} className={actionClass}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              onClick={() => {
                setDraftTitle(document.title)
                setMode('view')
                setRowError(null)
              }}
              className={actionClass}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="min-w-0">
            <h3 className="break-words text-base font-semibold text-slate-900">{document.title}</h3>
            {/* Shown when it differs from the title, where it tells the user something new. */}
            {document.original_filename !== `${document.title}.pdf` ? (
              <p className="mt-0.5 break-all text-xs text-slate-500">{document.original_filename}</p>
            ) : null}
            <p className="mt-1 text-sm text-slate-600">
              {formatPageCount(document.page_count)} · {formatFileSize(document.file_size)} ·{' '}
              {formatUploadDate(document.created_at)} ·{' '}
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">
                {formatStatus(document.status)}
              </span>
            </p>
          </div>

          {mode === 'confirm-delete' ? (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3">
              <p className="text-sm text-red-800">
                Delete “{document.title}”? This cannot be undone.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => void confirmDelete()}
                  disabled={busy}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:opacity-60"
                >
                  {busy ? 'Deleting…' : 'Yes, delete'}
                </button>
                <button type="button" onClick={() => setMode('view')} className={actionClass}>
                  Keep it
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => onPreview(document)} className={actionClass}>
                Preview
                <span className="sr-only"> {document.title}</span>
              </button>
              <button type="button" onClick={() => onDownload(document)} className={actionClass}>
                Download
                <span className="sr-only"> {document.title}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraftTitle(document.title)
                  setMode('rename')
                }}
                className={actionClass}
              >
                Rename
                <span className="sr-only"> {document.title}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('confirm-delete')}
                className="rounded-lg border border-red-300 px-3 py-1.5 text-sm font-semibold text-red-700 transition hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
              >
                Delete
                <span className="sr-only"> {document.title}</span>
              </button>
            </div>
          )}
        </>
      )}

      {rowError ? (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {rowError}
        </p>
      ) : null}
    </li>
  )
}
