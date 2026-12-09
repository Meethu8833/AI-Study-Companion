/**
 * The negative control for `pdfjs-compat.test.ts`.
 *
 * That file proves the `legacy/` build we now ship parses and renders a PDF on an engine
 * without the TC39 proposal methods. On its own, that does not prove the fix was
 * *necessary*: the suite would look exactly the same if the stock `build/` output worked
 * too. This file pins the other half — that `build/` genuinely fails, and fails for the
 * compatibility reason rather than something incidental.
 *
 * ## Why this is a separate file and not another `describe`
 *
 * ES modules evaluate **once per worker process**, and core-js installs its polyfills on
 * the *global* prototypes as the legacy build evaluates. So in a process that has already
 * imported `legacy/build/pdf.mjs`, the modern build inherits those polyfills and succeeds
 * — the control would pass while proving nothing.
 *
 * That is not hypothetical: it was observed. Written as a `describe` block inside
 * `pdfjs-compat.test.ts`, this test kept passing when deliberately pointed at the legacy
 * build, because the earlier test in the same file had already installed the polyfills
 * globally. Vitest isolates by **file**, so the fix is a file of its own, which must never
 * import the legacy build.
 *
 * If this test ever fails, the modern build has become usable on our baseline and D-035
 * is worth revisiting — do not simply delete it.
 */
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { deleteProposalMethods, makeTextPdf, stubDomGlobals } from '../support/pdfjs-compat'

const PDFJS_DIST = path.resolve(process.cwd(), 'node_modules/pdfjs-dist')

describe('the modern `build/` output, as a control', () => {
  // Removed before the import, because the failure happens during evaluation and the
  // first call into the library.
  const restoreMethods = deleteProposalMethods()
  // jsdom provides no `DOMMatrix`, which the modern build constructs at module scope.
  // Stubbing it is what makes the eventual failure attributable to the proposal methods
  // rather than to a missing DOM API.
  const restoreDom = stubDomGlobals()

  afterAll(() => {
    restoreDom()
    restoreMethods()
  })

  it('cannot even open a document on an engine without the proposal methods', async () => {
    const pdfjs = (await import(
      /* @vite-ignore */ path.join(PDFJS_DIST, 'build/pdf.mjs')
    )) as typeof import('pdfjs-dist')

    pdfjs.GlobalWorkerOptions.workerSrc = path.join(PDFJS_DIST, 'build/pdf.worker.mjs')

    let message = 'the load unexpectedly succeeded'
    try {
      await pdfjs.getDocument({
        data: makeTextPdf('HELLO'),
        isEvalSupported: false,
        enableXfa: false,
        docBaseUrl: undefined,
      }).promise
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    // Measured: it stops at `Promise.withResolvers()`, which
    // `PDFDocumentLoadingTask`'s constructor calls — so this build cannot begin a load at
    // all. Were that one method polyfilled, the next stop would be
    // `#methodPromises.getOrInsertComputed`, the expression in the error real Chrome
    // reported. The assertion accepts any of them: which method is hit first is an
    // implementation detail, while "it fails on a proposal method" is the property.
    expect(message).toMatch(/withResolvers|getOrInsertComputed|getOrInsert|toHex|Promise\.try/)
  })
})
