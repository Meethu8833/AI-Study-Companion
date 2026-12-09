# Testing

Four suites, each with its own scope and its own cost. Nothing here needs network access
to a third party, and no suite reads or writes development data.

| Suite | Command (from) | Needs | Covers |
|---|---|---|---|
| Backend unit | `pytest` (`backend/`) | nothing | security primitives, settings, route guards, PDF validation, storage, body limit |
| Backend integration | `pytest -m integration` (`backend/`) | PostgreSQL, `backend/.env` | auth and document API, services, models, migrations |
| Frontend unit + component | `npm test` (`frontend/`) | nothing | session client, `authUpload`, upload queue, forms, document library |
| Frontend end-to-end | `npm run test:e2e` (`frontend/`) | PostgreSQL, `backend/.env`, Chromium | real browser against a real backend, including real PDF uploads |

Counts at the close of Phase 3 (all green, 2026-12-09): **239 backend unit**,
**145 backend integration**, **229 frontend unit/component** across 15 files, and
**58 Playwright** (52 desktop Chromium + 6 mobile Chrome). The slow visual acceptance
suite (`npm run test:acceptance`) is run by hand and is not counted here.

## Backend

See [database.md](database.md) and [authentication.md](authentication.md). In short:
`pyproject.toml` excludes `integration`-marked tests by default, so `pytest` works on a
fresh clone with no database. `pytest -m integration` builds a temporary
`<POSTGRES_DB>_test` database from the Alembic migrations, truncates between tests and
drops it at the end (D-009, D-018).

### Document tests

Storage is isolated per test. The `storage_root` fixture is a directory under pytest's
`tmp_path` and the `client` fixture overrides `get_document_storage` to point at it, so the
configured `DOCUMENT_STORAGE_ROOT` is never read or written by a test. `documents` is named
explicitly in the `TRUNCATE` list because its `user_id` FK is `ON DELETE RESTRICT`, so a
`CASCADE` from `users` would not reach it.

Every test PDF is **generated**, by `pypdf` in `tests/support/pdfs.py`. No binary fixture is
committed: there is nothing to review for safety and nothing that can drift from the parser.

**The 50 MiB limit is tested by lowering `MAX_UPLOAD_SIZE_BYTES`**, not by building a huge
file. The oversized fixture is a *valid* PDF padded past the lowered limit, so the test
proves the size check rejected it; a companion test proves the same padded file is accepted
when the limit allows, which is what stops the first test passing for the wrong reason (the
parser rejecting a broken file).

The consistency guarantees are tested by injecting faults: a commit that raises after the
file is written (the compensating delete must remove it), a `storage.save` that raises (no
row may be created), a `storage.delete` that raises after the commit (the request must still
succeed, reporting `storage_deleted: false`), and two real threads uploading identical bytes
(exactly one row, exactly one file).

## Frontend unit and component tests

Runner: **Vitest** in a **jsdom** environment, configured in `frontend/vitest.config.ts`
(kept separate from `vite.config.ts` so the app build never loads test config).
Components are driven through **React Testing Library** and
**`@testing-library/user-event`**, which dispatch real DOM events rather than calling
props directly.

```
frontend/tests/
  setup.ts                 unmounts React trees between tests
  support/
    browser-doubles.ts     BroadcastChannel and Web Locks stand-ins
    fake-api.ts            scripted fetch double; records every request
    tabs.ts                loads src/auth/session.ts as independent "tabs"
    render-with-auth.tsx    renders a component inside a stub auth context
    documents.ts           document fixtures, an XMLHttpRequest double, object-URL spy
  unit/                    the session client, authUpload, the upload queue, formatting
  components/              forms, panels, the document library
  e2e/                     Playwright only; excluded from Vitest
```

`tests/support/documents.ts` supplies an `XMLHttpRequest` double (jsdom has none with
upload-progress events) and an object-URL spy whose `leaked()` is asserted empty after
every preview path. It also has a `pdfResponse()` helper: a `Response` must be built from a
**string** body rather than a `Blob`, because jsdom's `Blob` has no `.stream()` and Node's
`Response` cannot read it.

Two details are worth knowing:

