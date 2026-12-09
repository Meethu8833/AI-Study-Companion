/**
 * Regression cover for the PDF.js baseline-JavaScript requirements, on **both** sides of
 * the worker boundary.
 *
 * ## The two bugs this exists to prevent coming back
 *
 * Real Google Chrome failed every preview, twice, for the same underlying reason: the
 * stock `pdfjs-dist/build` output targets a baseline newer than our supported browsers
 * and calls TC39 *proposal* methods.
 *
 *  1. **`n.toHex is not a function`** (D-034). The worker's `fingerprints` getter calls
 *     `Uint8Array.prototype.toHex()`, and the worker's `GetDoc` handler awaits it on
 *     *every* `getDocument()`. Fixed by loading the `legacy/` worker.
 *  2. **`this[#methodPromises].getOrInsertComputed is not a function`** (D-035). Fixing
 *     the worker alone moved the failure rather than removing it: document loading then
 *     got far enough to reach the *main thread's* own gap.
 *     `Map.prototype.getOrInsertComputed` is used by `WorkerTransport` to cache worker
 *     round-trips, by `PDFPageProxy.render()` for its intent state, and by `PDFObjects`
 *     for every font and image — all core paths. Fixed by loading the `legacy/`
 *     main-thread build to match.
 *
 * The lesson in the pairing is why this file replaces the worker-only test it grew from:
 * the two builds must be kept **matched**, and a test that checked only one of them is
 * what let the second failure through.
 *
 * ## Why this is a unit test over the shipped library, not an end-to-end test
 *
 * Neither suite that exercises the real library can see this class of bug:
 *
 *  - The jsdom component tests mock `src/documents/pdfjs.ts` wholesale (jsdom has no Web
 *    Worker and no 2D canvas), so the genuine library never loads.
 *  - The Playwright tests drive bundled Chromium, which ships these methods natively. The
 *    failure only reproduces on an *old* engine — precisely the engine a test runner does
 *    not have.
 *
 * What makes it testable here is that **Node 20.19 natively lacks all of them**, so this
 * runner already *is* the old engine. `deleteProposalMethods()` only removes what a newer
 * Node would add, keeping the test honest across Node upgrades.
 *
 * ## Why the runtime half is one long test and not several
 *
 * The library is an ES module, so it is evaluated **once** per worker process: a second
 * `await import()` is a cache hit that patches nothing. core-js installs its polyfills at
 * module scope, during that single evaluation. So the native methods have to be removed
 * *before* the one import that matters, and everything that depends on the polyfills has
 * to be asserted in that same pass. Splitting it into `it()` blocks silently tests
 * nothing in every block after the first.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import {
  POLYFILLED_METHODS,
  PROPOSAL_METHODS,
  deleteProposalMethods,
  holderObject,
  makeTextPdf,
  nativelyPresent,
  recordingCanvas,
} from '../support/pdfjs-compat'

// Vitest serves test modules over http, so `import.meta.url` is not a file URL here;
// resolve from the Vitest root (frontend/) instead.
const SOURCE = path.resolve(process.cwd(), 'src/documents/pdfjs.ts')
const PDFJS_DIST = path.resolve(process.cwd(), 'node_modules/pdfjs-dist')

/** The source of the one module allowed to touch `pdfjs-dist`. */
function pdfjsSource(): string {
  return readFileSync(SOURCE, 'utf8')
}

/**
 * The worker path `src/documents/pdfjs.ts` imports.
 *
 * Parsed from the source rather than duplicated, so swapping the import back to the
 * non-polyfilled `build/` worker fails this test instead of silently bypassing it.
 */
function workerImportSpecifier(): string {
  const match = pdfjsSource().match(/^import workerUrl from '([^']+)\?url'$/m)
  if (!match) {
    throw new Error('Could not find the `workerUrl` import in src/documents/pdfjs.ts')
  }
  return match[1]
}

