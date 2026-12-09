/**
 * The single place that touches PDF.js.
 *
 * Everything else in the application imports from here, never from `pdfjs-dist`
 * directly. Three reasons:
 *
 *  1. **The worker is configured exactly once.** PDF.js parses and rasterises on a Web
 *     Worker; `GlobalWorkerOptions.workerSrc` is process-global mutable state, so setting
 *     it from more than one module is a race. It is set here, at first use.
 *  2. **The security posture lives in one reviewable function.** `loadPdf()` below is the
 *     only call site of `getDocument`, so the options that make an untrusted PDF safe to
 *     parse cannot be forgotten or diverge between call sites.
 *  3. **It is the seam the tests mock.** The jsdom component tests cannot run a real
 *     worker or a real canvas, so they mock this module. The browser tests do not mock it
 *     and exercise the genuine library.
 *
 * Deliberately *not* imported: anything under `pdfjs-dist/web/`. Those are the stock
 * viewer components, which bring the annotation layer, the form/scripting layer and
 * `PDFScriptingManager`. We render page canvases ourselves, so none of it is loaded —
 * see the security note on `loadPdf`.
 */
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'

// The worker is bundled and served from our own origin. `?url` asks Vite to emit the file
// as an asset and hand back its hashed URL, which is what PDF.js needs (it constructs a
// `new Worker(url, { type: 'module' })` itself, so an inlined import would not do).
//
// Serving it locally rather than from a CDN is a deliberate requirement: a CDN would put
// a third party in the execution path of the code that parses our users' documents, and
// would leak the fact that a document was opened (plus the referrer) to that third party.
//
// ## Why the `legacy/` builds and not `build/`
//
// Both the worker and the main-thread library are the `legacy/` builds, and they must
// match. The stock `build/` output targets a very recent baseline and calls TC39 proposal
// methods that shipped in Chrome 140 and later. Two separate real-Chrome failures came
// from this, one on each side of the worker boundary:
//
//  1. `n.toHex is not a function` — the worker's `fingerprints` getter calls
//     `Uint8Array.prototype.toHex()` (Chrome 140, Firefox 133, Safari 18.2, Node 25), and
//     the worker's `GetDoc` handler awaits it unconditionally on *every* `getDocument()`.
//  2. `this[#methodPromises].getOrInsertComputed is not a function` — the main thread's
//     `WorkerTransport` caches its worker round-trips through
//     `Map.prototype.getOrInsertComputed`, a *newer* proposal still behind a flag in most
//     shipping engines.
//
// Fixing only the worker (the first attempt) moved the failure rather than removing it:
// with the worker polyfilled, document loading got far enough to reach the main thread's
// own gap. The main-thread build is not reached "only on unreachable paths" — these are
// core paths, verified by reading the installed 5.5.207 build:
//
//   - `PDFPageProxy.render()` hits `_intentStates.getOrInsertComputed(cacheKey, ...)` and,
//     via `getOptionalContentConfig()`, `#methodPromises.getOrInsertComputed(...)`. Both
//     run on every single page render.
//   - `PDFObjects.#ensureObj` uses `#objs.getOrInsertComputed(objId, ...)`, which every
//     font and image a page draws goes through.
//   - `MessageHandler` — the RPC layer under *all* main-thread/worker traffic — uses
//     `Promise.try` (Chrome 134) and `Promise.withResolvers` (Chrome 119).
//
// So there is no subset of this library we use that avoids them, and polyfilling by hand
// would mean shipping our own implementations of four spec methods (one of which,
// `getOrInsertComputed`, must not insert when the key exists) into global prototypes,
// where a subtle difference corrupts caching or fingerprints silently. `legacy/` is what
// upstream publishes for exactly this purpose: the *same* 5.5.207 code with core-js
// polyfills inlined, so no `pdfjs-dist` version, dependency or security property changes.
// Verified empirically against the installed copies on an engine that natively lacks all
// of them: the legacy entry point leaves `Map.prototype.getOrInsertComputed`,
// `Uint8Array.prototype.toHex`, `Promise.try` and `Promise.withResolvers` all functions;
// the modern one leaves them `undefined`.
//
// `apiVersion` is identical across the two builds, so PDF.js's own API/worker version
// check still passes — and because both sides are now legacy, they cannot drift apart.
//
// It does *not* cost us the `isEvalSupported: false` / no-`unsafe-eval` posture of D-030.
// core-js's `Function(...)` sites are a `require` shim guarded by its `IS_NODE` check and
// a `globalThis` fallback short-circuited by `globalThis` itself; measured by proxying
// `Function` while loading the shipped assets, both legacy builds perform zero
// dynamic-code calls, the same as the modern ones. `AnnotationMode.DISABLE`,
// `enableXfa: false`, `docBaseUrl: undefined`, authenticated-bytes-not-URL and the lazy
// `import()` below are all untouched.
//
// Types still come from the package root (`import type ... from 'pdfjs-dist'`): the
// package's `types` field points at one shared declaration set that describes both
// builds, and the deep `legacy/` path ships no `.d.ts` of its own. The runtime import
// below is therefore the only thing that differs, and `PdfjsModule` keeps it type-checked
// against those declarations.
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

export type { PDFDocumentProxy, PDFPageProxy, RenderTask }

