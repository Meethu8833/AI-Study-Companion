import { useCallback, useEffect, useRef, useState } from 'react'
import { describeError, fetchDocumentBlob } from '../../documents/api'
import { downloadFilenameFor, triggerBlobDownload } from '../../documents/download'
import { formatFileSize, formatPageCount } from '../../documents/format'
import type { Document } from '../../documents/types'
import { usePdfViewer } from '../../documents/usePdfViewer'

/**
 * Authenticated PDF preview in a modal, rendered by PDF.js onto a canvas.
 *
 * ## Why this is not an iframe any more
 *
 * It used to be `<iframe sandbox="" src={blobUrl}>`, relying on the browser's own PDF
 * viewer. Measured in Google Chrome, that frame showed "This page has been blocked by
 * Chrome" and painted nothing: Chrome refuses to start its built-in PDF viewer for a
 * document in an opaque origin, which `sandbox=""` forces. An A/B in the same browser
 * confirmed the sandbox attribute as the cause. Dropping the attribute would have fixed
 * the rendering by handing an untrusted document our own origin, so the viewer was
 * replaced instead. See D-024 in docs/decisions.md.
 *
 * What changes security-wise is written up in docs/document-management.md; the short
 * version is that we have swapped the browser's battle-hardened, process-isolated PDF
 * viewer for a JavaScript parser running in our own origin, and bought back a large part
 * of that with `isEvalSupported: false`, no annotation layer and no scripting sandbox
 * (see src/documents/pdfjs.ts). It is a real trade-off, not a free win, and PDF.js does
 * not sanitise anything: server-side malware scanning and parser isolation remain
 * pre-deployment requirements.
 *
 * ## Structure
 *
 * The PDF.js lifecycle — loading, rendering, cancellation, cleanup — lives in
 * `usePdfViewer`. This component owns only the chrome and the keyboard map, which is what
 * keeps a future text layer or citation highlight from needing a redesign here.
 */
