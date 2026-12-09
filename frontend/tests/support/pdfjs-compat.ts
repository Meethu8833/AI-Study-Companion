/**
 * Shared helpers for the PDF.js baseline-JavaScript compatibility tests.
 *
 * These tests exist because two real-Chrome failures (D-034, D-035) were caused by the
 * stock `pdfjs-dist/build` output calling TC39 *proposal* methods that only the newest
 * engines have. Neither the jsdom component tests (which mock `src/documents/pdfjs.ts`
 * wholesale) nor the Playwright tests (which drive a bundled Chromium new enough to have
 * the methods natively) can reproduce that class of bug, so it is pinned here instead.
 *
 * The trick that makes it testable at all: **Node 20.19, which this suite runs on, lacks
 * every one of these methods natively.** It is therefore a faithful stand-in for a
 * pre-140 Chrome, with no emulation needed — `deleteProposalMethods` only has to remove
 * what a *newer* Node would add, so the test keeps meaning the same thing after an
 * upgrade.
 */

/**
 * The proposal methods PDF.js 5.5.207's `build/` output depends on, with the engine
 * versions that first shipped each one.
 *
 * All four are reached on paths this application actually runs — see the note in
 * `src/documents/pdfjs.ts`. `getOrInsertComputed` is the one that produced
 * `this[#methodPromises].getOrInsertComputed is not a function` (D-035); `toHex` produced
 * `n.toHex is not a function` (D-034).
 */
export const PROPOSAL_METHODS = [
  { holder: 'Map.prototype', key: 'getOrInsertComputed', since: 'no stable Chrome yet' },
  { holder: 'Map.prototype', key: 'getOrInsert', since: 'no stable Chrome yet' },
  { holder: 'WeakMap.prototype', key: 'getOrInsertComputed', since: 'no stable Chrome yet' },
  { holder: 'Uint8Array.prototype', key: 'toHex', since: 'Chrome 140' },
  { holder: 'Uint8Array.prototype', key: 'toBase64', since: 'Chrome 140' },
  { holder: 'Uint8Array', key: 'fromBase64', since: 'Chrome 140' },
  { holder: 'Uint8Array', key: 'fromHex', since: 'Chrome 140' },
  { holder: 'Promise', key: 'try', since: 'Chrome 134' },
  { holder: 'Promise', key: 'withResolvers', since: 'Chrome 119' },
] as const

/**
 * The subset the `legacy/` build actually installs, and so the subset worth asserting on.
 *
 * `Uint8Array.fromHex` is in the table above because it is removed alongside the others
 * (so nothing in the library can quietly fall back to it), but core-js does not ship a
 * polyfill for it and PDF.js 5.5.207 never calls it — the modern `build/` output contains
 * zero references. Asserting it were polyfilled would pin a property upstream does not
 * provide, which is a test that fails for the wrong reason.
 */
export const POLYFILLED_METHODS = PROPOSAL_METHODS.filter(
  ({ holder, key }) => !(holder === 'Uint8Array' && key === 'fromHex'),
)

type Patchable = Record<string, unknown>

/** Resolve a `holder` string from the table above to the live object it names. */
function resolveHolder(holder: string): Patchable {
  switch (holder) {
    case 'Map.prototype':
      return Map.prototype as unknown as Patchable
    case 'WeakMap.prototype':
      return WeakMap.prototype as unknown as Patchable
    case 'Uint8Array.prototype':
      return Uint8Array.prototype as unknown as Patchable
    case 'Uint8Array':
      return Uint8Array as unknown as Patchable
    case 'Promise':
      return Promise as unknown as Patchable
    default:
      throw new Error(`Unknown holder: ${holder}`)
  }
}

/** The live object a `holder` string from the table names. Exported for assertions. */
export function holderObject(holder: string): Record<string, unknown> {
  return resolveHolder(holder)
}

/** Which of the methods in the table the host engine provides natively. */
export function nativelyPresent(): string[] {
  return PROPOSAL_METHODS.filter(
    ({ holder, key }) => typeof resolveHolder(holder)[key] === 'function',
  ).map(({ holder, key }) => `${holder}.${key}`)
}

/**
 * Remove every method in the table, returning a function that puts them all back.
 *
 * This is what stands in for an engine older than the `build/` output's baseline. The
 * restore is exact (original property descriptors, or deletion where there was none), so
 * a polyfill installed by an imported module does not leak into later tests.
 */
