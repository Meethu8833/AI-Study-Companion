/**
 * The PDF viewer's state machine: load a document, render one page at a time, and make
 * sure nothing outlives the component.
 *
 * Kept apart from the component that draws the chrome so the two can be reasoned about
 * separately: this file owns the PDF.js objects and the canvas, and knows nothing about
 * layout. Future citation navigation ("jump to page 7 and highlight this span") is a new
 * method here plus a text layer in the component — not a redesign.
 *
 * ## The invariant that matters
 *
 * PDF.js hands out three kinds of thing that must be released explicitly: the loading
 * task, the document proxy, and a render task per draw. A page render is asynchronous and
 * cannot be interrupted except through its own `cancel()`. So every path that changes
 * what should be on screen — next page, a zoom, a new document, closing the viewer,
 * logging out — must cancel the render in flight before starting another, and the final
 * unmount must destroy the document. Anything missed pins a whole parsed PDF (tens of MB
 * at our 50 MiB limit) in memory for the life of the tab, or paints a stale page over a
 * new one.
 *
 * The rule here: **one render at a time, owned by a ref, cancelled before it is
 * replaced.** `renderSeq` then discards any result that comes back from a cancelled or
 * superseded render, because `cancel()` is a request, not an instant stop.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { describeError, fetchDocumentBytes } from './api'
import {
  annotationMode,
  isRenderingCancelled,
  loadPdf,
  type PDFDocumentProxy,
  type RenderTask,
} from './pdfjs'

/** Zoom stops, as multipliers of the PDF's own page size. Bounded at both ends. */
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const
export const MIN_ZOOM = ZOOM_STEPS[0]
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]

/**
 * Hard ceiling on the backing store of the page canvas, in device pixels.
 *
 * A canvas costs width × height × 4 bytes, and the browser keeps more than one copy while
 * compositing. Without a cap, an A4 page at 3× zoom on a 3× DPR phone is ~75 MB for a
 * single page, and a large-format PDF (a poster, a plan, a scanned map) is far worse —
 * enough to have the tab killed. Browsers also silently refuse to allocate beyond their
 * own limit, which shows up as a *blank* canvas rather than an error, so staying under a
 * known-safe figure is also what keeps the page visible.
 *
 * 16 Mpx is ~64 MB of RGBA and sits below the limits shipped by current desktop and
 * mobile browsers. When a requested scale would exceed it, the render is quietly done at
 * a lower scale; the page still fills the same CSS box, just with less detail, which is a
 * far better outcome than a blank viewer.
 */
export const MAX_CANVAS_PIXELS = 16_777_216

export type ViewerStatus = 'loading' | 'rendering' | 'ready' | 'error'

export type PdfViewerState = {
  status: ViewerStatus
  /** Set only when `status === 'error'`. Safe to display. */
  error: string | null
  /** 1-based. 0 before the document has loaded. */
  page: number
  /**
   * The page whose pixels are currently on the canvas, or 0 when nothing has been painted
   * since the last change.
   *
   * Distinct from `page`, which is the page the user has *asked* for. The gap between the
   * two is the render, and it is the only reliable "a page is now painted" signal:
   * `status` returning to a non-busy value and the loading indicator disappearing are both
   * also true *before* a render starts, so waiting on either races ahead of the canvas.
   * That race produced an intermittent end-to-end failure where a typed page number — which
   * the input reflects synchronously — was read as "navigation finished" while the canvas
   * had just been cleared. Reset to 0 the moment a new render is claimed, and set only
   * after `RenderTask.promise` resolves for the render that still owns the canvas.
   */
  renderedPage: number
  pageCount: number
  zoom: number
  /** True while a fit-to-width scale is in force and tracking the container's size. */
  fitToWidth: boolean
}

export type PdfViewerControls = {
  goToPage: (page: number) => void
  nextPage: () => void
  previousPage: () => void
  zoomIn: () => void
  zoomOut: () => void
  setFitToWidth: () => void
  /** Re-fetch and re-open the document after a failure. */
  retry: () => void
}