/**
 * The main-thread module path it dynamically imports, for the same reason.
 *
 * Matched on the `modulePromise ??= (import(...))` assignment specifically. The file also
 * contains `typeof import('pdfjs-dist')` in a *type* position, which must keep pointing at
 * the package root (that is where the `.d.ts` files are) — so a regex for any `import(`
 * would read the wrong one and pass while the runtime import was still modern.
 */
function mainThreadImportSpecifier(): string {
  const match = pdfjsSource().match(/modulePromise \?\?= \(import\('([^']+)'\)/)
  if (!match) {
    throw new Error('Could not find the runtime `pdfjs-dist` import in src/documents/pdfjs.ts')
  }
  return match[1]
}

describe('the PDF.js builds we ship', () => {
  it('uses the polyfilled legacy build for the worker', () => {
    // `build/` is the worker that throws `n.toHex is not a function` on Chrome < 140.
    expect(workerImportSpecifier()).toBe('pdfjs-dist/legacy/build/pdf.worker.min.mjs')
  })

  it('uses the polyfilled legacy build for the main thread too', () => {
    // The D-034 fix set only the worker, which left the main thread throwing
    // `getOrInsertComputed is not a function`. A bare `pdfjs-dist` specifier here — the
    // package `main`, i.e. the modern build — is exactly that regression.
    expect(mainThreadImportSpecifier()).toBe('pdfjs-dist/legacy/build/pdf.mjs')
  })

  it('keeps the two builds matched, so they cannot drift apart', () => {
    // The real invariant. Either build alone being legacy is a half-fix, and a half-fix
    // is what shipped twice.
    for (const specifier of [workerImportSpecifier(), mainThreadImportSpecifier()]) {
      expect(specifier, `${specifier} must be a legacy build`).toMatch(
        /^pdfjs-dist\/legacy\/build\//,
      )
    }
  })

  it('keeps the type-only import on the package root, where the declarations live', () => {
    // The deep `legacy/` path ships no `.d.ts`. Pointing the *type* import at it would
    // make `PdfjsModule` implicitly `any` and quietly un-type every call site, which a
    // passing `tsc` would not reveal.
    expect(pdfjsSource()).toMatch(/^import type \{[^}]*\} from 'pdfjs-dist'$/m)
    expect(pdfjsSource()).toContain("type PdfjsModule = typeof import('pdfjs-dist')")
  })

  it('reports matching versions on both sides, so PDF.js’s own check still passes', () => {
    // PDF.js refuses to run a worker whose version differs from the API's. This is what
    // makes "same 5.5.207 code, different baseline" a checked fact rather than an
    // assumption, and it would catch an upgrade that moved only one of the two.
    const read = (file: string): string => readFileSync(path.join(PDFJS_DIST, file), 'utf8')

    const apiMatch = read('legacy/build/pdf.mjs').match(/apiVersion:\s*"([^"]+)"/)
    const workerMatch = read('legacy/build/pdf.worker.mjs').match(/workerVersion = "([^"]+)"/)

    expect(apiMatch?.[1], 'apiVersion not found in the legacy API build').toBeDefined()
    expect(workerMatch?.[1], 'workerVersion not found in the legacy worker build').toBeDefined()
    expect(apiMatch?.[1]).toBe(workerMatch?.[1])
    // Pinned, so a silent dependency bump surfaces here too (the version is fixed by
    // three separate constraints under D-029).
    expect(apiMatch?.[1]).toBe('5.5.207')
  })
})

