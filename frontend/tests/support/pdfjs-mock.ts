/**
 * A controllable stand-in for `src/documents/pdfjs.ts`.
 *
 * Why mock at all: PDF.js needs a Web Worker and a real 2D canvas, and jsdom has neither
 * (`HTMLCanvasElement.getContext` returns null without the optional `canvas` package).
 * Running the genuine library here would test jsdom's gaps rather than our code. The real
 * library is exercised in the Playwright tests, which run in a real browser — that split
 * is the policy in docs/testing.md.
 *
 * What this *does* let us test, which matters more than pixels: the lifecycle. The load
 * and every render are deferred, and teardown calls are counted, so a test can hold a
 * render open, unmount or log out mid-flight, and then assert that the document was
 * destroyed and the render cancelled. Those are the bugs that leak tens of megabytes or
 * paint a stale page over a new one, and no screenshot would catch them.
 */
import { vi } from 'vitest'

export type RenderRecord = {
  pageNumber: number
  /** The scale PDF.js was asked to render at; `getViewport` was called with it. */
  scale: number
  cancelled: boolean
  settled: boolean
  /** Resolve the render, as a successful paint. */
  finish: () => void
  /** Reject it with a genuine failure. */
  fail: (message?: string) => void
}

/**
 * Mutable state shared between the test and the mocked module.
 *
 * A single mutable object, because `vi.mock` factories are hoisted above the test body
 * and so cannot close over per-test variables.
 */
export const pdfjsMock = {
  /** Every render task created, in order, including superseded ones. */
  renders: [] as RenderRecord[],
  /** `destroy()` calls on a document proxy. */
  destroyed: 0,
  /** `cleanup()` calls on a page proxy. */
  cleanedUp: 0,
  /** Resolvers for the in-flight `loadPdf`, if any. */
  load: null as { resolve: (pageCount: number) => void; reject: (error: Error) => void } | null,

  /** Renders that have not settled yet. */
  unsettled(): RenderRecord[] {
    return this.renders.filter((render) => !render.settled)
  },
  /** The newest render, settled or not. */
  latest(): RenderRecord | undefined {
    return this.renders.at(-1)
  },
  /** Let the newest in-flight render paint successfully. */
  finishLatest(): void {
    this.unsettled().at(-1)?.finish()
  },
  resolveLoad(pageCount = 3): void {
    const load = this.load
    this.load = null
    load?.resolve(pageCount)
  },
  rejectLoad(message = 'The document could not be opened.'): void {
    const load = this.load
    this.load = null
    load?.reject(new Error(message))
  },
  reset(): void {
    this.renders = []
    this.destroyed = 0
    this.cleanedUp = 0
    this.load = null
  },
}

/** A cancellation error shaped like the real library's. */
function cancellationError(): Error {
  const error = new Error('Rendering cancelled')
  error.name = 'RenderingCancelledException'
  return error
}

function makePageProxy(pageNumber: number) {
  return {
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
    cleanup: () => {
      pdfjsMock.cleanedUp += 1
    },
    render: ({ viewport }: { viewport: { width: number } }) => {
      let resolve: () => void = () => {}
      let reject: (error: Error) => void = () => {}
      const promise = new Promise<void>((settleOk, settleBad) => {
        resolve = settleOk
        reject = settleBad
      })
      // Recovered from the viewport the caller built, which is how a test asserts that a
      // zoom or a fit-to-width actually changed the scale rather than just the label.
      const record: RenderRecord = {
        pageNumber,
        scale: viewport.width / 600,
        cancelled: false,
        settled: false,
        finish: () => {
          record.settled = true
          resolve()
        },
        fail: (message = 'The page could not be drawn.') => {
          record.settled = true
          reject(new Error(message))
        },
      }
      pdfjsMock.renders.push(record)

      return {
        promise,
        cancel: () => {
          record.cancelled = true
          // The real library rejects a cancelled task's promise. Reproducing that is what
          // makes "rapid navigation must not surface an error" a meaningful test.
          if (!record.settled) {
            record.settled = true
            reject(cancellationError())
          }
        },
      }
    },
  }
}

function makeDocumentProxy(pageCount: number) {
  return {
    numPages: pageCount,
    destroy: vi.fn(async () => {
      pdfjsMock.destroyed += 1
    }),
    getPage: vi.fn(async (pageNumber: number) => makePageProxy(pageNumber)),
  }
}

/**
 * The replacement module. Mirrors the real `src/documents/pdfjs.ts` surface.
 *
 * Passed straight to `vi.mock`, which is hoisted; it reads `pdfjsMock` at call time
 * rather than closing over anything per-test.
 */
export function pdfjsModuleMock() {
  return {
    annotationMode: vi.fn(async () => 0),
    isRenderingCancelled: (error: unknown) =>
      (error as { name?: unknown } | null)?.name === 'RenderingCancelledException',
    loadPdf: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          pdfjsMock.load = {
            resolve: (pageCount: number) => resolve(makeDocumentProxy(pageCount)),
            reject,
          }
        }),
    ),
  }
}

/**
 * Give jsdom a canvas context good enough for the viewer.
 *
 * The code under test only needs `getContext('2d')` to be non-null and width/height to be
 * assignable; it never inspects pixels. A test that wants the "no canvas" failure path
 * overrides this with a stub returning null.
 */
export function stubCanvasContext(): void {
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => ({}) as unknown as CanvasRenderingContext2D,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext
}