/** Clamp to the document, so page controls can never ask for a page that is not there. */
function clampPage(page: number, pageCount: number): number {
  if (!Number.isFinite(page)) return 1
  return Math.min(Math.max(Math.trunc(page), 1), Math.max(pageCount, 1))
}

export function usePdfViewer(
  documentId: string,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  containerRef: React.RefObject<HTMLElement | null>,
): PdfViewerState & PdfViewerControls {
  const [status, setStatus] = useState<ViewerStatus>('loading')
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [renderedPage, setRenderedPage] = useState(0)
  const [pageCount, setPageCount] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [fitToWidth, setFitToWidthState] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)

  /**
   * The live PDF.js objects.
   *
   * Refs, not state: they are not rendered, and putting a document proxy in state would
   * make every render a chance to leak an old one. A ref gives exactly one owner, which
   * the cleanup below releases.
   */
  const documentRef = useRef<PDFDocumentProxy | null>(null)
  const renderTaskRef = useRef<RenderTask | null>(null)
  /** Monotonic; identifies the render that is allowed to paint and to set state. */
  const renderSeq = useRef(0)
  /** False from the cleanup of the load effect onwards: no state may be set after that. */
  const aliveRef = useRef(true)

  // ------------------------------------------------------------------ load the document
  useEffect(() => {
    aliveRef.current = true
    const controller = new AbortController()
    // Local to this effect run, so a second run can never destroy the first one's handles
    // after they have already been replaced.
    let loaded: PDFDocumentProxy | null = null

    setStatus('loading')
    setError(null)
    setPage(0)
    setRenderedPage(0)
    setPageCount(0)

    void (async () => {
      try {
        const bytes = await fetchDocumentBytes(documentId, 'preview', controller.signal)
        // Logout or close during the fetch: stop before the bytes are ever parsed, and
        // crucially before anything is held that could be shown.
        if (!aliveRef.current || controller.signal.aborted) return

        const pdf = await loadPdf(bytes)
        // Logout or close during the parse. The document must still be destroyed — it
        // owns worker-side memory — but nothing about it reaches the UI.
        if (!aliveRef.current || controller.signal.aborted) {
          void pdf.destroy()
          return
        }

        loaded = pdf
        documentRef.current = pdf
        setPageCount(pdf.numPages)
        setPage(1)
        // Not 'ready': the first page still has to be drawn. The render effect below
        // takes it from here, so the loading indicator stays up until pixels exist.
        setStatus('rendering')
      } catch (caught: unknown) {
        if (!aliveRef.current || controller.signal.aborted) return
        setError(describeError(caught))
        setStatus('error')
      }
    })()

    return () => {
      // Ordering matters: stop state updates, abort the fetch, cancel the render, then
      // release the document last, since a render holds a page from it.
      aliveRef.current = false
      controller.abort()
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null
      // Invalidate any render still in flight so it cannot paint into a reused canvas.
      renderSeq.current += 1
      if (loaded) {
        void loaded.destroy()
        if (documentRef.current === loaded) documentRef.current = null
      }
    }
  }, [documentId, reloadToken])

  // ------------------------------------------------------------------ render a page
  const renderPage = useCallback(
    async (pageNumber: number, scale: number, useFitToWidth: boolean) => {
      const pdf = documentRef.current
      const canvas = canvasRef.current
      if (!pdf || !canvas || pageNumber < 1) return

      // Claim this render and retire whatever was running. `cancel()` makes the previous
      // task's promise reject with RenderingCancelledException, which is swallowed below.
      const seq = (renderSeq.current += 1)
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null

      // Nothing trustworthy is on the canvas from here until this render resolves: the
      // resize below clears it. Clearing this first is what makes `renderedPage` a
      // positive signal rather than a stale one.
      setRenderedPage(0)

      // Back to 'rendering' for *every* draw, not just the first.
      //
      // Resizing the canvas below clears it, so between here and `task.promise` resolving
      // there is genuinely nothing on screen. Leaving the status at 'ready' through a page
      // turn or a zoom reports a painted page while the canvas is blank: the UI hides its
      // loading indicator, and a test that waits for "not loading" then samples the canvas
      // sees zero ink. Both the indicator and that wait key off this.
      setStatus((current) => (current === 'error' ? current : 'rendering'))

      try {
        const pdfPage = await pdf.getPage(pageNumber)
        // A newer render (or an unmount) happened while the page was being fetched. Drop
        // this one and let the newer one finish; it owns the canvas and the status.
        //
        // Nothing is set here on purpose. The newest render is always the one that
        // reaches 'ready' or 'error', which is what guarantees the status cannot be left
        // at 'rendering' forever: `renderSeq` only advances inside `renderPage`, so
        // whichever call holds the highest seq is still running and will settle it.
        if (seq !== renderSeq.current || !aliveRef.current) {
          pdfPage.cleanup()
          return
        }

        // Fit-to-width is resolved here rather than stored, so a resized window or a
        // rotated phone re-fits on the next render without a stale number.
        let effectiveScale = scale
        if (useFitToWidth) {
          const available = containerRef.current?.clientWidth ?? 0
          if (available > 0) {
            const unscaled = pdfPage.getViewport({ scale: 1 })
            // A small inset so the page is not flush against the scroll container.
            effectiveScale = Math.max(MIN_ZOOM, (available - 24) / unscaled.width)
          }
        }
        effectiveScale = Math.min(Math.max(effectiveScale, MIN_ZOOM), MAX_ZOOM)

        // Render at device resolution so text is sharp on a HiDPI screen, but never
        // beyond the canvas budget: past it, browsers hand back a blank canvas.
        const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3))
        const cssViewport = pdfPage.getViewport({ scale: effectiveScale })
        const wanted = cssViewport.width * dpr * cssViewport.height * dpr
        const budgetFactor = wanted > MAX_CANVAS_PIXELS ? Math.sqrt(MAX_CANVAS_PIXELS / wanted) : 1
        const viewport = pdfPage.getViewport({ scale: effectiveScale * dpr * budgetFactor })

        const context = canvas.getContext('2d')
        if (!context) throw new Error('This browser could not provide a canvas to draw on.')

        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        // The CSS size stays in layout pixels, so the extra backing-store resolution
        // sharpens the page instead of enlarging it.
        canvas.style.width = `${Math.floor(cssViewport.width)}px`
        canvas.style.height = `${Math.floor(cssViewport.height)}px`

        const task = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport,
          // No annotations: no links, widgets or embedded actions are ever drawn or wired
          // up. See the note in pdfjs.ts. Resolved from the library's own enum rather
          // than hardcoded, so a renumbering upstream cannot silently re-enable them.
          annotationMode: await annotationMode(),
        })
        renderTaskRef.current = task
        await task.promise

        if (seq !== renderSeq.current || !aliveRef.current) {
          // Superseded while painting; the newer render owns the canvas now.
          pdfPage.cleanup()
          return
        }
        renderTaskRef.current = null
        // Release the page's own decoded resources. The document stays open.
        pdfPage.cleanup()
        // Both set together: pixels for `pageNumber` are on the canvas as of now.
        setRenderedPage(pageNumber)
        setStatus('ready')
      } catch (caught: unknown) {
        // A cancellation is the expected outcome of rapid clicking, not an error, and must
        // never be shown as one.
        //
        // The `seq` check matters as much as the exception type: if THIS render is still
        // the newest one, its failure is real and owns the status. If a newer render has
        // already claimed the canvas, that one will set the status when it settles, so
        // this one must stay silent rather than overwrite it.
        if (isRenderingCancelled(caught)) return
        if (seq !== renderSeq.current || !aliveRef.current) return
        setError(describeError(caught))
        setStatus('error')
      }
    },
    [canvasRef, containerRef],
  )

  // Draw whenever what should be on screen changes. Rapid changes are safe: each run
  // cancels the one before it, and only the newest is allowed to paint.
  //
  // `status` is deliberately NOT a dependency, although the guard reads it. `renderPage`
  // sets it to 'rendering', so depending on it would re-trigger this effect on every
  // draw — an endless render loop. The guard only needs the value as of the moment the
  // inputs changed, which is what the ref holds.
  //
  // The ref is written in its own effect rather than during render: a render that React
  // discards (a transition, StrictMode's double invocation) must not leave the ref
  // claiming a status that was never committed.
  const statusRef = useRef(status)
  useEffect(() => {
    statusRef.current = status
  }, [status])

  useEffect(() => {
    if (page < 1 || pageCount < 1) return
    if (statusRef.current === 'error') return
    void renderPage(page, zoom, fitToWidth)
  }, [page, pageCount, zoom, fitToWidth, renderPage])

  /*
   * Re-fit on resize and on rotation, but only while fit-to-width is the active mode.
   *
   * ## Why this subscribes once, and reads page/zoom from a ref
   *
   * `page` and `zoom` are deliberately **not** dependencies. They were, and that made the
   * observer tear down and re-subscribe on every page turn and every zoom step — and
   * `ResizeObserver.observe()` fires an initial callback for the element immediately on
   * subscribing, even when nothing resized. So each navigation queued a second, redundant
   * `renderPage` for the page just drawn, which cancelled the finished render and cleared
   * the canvas to redraw identical pixels.
   *
   * That was invisible to a user (two identical frames) but it meant the canvas could be
   * blank *after* a render had completed and `renderedPage` was set — which is exactly the
   * window that made the typed-page end-to-end test read an ink fraction of 0 even after
   * waiting for `data-rendered-page`. Subscribing once removes the redundant render
   * entirely: a re-fit now happens only when the container's size genuinely changes.
   *
   * The dimensions are read from `latestView` at callback time, so a resize still re-fits
   * at the current page and zoom without the subscription depending on them.
   */
  const latestView = useRef({ page, zoom })
  useEffect(() => {
    latestView.current = { page, zoom }
  }, [page, zoom])

  useEffect(() => {
    if (!fitToWidth) return
    const element = containerRef.current
    if (!element || typeof ResizeObserver === 'undefined') return

    let frame = 0
    // The size the last re-fit was performed at. The initial `observe()` callback reports
    // the current size, which is already what is on screen, so it must not trigger a
    // render; only a genuine change past this does.
    let lastWidth = element.clientWidth

    const observer = new ResizeObserver(() => {
      const width = containerRef.current?.clientWidth ?? 0
      if (width === 0 || width === lastWidth) return
      lastWidth = width
      // Coalesce a burst of resize callbacks (a drag, a rotation) into one render.
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!aliveRef.current) return
        const { page: currentPage, zoom: currentZoom } = latestView.current
        void renderPage(currentPage, currentZoom, true)
      })
    })
    observer.observe(element)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [fitToWidth, renderPage, containerRef])

  // ------------------------------------------------------------------ controls
  const goToPage = useCallback(
    (next: number) => {
      setPage((current) => {
        const target = clampPage(next, pageCount)
        return target === current ? current : target
      })
    },
    [pageCount],
  )

  const nextPage = useCallback(() => goToPage(page + 1), [goToPage, page])
  const previousPage = useCallback(() => goToPage(page - 1), [goToPage, page])

  // Zooming leaves fit-to-width: the user has asked for a specific size. The step is
  // taken from the *effective* zoom so the first click after fit-to-width moves visibly.
  const zoomIn = useCallback(() => {
    setFitToWidthState(false)
    setZoom((current) => ZOOM_STEPS.find((step) => step > current + 0.001) ?? MAX_ZOOM)
  }, [])

  const zoomOut = useCallback(() => {
    setFitToWidthState(false)
    setZoom(
      (current) =>
        [...ZOOM_STEPS].reverse().find((step) => step < current - 0.001) ?? MIN_ZOOM,
    )
  }, [])

  const setFitToWidth = useCallback(() => setFitToWidthState(true), [])

  const retry = useCallback(() => {
    setError(null)
    setStatus('loading')
    // Bumping the token re-runs the load effect, whose cleanup releases the failed
    // attempt's handles first.
    setReloadToken((token) => token + 1)
  }, [])

  return {
    status,
    error,
    page,
    renderedPage,
    pageCount,
    zoom,
    fitToWidth,
    goToPage,
    nextPage,
    previousPage,
    zoomIn,
    zoomOut,
    setFitToWidth,
    retry,
  }
}