describe('the modern `build/` output', () => {
  it('reaches the proposal methods on core paths, so polyfilling is not optional', () => {
    // Guards the *reasoning* behind the fix, which is the part D-034 got wrong: it
    // concluded the main thread's proposal-method uses were unreachable, having audited
    // `toHex`/`toBase64` but not `getOrInsertComputed`. If a future version really does
    // stop using these, this test failing is the signal to revisit the decision.
    const modern = readFileSync(path.join(PDFJS_DIST, 'build/pdf.mjs'), 'utf8')

    // `WorkerTransport.#cacheSimpleMethod` — every cached worker round-trip, and the
    // exact expression in the reported error message.
    expect(modern).toContain('#methodPromises.getOrInsertComputed')
    // `PDFPageProxy.render()` — every page render.
    expect(modern).toContain('this._intentStates.getOrInsertComputed')
    // `PDFObjects.#ensureObj` — every font and image a page draws.
    expect(modern).toContain('this.#objs.getOrInsertComputed')
    // `MessageHandler` — the RPC layer under all main-thread/worker traffic.
    expect(modern).toContain('Promise.try(')
    expect(modern).toContain('Promise.withResolvers()')
  })

  it('still calls `toHex` in the worker, the original D-034 crash site', () => {
    const modernWorker = readFileSync(path.join(PDFJS_DIST, 'build/pdf.worker.mjs'), 'utf8')
    expect(modernWorker).toContain('.toHex()')
  })
})