- **A module instance is a tab.** `src/auth/session.ts` deliberately keeps the access
  token and in-flight promises in module scope (D-014: never in Web Storage), so
  `vi.resetModules()` plus a dynamic import yields a second, independent "tab" in the same
  process. That is how cross-tab logout is tested without a browser.
- **No sleeps.** Responses that need to stay open are held with an explicit `deferred()`
  and released by the test. There are no timing-based assertions, so the suite is
  deterministic.

### What the regression tests pin down

These started as throwaway scripts during the Phase 2 review and are now permanent. Each
one corresponds to behaviour that was, or easily could be, wrong.

| # | Test | Why it exists |
|---|---|---|
| 1 | Cross-tab logout ends the other tab's session | D-019. Without it other tabs stay "logged in" for up to 15 minutes |
| 2 | The receiving tab makes no second `/auth/logout` call | A duplicate revocation is a wasted request and a race |
| 3 | Missing `BroadcastChannel` degrades to a no-op | Older Safari; logout must still work locally |
| 4 | A failed logout rejects but still clears local state | The UI must not claim a revocation that did not happen |
| 5 | Concurrent callers share one in-flight refresh | A second rotation looks like token theft to the server (D-014) |
| 6 | A failed refresh never clears a newer valid token | D-020. The old code assigned the result unconditionally |
| 7 | `authFetch` refreshes once and retries once on 401 | Bounded: no refresh loop, and a 401 after a good refresh is not a dead session |
| 8 | A refresh resolving after logout is discarded | D-020. A late success must not resurrect an abandoned session |
| 9 | `restoreSession()` de-duplicates concurrent callers | React StrictMode runs the mount effect twice; one rotation must be enough |
| 10 | Two parallel uploads share one refresh | D-028. A second rotation looks like token theft, and an XHR upload path must not become a second auth system |
| 11 | `authUpload` refreshes once and retries once on 401 | Same bound as `authFetch`: no loop |
| 12 | No upload percentage is invented | When `lengthComputable` is false the item is indeterminate, with no `aria-valuenow` |
| 13 | The upload queue never exceeds two concurrent requests | Repeated clicks must not start duplicate requests either |
| 14 | A failed file does not fail its batch | One request per file is the whole reason for that design |
| 15 | Non-retryable errors offer no retry | Re-sending an invalid PDF or a duplicate fails identically |
| 16 | Unmount aborts every in-flight upload | Otherwise XHR callbacks fire into a dead tree |
| 17 | Every preview path revokes its Blob URL | Closing, switching document and unmounting (including logout). A 50 MB PDF must not stay pinned |

Plus: tokens never reach `localStorage`, `sessionStorage` or `document.cookie`; the
refresh request carries the cookie and no `Authorization` header; and the client works
without the Web Locks API.

Component tests cover login validation (missing fields, malformed email, trimming,
server-error display, password clearing, the post-registration notice) and the logout
loading and error states, including the real `App` + `AuthProvider` wiring.

## Frontend end-to-end tests

Runner: **Playwright**, Chromium only (`frontend/playwright.config.ts`). Two projects: a
desktop one and a `mobile-chrome` one (Pixel 7) that runs only `mobile.spec.ts`.

Install the browser once per machine — it is a ~130 MB download that npm does not fetch
for you:

```bash
cd frontend && npx playwright install chromium
```

### Isolation

`tests/e2e/global-setup.ts` runs before any test and, on teardown, undoes everything:

1. Reads **only** the PostgreSQL settings out of `backend/.env`.
2. Drops and recreates `<POSTGRES_DB>_e2e`, then applies the Alembic migrations to it.
3. Creates a throwaway document storage directory under the OS temporary directory, named
   with the process id, and points the test backend's `DOCUMENT_STORAGE_ROOT` at it.
4. Starts `uvicorn` on port **8021** against that database, with a **freshly generated
   `JWT_SECRET_KEY`** for the run. The real secret from `backend/.env` is never used.
5. `vite preview` serves the production build on port **5174**, pointed at port 8021.
6. On teardown the backend is stopped, the `_e2e` database is dropped and the throwaway
   storage directory is removed.