/**
 * PDF.js is loaded on demand, the first time a preview is opened.
 *
 * It is ~660 kB of the main bundle if imported statically, which every visitor would pay
 * for on first paint whether or not they ever open a document. A dynamic import moves it
 * into its own chunk, so the application shell stays small and the library is fetched
 * alongside the document the user just asked to see.
 *
 * The promise is memoised, so concurrent previews share one module instance — which also
 * means `GlobalWorkerOptions.workerSrc` is assigned exactly once, under the lock this
 * promise provides. That matters: it is process-global mutable state, and two modules
 * racing to set it is the classic way to end up with a worker that never starts.
 */
/**
 * The shape of the module, taken from the package's own type declarations.
 *
 * The runtime import below is the deep `legacy/` path, which ships no `.d.ts`. Declaring
 * the type from the package root and annotating the import with it keeps every call site
 * type-checked, and makes a genuine API difference between the two builds a compile
 * error rather than a runtime surprise.
 */
type PdfjsModule = typeof import('pdfjs-dist')

let modulePromise: Promise<PdfjsModule> | null = null

function loadPdfjs(): Promise<PdfjsModule> {
  // The `legacy/` entry point, matching the worker above — see the long note there. Both
  // sides must be the polyfilled build: the worker alone is not enough, because the
  // main-thread transport reaches `Map.prototype.getOrInsertComputed` on every render.
  modulePromise ??= (import('pdfjs-dist/legacy/build/pdf.mjs') as Promise<PdfjsModule>).then(
    (pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
      return pdfjs
    },
  )
  return modulePromise
}

/**
 * Whether a thrown value is PDF.js's "this render was cancelled" signal.
 *
 * A predicate rather than a re-exported class, because the class now lives behind the
 * dynamic import and a `catch` block cannot await. Matching on `name` is what PDF.js
 * itself documents for this purpose, and it holds across the module boundary.
 */
export function isRenderingCancelled(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'RenderingCancelledException'
}

/**
 * Annotation handling for every render in this application.
 *
 * `DISABLE` draws no annotations at all: no link rectangles, no widgets, no embedded
 * attachments or form fields. That is what keeps an embedded `/JavaScript` action or a
 * `/Launch` or `/URI` action from ever being wired to anything — there is no element to
 * click and no handler attached. It also means a malicious PDF cannot present a
 * clickable region that looks like part of our UI.
 */
export async function annotationMode(): Promise<number> {
  const { AnnotationMode } = await loadPdfjs()
  return AnnotationMode.DISABLE
}

/**
 * Open a PDF from bytes already fetched over the authenticated API.
 *
 * Takes the bytes, never a URL: the document endpoint requires an `Authorization` header,
 * and letting PDF.js fetch would mean either putting a token in a URL (which must never
 * happen) or teaching the worker about our auth. The caller fetches with `authFetch` and
 * passes the result here.
 *
 * ## What the options below do, and what they do not do
 *
 * These options reduce the attack surface of parsing an untrusted file. They do **not**
 * sanitise the PDF and they do not make a malicious PDF harmless: PDF.js is still a
 * parser written in JavaScript being fed hostile input, and a memory-safety or logic bug
 * in it is not something this application can mitigate. Server-side malware scanning and
 * parser isolation remain pre-deployment requirements — see docs/document-management.md.
 *
 * - `isEvalSupported: false` — PDF.js otherwise compiles some font and colour-space
 *   programs into JavaScript functions via `Function(...)`. Off, it uses an interpreter
 *   instead. This is the single most valuable flag here: it removes dynamic code
 *   generation from the path that handles attacker-controlled data, and it is what lets a
 *   strict `script-src` CSP without `unsafe-eval` hold.
 * - `enableXfa: false` — XFA is an alternative, XML-based form architecture with its own
 *   parser and its own scripting model. We never render forms, so it is dead weight and
 *   extra attack surface.
 * - `disableAutoFetch` / `disableStream` are irrelevant here (the bytes are already in
 *   memory) and so are left at their defaults.
 *
 * Note on `enableScripting`: it is not a `getDocument` option. Verified against the
 * installed 5.5.207 build — every one of its uses in `pdf.mjs` is inside the **annotation
 * layer** (`AnnotationElement`/`AnnotationLayer`, where it gates `hasJSActions` handlers),
 * and the flag is read from the annotation layer's own parameters. Two independent reasons
 * it cannot matter here: we never construct an annotation layer (every render passes
 * `AnnotationMode.DISABLE`, so that code is unreachable), and the actual interpreter lives
 * in the separate `pdf.sandbox.mjs` bundle shipped with the stock viewer under
 * `pdfjs-dist/web/` — `pdf.mjs` contains no reference to `pdf.sandbox` at all (grep: 0
 * hits), so there is nothing in our bundle that could execute embedded PDF JavaScript.
 * That is a stronger guarantee than passing a flag, and it is why GHSA-hq66-cqwq-w95j
 * (which requires `enableScripting`) does not describe this integration. We still avoid
 * the affected version range — see D-029 in docs/decisions.md.
 */
export async function loadPdf(bytes: ArrayBuffer): Promise<PDFDocumentProxy> {
  const { getDocument } = await loadPdfjs()
  return await getDocument({
    data: bytes,
    isEvalSupported: false,
    enableXfa: false,
    // No base URL, so a relative link or external reference inside the PDF cannot be
    // resolved against our origin.
    docBaseUrl: undefined,
  }).promise
}