describe('the legacy build on an engine without the proposal methods', () => {
  // One test, deliberately: see the note at the top of the file. The module is evaluated
  // once, so removing the native methods and asserting everything that depends on the
  // polyfills must happen in a single pass.
  const restore = deleteProposalMethods()
  afterAll(restore)

  it('polyfills them, and then parses and rasterises a real PDF', async () => {
    const present = nativelyPresent()
    expect(
      present,
      `the methods must be absent for this test to mean anything (Node ${process.version} ` +
        `left: ${present.join(', ') || 'none'})`,
    ).toEqual([])

    // Imported for the module-scope side effect as much as the exports: core-js
    // feature-detects and patches as it evaluates.
    const pdfjs = (await import(
      /* @vite-ignore */ path.join(PDFJS_DIST, 'legacy/build/pdf.mjs')
    )) as typeof import('pdfjs-dist')

    // ---- 1. Every method the library needs is installed -----------------------------
    for (const { holder, key, since } of POLYFILLED_METHODS) {
      expect(
        holderObject(holder)[key],
        `${holder}.${key} (${since}) must be polyfilled by the legacy build`,
      ).toBeTypeOf('function')
    }

    // ---- 2. The polyfills are *correct*, not merely present -------------------------
    // A present-but-wrong polyfill corrupts data silently instead of throwing, which is
    // worse than the original crash.

    const toHex = (bytes: Uint8Array): string =>
      (bytes as unknown as { toHex: () => string }).toHex()
    expect(toHex(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toBe('deadbeef')
    // The two shapes `fingerprints` feeds it: a 16-byte /ID and an MD5 digest.
    expect(toHex(new Uint8Array(16).fill(0xff))).toBe('ff'.repeat(16))
    // Low bytes must stay two digits, or a fingerprint silently shortens.
    expect(toHex(new Uint8Array([0x00, 0x01, 0x0a]))).toBe('00010a')
    expect(toHex(new Uint8Array())).toBe('')

    type Computable = Map<string, unknown> & {
      getOrInsertComputed: (key: string, compute: (key: string) => unknown) => unknown
    }
    const map = new Map<string, unknown>() as Computable
    let calls = 0
    const compute = (): string => `value-${(calls += 1)}`

    // Inserts and returns the computed value when the key is missing.
    expect(map.getOrInsertComputed('a', compute)).toBe('value-1')
    expect(map.get('a')).toBe('value-1')
    // Must NOT recompute for an existing key. PDF.js relies on this to de-duplicate
    // worker round-trips; recomputing would send a second message per call, so
    // `#cacheSimpleMethod` would stop being a cache at all.
    expect(map.getOrInsertComputed('a', compute)).toBe('value-1')
    expect(calls, 'the callback must not run again for an existing key').toBe(1)
    // A stored `undefined` still counts as present — the case a hand-written
    // `if (!map.get(k))` polyfill gets wrong.
    map.set('b', undefined)
    expect(map.getOrInsertComputed('b', compute)).toBeUndefined()
    expect(calls).toBe(1)

    // `MessageHandler` calls `Promise.try(action, data.data)`: arguments forwarded, and a
    // synchronous throw turned into a rejection rather than propagating.
    //
    // Called as a method, never detached into a local: core-js's polyfill reads `this` as
    // the promise constructor to instantiate, so `const t = Promise.try; t(fn)` throws
    // "C is not a constructor". PDF.js calls it as `Promise.try(...)`, which is what is
    // exercised here.
    const promiseWithTry = Promise as unknown as {
      try: <T>(fn: (...args: never[]) => T, ...args: never[]) => Promise<T>
    }
    await expect(
      promiseWithTry.try(((value: number) => value * 2) as never, 21 as never),
    ).resolves.toBe(42)
    await expect(
      promiseWithTry.try((() => {
        throw new Error('sync failure')
      }) as never),
    ).rejects.toThrow('sync failure')

    const { promise, resolve } = (
      Promise as unknown as {
        withResolvers: <T>() => { promise: Promise<T>; resolve: (value: T) => void }
      }
    ).withResolvers<string>()
    resolve('settled')
    await expect(promise).resolves.toBe('settled')

    // ---- 3. The library actually works end to end -----------------------------------
    // The property the static checks above are proxies for, and the assertion that would
    // have failed for *both* D-034 and D-035.
    pdfjs.GlobalWorkerOptions.workerSrc = path.join(PDFJS_DIST, 'legacy/build/pdf.worker.mjs')

    // The same options `loadPdf()` passes, so the D-030 security posture is on the path
    // under test rather than a separate configuration that could drift from it.
    const document_ = await pdfjs.getDocument({
      data: makeTextPdf('HELLO'),
      isEvalSupported: false,
      enableXfa: false,
      docBaseUrl: undefined,
    }).promise

    expect(document_.numPages).toBe(1)

    // `fingerprints` is the D-034 crash site: the worker's `GetDoc` handler awaits it on
    // every load, and its value is `toHex` output. A 32-character hex MD5 proves the
    // polyfill ran inside the worker *and* produced the right shape.
    const [fingerprint] = document_.fingerprints
    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/)

    const page = await document_.getPage(1)
    const viewport = page.getViewport({ scale: 1 })
    expect(viewport.width).toBe(200)
    expect(viewport.height).toBe(200)

    // `render()` is the D-035 crash site twice over: `_intentStates.getOrInsertComputed`
    // directly, and `#methodPromises.getOrInsertComputed` via `getOptionalContentConfig`.
    const { canvas, context, ops } = recordingCanvas(viewport.width, viewport.height)
    await page.render({
      canvasContext: context,
      canvas: canvas as unknown as HTMLCanvasElement,
      viewport,
      annotationMode: pdfjs.AnnotationMode.DISABLE,
    }).promise

    // The render ran to completion rather than throwing — and it drew the fixture's text,
    // so the content stream was genuinely interpreted and not skipped. (Pixel coverage is
    // the Playwright suite's job; it has a real canvas.)
    expect(ops).toContain('fillText')
    expect(ops.length).toBeGreaterThan(5)

    await document_.destroy()
  })
})

describe('the proposal-method table', () => {
  it('covers every method the shipped builds reference', () => {
    // Keeps the table from going stale: if an upgrade introduces a *new* proposal method
    // on a path we run, the list above is what the next person reads to understand the
    // baseline, so a missing entry is a real gap.
    const keys = new Set<string>(PROPOSAL_METHODS.map(({ key }) => key))
    for (const key of ['getOrInsertComputed', 'toHex', 'try', 'withResolvers']) {
      expect(keys.has(key), `${key} must be listed in PROPOSAL_METHODS`).toBe(true)
    }
  })
})