The storage teardown is a recursive delete, so it is guarded: `assertThrowawayStorage()`
refuses any path that is not inside the OS temporary directory, and it runs both when the
directory is created and again before it is removed. A misconfigured `E2E_STORAGE_ROOT` can
therefore never point that delete at a developer's documents.

Ports 8021 and 5174 are not the development ports (8020, 5173), so a running
`npm run dev` or `uvicorn` is never used by accident. Override with `E2E_API_PORT` and
`E2E_WEB_PORT`.

**Development data is never touched.** The development database is connected to only to
issue `CREATE`/`DROP DATABASE` for the `_e2e` one; no table in it is read or written, and
uploads go to the throwaway storage directory, never to the configured
`DOCUMENT_STORAGE_ROOT`.

### Secrets in artifacts

Traces and screenshots are kept on failure only, under `frontend/test-results/`, which is
git-ignored. They are safe to keep because every test account is created in the test with a
generated address (`@example.com`, the IANA documentation domain) and a random per-call
password, and the signing secret exists only in the test process's environment. No real
credential can appear in a trace, a screenshot or a log.

### Scenarios

| Spec | Scenarios |
|---|---|
| `auth.spec.ts` | registration; duplicate address refused; login; invalid credentials (same message for wrong password and unknown address); session restored after reload; session shared with a new tab; logout; logged-out state has no account data and `/auth/me` is 401; tokens absent from Web Storage and the cookie is `HttpOnly`/`Lax`/path-scoped; empty-form validation; a logout the server never received is reported |
| `cross-tab.spec.ts` | logout in one real tab logs out a second real tab in the same context, with no second `/auth/logout`, and the revoked cookie does not come back on reload; logging in again does not disturb the other tab |
| `concurrent-refresh.spec.ts` | one page load performs exactly one refresh rotation; four reloads in a row keep the session; two tabs restoring simultaneously both end up signed in |
| `documents.spec.ts` | empty library; uploading a valid PDF (page count parsed by the real backend); multiple files in one selection; identical content refused; a file that only claims to be a PDF refused; a valid file in a mixed batch still succeeds; search; sorting; rename (persisted across a reload); preview response headers; no token in the preview URL; download with byte verification; delete with confirmation, and declining it; documents private to their owner (two real browser contexts); unauthenticated API access refused; per-file upload queue status; the library survives a reload. **The PDF.js viewer** (its own `describe`): a real page renders with non-blank canvas pixels; first page and the page count read from the file; next/previous; direct page entry; both page boundaries; zoom in/out and fit-to-width; rapid page changes settle on the right page with no error; closing mid-render leaves the app usable; logout while open removes the content; one authenticated request with no token in the URL; no request to any non-localhost host (worker served locally) |
| `mobile.spec.ts` | Pixel 7 viewport: fields and the submit button meet a 40 px touch target and do not overflow; the page does not scroll horizontally; register-and-log-in works; a validation error is in the viewport; the document library's upload control and all four card actions stay inside the viewport; search and sort stack vertically; the PDF viewer renders, its canvas and every toolbar control stay inside the viewport, and paging by tap works |

End-to-end PDFs come from a small hand-written generator in `tests/e2e/fixtures.ts` (no new
dependency), verified to produce files pypdf accepts with the expected page counts. The
viewer tests use the readable three-page fixture in `tests/acceptance/readable-pdf.ts`,
whose pages carry real text-drawing operators.