export function deleteProposalMethods(): () => void {
  const saved: Array<{ target: Patchable; key: string; descriptor?: PropertyDescriptor }> = []

  for (const { holder, key } of PROPOSAL_METHODS) {
    const target = resolveHolder(holder)
    saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) })
    delete target[key]
  }

  return () => {
    for (const { target, key, descriptor } of saved) {
      if (descriptor) {
        Object.defineProperty(target, key, descriptor)
      } else {
        delete target[key]
      }
    }
  }
}

/**
 * A single-page PDF that draws real, visible text.
 *
 * `tests/e2e/fixtures.ts`'s `makePdfBytes` deliberately uses an *empty* content stream,
 * which is right for the HTTP-level tests but useless here: a viewer that silently drew
 * nothing would still pass. This writes `BT /F1 .. Tf .. Td (..) Tj ET` with Helvetica —
 * one of the 14 standard fonts a conforming reader must supply without an embedded font
 * file — so a successful render has to produce a `fillText` call.
 *
 * Hand-written for the same reason as the other fixtures: no new dependency, and the
 * bytes stay visible to a reader of the test.
 */
export function makeTextPdf(text = 'HELLO'): Uint8Array {
  const content = `BT /F1 24 Tf 20 100 Td (${text.replace(/([\\()])/g, '\\$1')}) Tj ET`

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] ' +
      '/Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ]

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })

  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`

  return new Uint8Array(Buffer.from(pdf, 'latin1'))
}

/** A 2D-context stub that records the drawing operations PDF.js performs on it. */
export type RecordingCanvas = {
  canvas: { width: number; height: number; style: Record<string, string> }
  context: CanvasRenderingContext2D
  /** Every method name called on the context, in order. */
  ops: string[]
}

/**
 * A canvas and 2D context good enough for PDF.js's real rasteriser.
 *
 * jsdom's `getContext('2d')` returns `null` without the optional `canvas` native package,
 * and adding that package to get a few pixels would be a new dependency for no gain: what
 * these tests need to know is that the render pipeline *ran to completion* on an engine
 * without the proposal methods, not what the pixels looked like. Pixels are the Playwright
 * suite's job (it measures ink coverage against a real canvas).
 *
 * So the context is a Proxy that accepts every call and records its name. A render that
 * threw part-way would leave the promise rejected and the op list short; a successful one
 * has to have called `fillText` to put the fixture's text on the page.
 */
export function recordingCanvas(width: number, height: number): RecordingCanvas {
  const ops: string[] = []
  const canvas = { width, height, style: {} as Record<string, string> }

  const makeContext = (): CanvasRenderingContext2D =>
    new Proxy({} as Record<string, unknown>, {
      get(_target, property) {
        const name = String(property)
        switch (name) {
          case 'canvas':
            return canvasWithContext
          case 'getImageData':
          case 'createImageData':
            return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })
          case 'measureText':
            return () => ({ width: 10 })
          case 'getLineDash':
            return () => []
          case 'getTransform':
            return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
          default:
            return () => {
              ops.push(name)
            }
        }
      },
      set() {
        return true
      },
    }) as unknown as CanvasRenderingContext2D

  const canvasWithContext = Object.assign(canvas, { getContext: () => makeContext() })

  return { canvas: canvasWithContext, context: makeContext(), ops }
}

/**
 * Fill the DOM globals PDF.js touches at module scope but jsdom does not provide.
 *
 * Only needed by the test that loads the **modern** `build/` output to demonstrate that it
 * fails. That build evaluates `new DOMMatrix()` at module scope, so without this it throws
 * `DOMMatrix is not defined` — a jsdom gap, not the compatibility failure under study, and
 * a misleading reason for a test about proposal methods to go red.
 *
 * These stand-ins are deliberately inert: the point is to get *past* module evaluation so
 * the next thing the library needs is a proposal method. The `legacy/` build does not need
 * them, because it feature-detects (`FeatureTest`) before constructing anything.
 *
 * Returns a function that removes whatever it added, so the globals do not leak.
 */
export function stubDomGlobals(): () => void {
  const target = globalThis as Record<string, unknown>
  const added: string[] = []

  const define = (name: string, value: unknown): void => {
    if (target[name] === undefined) {
      target[name] = value
      added.push(name)
    }
  }

  define(
    'DOMMatrix',
    class {
      translate(): unknown {
        return this
      }
      scale(): unknown {
        return this
      }
    },
  )
  define('Path2D', class {})
  define('ImageData', class {})

  return () => {
    for (const name of added) {
      delete target[name]
    }
  }
}