export function DocumentPreview({
  document: pdfDocument,
  onClose,
}: {
  document: Document
  onClose: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)

  const viewer = usePdfViewer(pdfDocument.id, canvasRef, scrollRef)
  const { status, error, page, renderedPage, pageCount, zoom, fitToWidth } = viewer

  /*
   * The page box is a free-text field, so it can be cleared and retyped. It mirrors the
   * viewer's page, which is what makes the ‹ › buttons and the keyboard — none of which
   * touch this field — keep it up to date.
   *
   * The mirror is deliberately unconditional. An earlier attempt suppressed it for the
   * value a submission had just asked for, to stop a `page` update still in flight from
   * repainting the field; that fixed one sequence and made the field's contents depend on
   * render timing, which destabilised rapid navigation instead. `page` is the single
   * source of truth here, and the field follows it.
   */
  const [pageInput, setPageInput] = useState('')
  useEffect(() => {
    if (page > 0) setPageInput(String(page))
  }, [page])

  /**
   * Submit the page box.
   *
   * The text is taken from the **event's own target** rather than from `pageInput`, so a
   * `change` and a `keydown` delivered in one tick (an automated `fill()` then
   * `press('Enter')`, a paste-and-return, a fast IME commit) cannot act on the text as of
   * the previous render.
   *
   * `page`/`pageCount` are read through the `viewer` object for the same reason: the
   * clamp shown in the box must be the one `goToPage` applied, not one computed from a
   * stale copy.
   */
  const submitPageInput = useCallback(
    (rawValue: string) => {
      const parsed = Number.parseInt(rawValue, 10)
      if (Number.isNaN(parsed)) {
        // Nonsense: snap back to the page actually on screen rather than render page NaN.
        setPageInput(String(viewer.page > 0 ? viewer.page : 1))
        return
      }
      viewer.goToPage(parsed)
      // goToPage clamps, so re-sync in case the typed number was out of range.
      const total = Math.max(viewer.pageCount, 1)
      setPageInput(String(Math.min(Math.max(parsed, 1), total)))
    },
    [viewer],
  )

  /*
   * Initial focus, set exactly once when the modal opens.
   *
   * This used to live in the keyboard effect below, which depends on `viewer` — a fresh
   * object on every render. So the effect re-ran constantly and re-focused the Close
   * button each time, **stealing focus from whatever the user was using**. Typing a page
   * number was the visible case: every re-render (including the ones a page turn causes)
   * moved focus to Close, so a subsequent Enter activated Close and **shut the viewer
   * instead of navigating**. Measured in Chromium: focus was on Close after *every*
   * keystroke-driven re-render, and the modal closed on roughly one rapid-navigation
   * sequence in three.
   *
   * An empty dependency list is the point here: opening the modal moves focus into it
   * once, for keyboard and screen-reader users, and nothing afterwards moves it again.
   */
  useEffect(() => {
    closeButton.current?.focus()
  }, [])

  // Escape closes; arrows and PageUp/PageDown page, as in any document viewer. Skipped
  // while a text box has focus, so typing a page number is not also a navigation.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
        return
      }
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return

      switch (event.key) {
        case 'ArrowRight':
        case 'PageDown':
          event.preventDefault()
          viewer.nextPage()
          break
        case 'ArrowLeft':
        case 'PageUp':
          event.preventDefault()
          viewer.previousPage()
          break
        case '+':
        case '=':
          event.preventDefault()
          viewer.zoomIn()
          break
        case '-':
          event.preventDefault()
          viewer.zoomOut()
          break
        default:
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, viewer])

  const busy = status === 'loading' || status === 'rendering'
  const canPage = pageCount > 0 && status !== 'error'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Preview of ${pdfDocument.title}`}
      className="fixed inset-0 z-50 flex flex-col bg-slate-900/70 p-2 sm:p-6"
    >
      <div className="mx-auto flex h-full w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 p-3 sm:p-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-slate-900">{pdfDocument.title}</h2>
            <p className="text-xs text-slate-500">
              {formatPageCount(pdfDocument.page_count)} · {formatFileSize(pdfDocument.file_size)}
            </p>
          </div>
          <button
            ref={closeButton}
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
          >
            Close
          </button>
        </header>

        {/*
          The toolbar. `flex-wrap` rather than a separate mobile layout: at a phone width
          the three groups stack instead of overflowing, which is what keeps every control
          reachable without horizontal scrolling.
        */}
        <div
          role="toolbar"
          aria-label="PDF viewer controls"
          aria-controls="pdf-viewer-canvas"
          className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 bg-slate-50 px-3 py-2"
        >
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={viewer.previousPage}
              disabled={!canPage || page <= 1}
              data-testid="preview-previous"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              {/* The visible glyph is decorative; the accessible name carries the meaning. */}
              <span aria-hidden="true">‹</span>
              <span className="sr-only">Previous page</span>
            </button>
            <button
              type="button"
              onClick={viewer.nextPage}
              disabled={!canPage || page >= pageCount}
              data-testid="preview-next"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              <span aria-hidden="true">›</span>
              <span className="sr-only">Next page</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5 text-sm text-slate-700">
            <label htmlFor="pdf-page-number" className="sr-only">
              Page number
            </label>
            <input
              id="pdf-page-number"
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={(event) => setPageInput(event.target.value)}
              // Both read the value off the event target, so neither can act on a stale
              // render's copy of the text. See submitPageInput.
              onBlur={(event) => submitPageInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  submitPageInput(event.currentTarget.value)
                }
              }}
              disabled={!canPage}
              data-testid="preview-page-input"
              className="w-14 rounded-lg border border-slate-300 px-2 py-1 text-center tabular-nums disabled:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            />
            {/*
              The live region announces the page change to a screen reader. It reports the
              viewer's page, not the input's text, so it never announces a half-typed
              number.
            */}
            <span data-testid="preview-page-status" aria-live="polite" className="whitespace-nowrap">
              of <span className="tabular-nums">{pageCount || '—'}</span>
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={viewer.zoomOut}
              disabled={status === 'error' || pageCount === 0}
              data-testid="preview-zoom-out"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              <span aria-hidden="true">−</span>
              <span className="sr-only">Zoom out</span>
            </button>
            <button
              type="button"
              onClick={viewer.zoomIn}
              disabled={status === 'error' || pageCount === 0}
              data-testid="preview-zoom-in"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              <span aria-hidden="true">+</span>
              <span className="sr-only">Zoom in</span>
            </button>
            <button
              type="button"
              onClick={viewer.setFitToWidth}
              disabled={status === 'error' || pageCount === 0}
              aria-pressed={fitToWidth}
              data-testid="preview-fit-width"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 aria-pressed:border-indigo-400 aria-pressed:bg-indigo-50 aria-pressed:text-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              Fit width
            </button>
            <span data-testid="preview-zoom-level" className="ml-1 text-xs tabular-nums text-slate-500">
              {fitToWidth ? 'Fit' : `${Math.round(zoom * 100)}%`}
            </span>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <DownloadLink document={pdfDocument} />
          </div>
        </div>

        <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto bg-slate-100">
          {busy ? (
            <p
              role="status"
              data-testid="preview-loading"
              className="absolute inset-x-0 top-0 z-10 bg-slate-100/90 p-4 text-center text-sm text-slate-600"
            >
              {status === 'loading' ? 'Loading preview…' : 'Rendering page…'}
            </p>
          ) : null}

          {status === 'error' ? (
            <div className="p-6 text-center">
              <p role="alert" data-testid="preview-error" className="text-sm text-red-600">
                {error}
              </p>
              <button
                type="button"
                onClick={viewer.retry}
                data-testid="preview-retry"
                className="mt-3 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
              >
                Try again
              </button>
            </div>
          ) : null}

          {/*
            Always mounted, even while loading: PDF.js needs the canvas to exist before it
            can draw, and mounting it only once `status === 'ready'` would be a deadlock.
            Hidden from assistive technology because a canvas of a page conveys nothing to
            a screen reader — the page position is announced by the live region above, and
            the document itself is available through Download. A text layer for selection
            and citation anchoring is the planned next step (docs/roadmap.md).
          */}
          <div className="flex min-h-full items-start justify-center p-3">
            <canvas
              id="pdf-viewer-canvas"
              ref={canvasRef}
              data-testid="preview-canvas"
              /*
                The page whose pixels are on this canvas right now; absent while a render
                is in flight. Tests wait for this to equal the page they asked for, which
                is the only assertion that cannot pass before the render has started —
                unlike the absence of the loading indicator, which is also true then.
                Rendering behaviour does not depend on it.
              */
              data-rendered-page={renderedPage > 0 ? renderedPage : undefined}
              aria-hidden="true"
              className={`max-w-full shadow-md ${status === 'error' ? 'hidden' : ''}`}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Download, and the open-in-a-new-tab fallback.
 *
 * Both go through the authenticated API and a short-lived object URL, because the
 * document endpoint needs an `Authorization` header: a plain `<a href="/api/...">` would
 * be an unauthenticated navigation and would 401, and adding a token to the URL is not an
 * option.
 *
 * ## Security of the new-tab fallback, since it is no longer needed for rendering
 *
 * Opening the PDF in a tab of its own hands the bytes to the browser's own PDF viewer,
 * which is process-isolated and hardened — for *viewing* it is the safer of the two
 * paths, not the riskier one. The risk it does carry is that the `blob:` URL inherits our
 * origin, so a malicious PDF exploiting the browser's viewer would do so with our origin
 * in scope. `rel="noopener noreferrer"` keeps the new tab from reaching back through
 * `window.opener`. The URL is revoked as soon as the tab has taken it, so it is not a
 * durable or shareable link to the document.
 *
 * It is kept because it is genuinely useful — a full-window view, the browser's own
 * search and print — and because it is the escape hatch if PDF.js ever fails on a file
 * the browser can read.
 */
function DownloadLink({ document: pdfDocument }: { document: Document }) {
  const [failure, setFailure] = useState<string | null>(null)
  const [working, setWorking] = useState<'download' | 'tab' | null>(null)
  // Every object URL handed out, so none is left alive when the modal closes.
  const revokers = useRef<Array<() => void>>([])
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      for (const revoke of revokers.current) revoke()
      revokers.current = []
    }
  }, [])

  /**
   * Fetch the bytes, then hand them to `use`. Shared by both buttons.
   *
   * `revoke` is registered for the unmount cleanup as well as being called on a timer, so
   * closing the preview never leaves an object URL (up to 50 MiB) alive. Neither button
   * navigates or closes the modal: the download goes through a detached anchor and the new
   * tab through `window.open`, so the preview stays exactly as it was.
   */
  const withBytes = useCallback(
    async (kind: 'download' | 'tab', use: (blob: Blob) => () => void) => {
      setFailure(null)
      setWorking(kind)
      try {
        const blob = await fetchDocumentBlob(pdfDocument.id, kind === 'download' ? 'download' : 'preview')
        if (!aliveRef.current) return
        const revoke = use(blob)
        revokers.current.push(revoke)
        // Revoked once the browser has consumed the bytes. Immediate revocation would
        // race the download or the new tab; the unmount cleanup is the backstop.
        window.setTimeout(() => {
          revoke()
          revokers.current = revokers.current.filter((candidate) => candidate !== revoke)
        }, 60_000)
      } catch (caught: unknown) {
        if (aliveRef.current) setFailure(describeError(caught))
      } finally {
        if (aliveRef.current) setWorking(null)
      }
    },
    [pdfDocument.id],
  )

  const download = useCallback(
    () =>
      // Named after the current title, the same as the library's button, so the two
      // paths cannot drift apart.
      withBytes('download', (blob) => triggerBlobDownload(blob, downloadFilenameFor(pdfDocument))),
    [withBytes, pdfDocument],
  )

  const openInTab = useCallback(
    () =>
      withBytes('tab', (blob) => {
        const url = URL.createObjectURL(blob)
        window.open(url, '_blank', 'noopener,noreferrer')
        return () => URL.revokeObjectURL(url)
      }),
    [withBytes],
  )

  return (
    <>
      <button
        type="button"
        onClick={download}
        disabled={working !== null}
        data-testid="preview-download"
        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
      >
        {working === 'download' ? 'Preparing…' : 'Download'}
      </button>
      <button
        type="button"
        onClick={openInTab}
        disabled={working !== null}
        data-testid="preview-open-tab"
        className="rounded-lg px-1 text-sm font-medium text-indigo-600 underline transition hover:text-indigo-800 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
      >
        {working === 'tab' ? 'Opening…' : 'Open in new tab'}
      </button>
      {failure ? (
        <span role="alert" className="text-xs text-red-600">
          {failure}
        </span>
      ) : null}
    </>
  )
}