**How the viewer tests avoid the mistake that let the previous bug through.** The old
preview was asserted only on response headers and a `blob:` frame `src` — all of which are
equally true of a frame rendering nothing, which is exactly what Chrome did (see
[document-management.md](document-management.md#preview-rendering-in-chrome-measured-and-resolved)).
The replacements read the canvas back with `getImageData` and require a minimum fraction of
non-blank pixels, so a silently blank viewer now fails. Two further rules follow from
debugging these:

- **Never wait only for an absent element.** `expect(loadingIndicator).toHaveCount(0)` is
  satisfied *before* the viewer mounts, so on its own it races ahead of the modal. The
  helpers wait for a positive signal first (the page count), then for the indicator to go.
- **Wait for the state change to be reflected before measuring.** A re-render at a new
  scale can finish inside one frame, so the loading indicator may never appear; the zoom
  tests wait for the zoom readout to change, not for "not loading".

PDF.js is **mocked** in the Vitest component tests (`tests/support/pdfjs-mock.ts`) because
jsdom has neither a Web Worker nor a real canvas — running the real library there would
test jsdom's gaps. The mock defers the load and every render so the suite can hold a render
open and then unmount, log out, or navigate away, and assert that the document was
destroyed and the render cancelled: the leak-and-stale-paint bugs no screenshot would
catch. The **real** library runs in the Playwright tests, against a real canvas.

One pair of Vitest tests is the exception, and loads the genuine library on purpose:
`tests/unit/pdfjs-compat.test.ts` and `tests/unit/pdfjs-compat-control.test.ts`. They exist
because two real-Chrome preview failures (D-034, D-035) came from PDF.js calling TC39
*proposal* methods that bundled Chromium already has natively — so the Playwright suite can
*never* reproduce them, and the mocked component tests never load the library at all. The
lever that makes them work is that **Node 20.19 lacks all of those methods**, so the Vitest
runner already is a pre-140 engine. They parse and render a small hand-built PDF through the
real pipeline, using a recording stub for the 2D context rather than adding the native
`canvas` package: what is under test is that the pipeline *ran to completion* on such an
engine, not what the pixels looked like. Pixels stay Playwright's job. The control must be
its own file — core-js patches global prototypes and ES modules evaluate once per process,
so a file that has already loaded the polyfilled build would see the unpolyfilled one
succeed.

### Avoiding flakiness

`retries: 0` and `workers: 1`. A retry would hide exactly the kind of race these tests
exist to catch, and parallel workers would share one database and one backend. There are no
`waitForTimeout` calls: every wait is an assertion on observable state, which Playwright
retries until it holds or times out.

## Slow-motion acceptance run (manual)

`npm run test:acceptance` is a **separate, human-watched** run. It is not part of CI, and
`npm run test:e2e` is untouched by it and still finishes in well under a minute.

```bash
cd frontend
npm run test:acceptance                 # visible browser, slow motion, pauses for you
ACCEPTANCE_NO_PAUSE=1 npm run test:acceptance   # same assertions, no manual pause
```

It drives the whole 19-step Phase 3 workflow — register, log in/out/in, upload, metadata,
multi-upload, duplicate and invalid rejection, the upload queue, **the PDF viewer**,
download with byte verification, rename, search, sort, reload persistence, delete with
confirmation, cross-account isolation, and a phone-sized viewport — in a headed browser with
`slowMo`, observation delays, full video and trace, and numbered screenshots under
`acceptance-screenshots/`.

**Step 11 is the point of the run.** It asserts automatically that PDF.js parsed the file
and reports the right page count, that the canvas has a real backing store with non-blank
pixels, that next/previous, direct page entry and both boundaries work, and that zoom in,
zoom out and fit-to-width each re-render — then calls `page.pause()` and hands you the
browser to read the three pages yourself. There is no test timeout, so the inspection is
untimed. `ACCEPTANCE_NO_PAUSE=1` skips only the pause; every assertion still runs.

Configuration notes worth knowing before reading its output:

- **Isolation.** It reuses the e2e `globalSetup`, but every resource the two suites could
  contend for is separated. This was verified by running both at once and confirming each
  passes; each of these was a real failure found that way, not a precaution:

  | Resource | Separation | What went wrong without it |
  |---|---|---|
  | Backend / web ports | 8031 / 5184 vs 8021 / 5174 | — |
  | Database | `E2E_DB_SUFFIX=_acceptance` vs `_e2e` | `globalSetup` DROPs and recreates it, so one run deleted the other's data mid-test |
  | Document storage | suffix + process id in the path | test uploads mixed between runs |
  | Playwright artifacts | `outputDir: test-results/acceptance` | `outputDir` is emptied at start and holds live recordings; one run deleted the other's in-progress trace (`ENOENT ... recording.trace`) |
  | Build output | `dist-acceptance/` vs `dist/` | **the subtlest one**: `VITE_API_BASE_URL` is baked in at build time, so the second build overwrote the first run's API URL and its browser then talked to the wrong backend — "Can't reach the server" on every test. Separate ports cannot help, because the port is inside the artifact |
  | Checkpoint screenshots | `frontend/acceptance-screenshots/`, **outside** `test-results/` | emptying an `outputDir` clears the whole tree, and the standard suite's default `outputDir` *is* `test-results/` — so screenshots anywhere beneath it, nested or sibling, were deleted by a plain `npm run test:e2e`. Measured: 22 became 0 after a six-test run. They are meant to be reviewed after the run, so this is the one artifact kept out of `test-results/` entirely (D-032) |

  Development data is never touched: a non-empty suffix is always appended to the database
  name, and a malformed `E2E_DB_SUFFIX` is rejected outright rather than risking a name
  that collides with the development database.
- **Browser.** Bundled Chromium by default — the same browser CI uses. It used to prefer
  real Chrome because the old preview needed a browser PDF plugin; PDF.js needs none.
  `ACCEPTANCE_CHANNEL=chrome` still works and is worth using to exercise "Open in new tab",
  which does hand the file to the browser's own viewer.
- **The user agent is emulated.** `devices['Desktop Chrome']` sets a fixed
  `Windows NT 10.0; Win64; x64` UA string whatever the host OS is, so a run started from a
  Linux terminal reports a Windows UA. That is the test configuration's choice, not a
  property of the machine.
- **Byte counts are read from the `Content-Length` header**, not by reading the response
  body back through the debugging protocol. Reading the body back measures the harness
  rather than the application and can report figures that do not correspond to what the
  server sent.

### Waiting for a rendered page (read this before adding a viewer test)

**Never sample the preview canvas after waiting only for `preview-loading` to disappear,
or for the page-number input or a disabled button to change.** All three are satisfiable
*before* a render starts: the input is set synchronously from the typed text, the boundary
buttons are derived from the requested page, and "`preview-loading` has count 0" is as true
in the instant before the indicator mounts as it is once rendering has finished. A render
assigns `canvas.width`/`height`, which **clears the canvas**, so a check that lands in that
window reads an ink fraction of exactly `0` against a perfectly healthy viewer. That
produced an intermittent failure of the typed-page test — green in isolation, red in a full
run (D-032).

Wait on the positive signal instead:

```ts
await expect(dialog.getByTestId('preview-canvas')).toHaveAttribute('data-rendered-page', '3')
expect(await inkFraction(canvas)).toBeGreaterThan(0.001)
```

`data-rendered-page` is set only after that page's render task has resolved and is removed
again while a new render is in flight, so it cannot be satisfied early or report a stale
page. The `openViewer` helper already waits on it, so a test built on that helper starts
from a genuinely painted first page. Keep the `preview-loading` and `preview-error` checks
as corroboration — just never as the only gate before reading pixels.

**Second rule: let a page settle before submitting the next one.** The page-number box
mirrors the viewer's *committed* page — that is what keeps it current when the ‹ › buttons
or the keyboard move the page. So submitting a second value while the first is still
rendering races the mirror: the earlier `page` update lands after your new text and
repaints the field. This is not a bug in the clamping, and it is not something a user hits
(the field resolves as soon as the render commits), but a test that submits back-to-back
and then asserts on the field is asserting on a transient. Either wait for
`data-rendered-page` between submissions — what the boundary test now does — or, if the
test's whole point is to navigate faster than the viewer can keep up, assert on the
**canvas** end state rather than the field, as the rapid-navigation test does.

### Focus is claimed once, when the viewer opens

`DocumentPreview` moves focus to its Close button in a `useEffect` with an **empty**
dependency list, and nothing afterwards moves focus. That is deliberate and worth keeping.

The focus call used to live in the keyboard effect, which depends on the `viewer` object —
a new object on every render. So it re-ran on every render and re-focused Close each time,
taking focus away from whatever the user was using. Typing a page number was the visible
casualty: focus jumped to Close on each re-render, so Enter activated Close and **closed
the viewer instead of navigating**, on about one rapid-navigation sequence in three. It was
an accessibility fault as much as a flake — focus moving on its own mid-interaction.

If you add anything that focuses an element here, give it its own effect with the narrowest
possible dependencies, and never depend on `viewer`. The component test
"does not steal focus back from the page box when the viewer re-renders" pins this; it was
confirmed to fail against the old code, so it is a real guard rather than a passing
formality.

### Run the suites sequentially, on a machine that is not otherwise busy

The viewer tests are the heaviest here. Each registers an account (Argon2id by design),
uploads a real PDF (multipart, pypdf validation, checksum, disk write, commit), then starts
a PDF.js worker and rasterises pages — several times over for the navigation and zoom
cases. One takes about 7 s on its own; the block of eleven about 16 s.

`openViewer` allows 30 s for the uploaded document's card to appear and the block allows
90 s per test, which covers a slow round trip without hiding a hang. Those budgets are not
enough under heavy contention: measured on this project's machine, roughly 5 GB of
unrelated `mysqld` plus a desktop session took the 58-test suite from 46 s to 2.3 m, and
even the 90 s per-test budget was exceeded. The symptom is distinctive and easy to
misread — `element(s) not found` for a viewer locator, with the failure snapshot showing an
**empty library**. That means the upload had not landed yet; the viewer was never involved.

So: don't run `npm run test:e2e` and `npm run test:acceptance` at the same time (they are
isolated in ports, database, storage, build output and artifacts, but not in CPU or
memory), and treat `--repeat-each` over the viewer block as a load test rather than a
correctness check. When a viewer test fails, read the snapshot before suspecting the
viewer: a steady ink reading (~23 % on the readable fixture) across repeated single runs is
the quickest way to confirm rendering is fine.

## Limitations

- **No frontend coverage gate.** `@vitest/coverage-v8` is not installed and no threshold
  is enforced; coverage is judged by reading the tests.
- **Chromium only.** Firefox and WebKit are a `projects` entry plus another
  `npx playwright install`, deliberately not done yet.
- **`@testing-library/jest-dom` is not used.** Every recent version declares Node >= 22
  while this project targets Node 20.19+, so assertions use Vitest's `expect` with
  Testing Library queries (which throw when an element is missing) instead of its custom
  matchers.
- **The mobile checks are usability sanity checks, not visual regression.** No screenshot
  comparison is in place.
- **The end-to-end run needs the backend virtualenv** at `backend/.venv` and a reachable
  PostgreSQL. It is not runnable on a machine that has only the frontend.
- **No CI pipeline yet.** Every suite is run by hand; wiring them into CI is listed under
  "Later" in [roadmap.md](roadmap.md).
- **The viewer end-to-end tests are also load-sensitive.** Under heavy contention (~5 GB of
  unrelated `mysqld` plus a desktop session) the 58-test suite went from 46 s to 2.3 m and
  even a 90 s per-test budget was exceeded, with failures attributable to elapsed time
  rather than behaviour — see "Run the suites sequentially" above. A CI runner will need
  either a quiet executor or budgets of its own; the timeouts here are tuned for a
  developer machine, not a shared one.
- **Three oxlint warnings** (`react(set-state-in-effect)`) in `DocumentLibrary.tsx:110`,
  `DocumentPreview.tsx:62` and `usePdfViewer.ts:138`. The first two are the standard
  fetch-on-mount pattern. The third is the PDF viewer's load effect resetting its status,
  page and page-count state when the document being viewed changes: that state *is* a
  synchronisation with an external system (a PDF.js document and its worker), which is the
  case the rule's own help text exempts, and it cannot be derived during render because the
  values arrive from an async parse. `DocumentPreview.tsx:62` likewise mirrors the viewer's
  page into an editable text field, which has to survive being cleared mid-edit. Lint exits
  0 and none is suppressed, so a genuine future case is still visible.
- **Crash recovery is not tested**, because it is not implemented: there is no
  reconciliation job for orphaned files. The tests cover every failure the *process* can
  observe and compensate for, not a `SIGKILL` between the file write and the commit. See
  "Known limitations" in [document-management.md](document-management.md).
- **Rate limiting is untested because it does not exist** — see "Required before
  deployment" in [authentication.md](authentication.md).
