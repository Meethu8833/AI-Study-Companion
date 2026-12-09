# Decision Log

Short records of significant decisions. Add a new entry for each one. Don't rewrite
old entries; mark them superseded instead.

Format: **ID: Title** (date, status) · Context · Decision · Consequences

---

### D-001: Monorepo with `backend/` and `frontend/`
2026-09-30 · Accepted
- **Context**: One product, two apps, developed together.
- **Decision**: Single git repository at the project root with `backend/`, `frontend/`,
  `docs/`. The project has its own repository, separate from any parent directory's repo.
- **Consequences**: One place for docs and cross-cutting changes. Each app keeps its own
  dependency manifest.

### D-002: Only PostgreSQL is containerized for now
2026-09-30 · Accepted
- **Context**: Fast local iteration; deployment target not chosen yet.
- **Decision**: `docker-compose.yml` runs only PostgreSQL. Backend and frontend run on
  the host.
- **Consequences**: Simple reload/debug loop. Containerizing the apps is revisited
  before deployment.

### D-003: PostgreSQL 17, host port 5435, localhost-only
2026-09-30 · Accepted
- **Context**: Ports 5432–5434 were already in use on the development machine.
- **Decision**: `postgres:17-alpine`, published on `127.0.0.1:${POSTGRES_PORT:-5435}`.
- **Consequences**: No clash with other local databases; not reachable from the network.
  Change the port via `POSTGRES_PORT` in both env files.

### D-004: psycopg 3 as the PostgreSQL driver
2026-09-30 · Accepted
- **Decision**: `psycopg[binary]` with the `postgresql+psycopg` dialect instead of
  psycopg2.
- **Consequences**: Actively developed driver with native async support if needed later.

### D-005: Configuration via pydantic-settings
2026-09-30 · Accepted
- **Decision**: `app/core/config.py` `Settings(BaseSettings)` reads env vars, then
  `backend/.env`. DB credentials have no defaults. The DB URL is built with
  `sqlalchemy.URL.create` (safe escaping of special characters in passwords).
- **Consequences**: The app fails fast when misconfigured, and there are no secrets in
  code. Adds the `pydantic-settings` dependency (Pydantic's official settings package).

### D-006: Alembic reads the DB URL from Settings; empty baseline revision
2026-09-30 · Accepted
- **Decision**: `alembic.ini` has no `sqlalchemy.url`; `env.py` uses
  `get_settings().database_url`. An intentionally empty baseline revision
  (`a86ec448672e`) starts the history.
- **Consequences**: One source of truth for credentials. The migration pipeline is
  verified without inventing models.

### D-007: Constraint naming convention on `Base.metadata`
2026-09-30 · Accepted
- **Context**: Without a convention, PostgreSQL generates constraint names, which makes
  later Alembic alter/drop operations fragile.
- **Decision**: Standard SQLAlchemy naming convention (`pk_`, `fk_`, `uq_`, `ix_`, `ck_`)
  set before any table exists.
- **Consequences**: Predictable names in all future migrations. Changing it later would
  need a migration, so it was set now.

### D-008: Lazy engine creation
2026-09-30 · Accepted
- **Decision**: The engine and sessionmaker are created on first use (`lru_cache`), not
  at import.
- **Consequences**: Unit tests and tooling can import the app without a database.

### D-009: Integration tests are opt-in via a pytest marker
2026-09-30 · Accepted
- **Decision**: Tests needing external services are marked `integration` and excluded by
  default (`pytest -m integration` runs them).
- **Consequences**: `pytest` always works on a fresh clone. DB tests run explicitly.

### D-010: `httpx2` for the test client
2026-09-30 · Accepted
- **Context**: Starlette 1.7 deprecates `httpx` in `TestClient` and prefers `httpx2`.
- **Decision**: Depend on `httpx2` (test-only use).
- **Consequences**: No deprecation warnings; no code changes needed.

### D-011: Frontend scaffold: official Vite `react-ts` template + Tailwind v4 plugin
2026-09-30 · Accepted
- **Decision**: Scaffolded with `create-vite` (React 19, TypeScript, Vite 8, oxlint as
  the template's default linter). Tailwind CSS v4 through `@tailwindcss/vite` (no
  `tailwind.config.js` or PostCSS config needed).
- **Consequences**: Minimal config. Routing, state management and API client are
  deliberately not chosen yet.

### D-012: Phase 2 is authentication; documents move to Phase 3
2026-10-13 · Accepted
- **Context**: The roadmap bundled "decide auth" into a documents phase. Documents must be
  owned by users, so authentication has to exist first.
- **Decision**: Phase 2 delivers authentication only. Documents, retrieval, learning tools
  and web fallback move to Phases 3–6.
- **Consequences**: Later features can rely on `CurrentUser` from day one.

### D-013: Argon2id password hashing with `argon2-cffi`
2026-10-13 · Accepted
- **Decision**: `argon2-cffi` `PasswordHasher` with its default RFC 9106 parameters.
  Hashes are upgraded on login when the parameters change. Unknown-email logins run a
  dummy verification to equalize timing.
- **Consequences**: Memory-hard hashing via the reference implementation's maintained
  bindings. No passlib/pwdlib wrapper layer is needed for a single algorithm.

### D-014: JWT access tokens in memory, opaque rotating refresh tokens in an HttpOnly cookie
2026-10-13 · Accepted
- **Context**: Tokens must not be readable by injected scripts (no localStorage), and
  sessions must survive page reloads.
- **Decision**: 15-minute HS256 JWT access tokens (`PyJWT`) with `sub/type/iss/iat/exp/jti`,
  sent as `Authorization: Bearer` and kept in JS memory only. 7-day opaque refresh tokens
  (256-bit random) in an `HttpOnly; SameSite=Lax; Path=/api/v1/auth` cookie (`Secure`
  outside local development). Only their SHA-256 hash is stored, in `refresh_sessions`.
  Every refresh rotates the token, claimed with a conditional `UPDATE … WHERE revoked_at
  IS NULL`. Presenting a revoked token revokes the whole session family (reuse detection).
- **Consequences**: Stolen access tokens are only useful for ≤ 15 minutes, and stolen
  refresh tokens are detected on reuse. Access tokens can't be revoked before expiry.
  Parallel refreshes must be serialized by the client (see D-017).

### D-015: `email-validator` and normalized emails
2026-10-13 · Accepted
- **Decision**: Use Pydantic `EmailStr` (requires `email-validator`, no DNS lookups) for
  registration. Emails are stored trimmed and lower-cased; a `CHECK` constraint enforces
  this so the unique constraint can't be bypassed.
- **Consequences**: `Ada@Example.com` and `ada@example.com` are the same account.

### D-016: Cross-origin API calls with credentialed CORS and an Origin check
2026-10-13 · Accepted
- **Context**: D-001/D-002 run the frontend (5173) and API (8020) as separate origins. A
  Vite dev proxy would hide that in development but not in production.
- **Decision**: `CORSMiddleware` with `allow_credentials=True` for the explicit origins in
  `CORS_ORIGINS` (wildcards rejected at startup). Login, refresh and logout additionally
  require an `Origin` header from that list (CSRF defence).
- **Consequences**: The same setup works in development and production. Tools without a
  browser (curl, Swagger UI) must send an allowed `Origin` to use those three endpoints.

### D-017: Frontend auth state in React context, no new libraries
2026-10-13 · Accepted
- **Decision**: A framework-free `src/auth/session.ts` (in-memory token, de-duplicated
  refresh, `authFetch` with one retry) behind an `AuthProvider` context. Cross-tab refreshes
  are serialized with the Web Locks API. No router or state-management library.
- **Consequences**: No new frontend dependencies. Routing will be decided when there is
  more than one authenticated screen.

### D-018: Integration tests use a temporary, migrated test database
2026-10-13 · Accepted
- **Decision**: `pytest -m integration` creates `<POSTGRES_DB>_test`, migrates it with
  Alembic (via a connection passed through `config.attributes`), truncates between tests
  and drops it afterwards. Auth settings are forced to test values in `tests/conftest.py`.
- **Consequences**: The development database is never written by tests, and every run
  exercises the real migrations. The DB user needs `CREATEDB`.

### D-019: Cross-tab logout over BroadcastChannel, carrying no payload
2026-11-26 · Accepted
- **Context**: D-017 keeps the access token in each tab's memory. Logging out in one tab
  left other tabs believing they were authenticated until their token expired (≤ 15 min).
- **Decision**: `session.logout()` posts the bare string `"logout"` on a
  `BroadcastChannel` named `ai-study-companion:auth`. Receiving tabs clear their
  in-memory token and move to the unauthenticated state; they neither re-broadcast nor
  call `/auth/logout`, so there is no loop and no duplicate revocation. No token, user
  record or other sensitive value is ever placed on the channel, since any script on the
  origin can listen. Where `BroadcastChannel` is unavailable the listener is a no-op and
  behaviour falls back to expiry-based convergence. No new dependency.
- **Consequences**: Logout is immediate across a profile's tabs. It is not "log out
  everywhere": other devices and profiles still rely on refresh-token revocation.

### D-020: Refresh results are only applied when still current
2026-11-26 · Accepted
- **Context**: `refreshAccessToken()` stored its result unconditionally. A refresh that
  failed, or that resolved after a newer login, overwrote a valid access token with
  `null`, logging out a user who had a working session. Review also found that a second
  concurrent caller could start a redundant refresh, which rotates the cookie again and
  can trip the server's reuse detection (D-014).
- **Decision**: Concurrent callers join the in-flight refresh instead of starting their
  own. A result is written to the token only if it is non-null and if no logout occurred
  while the request was in flight, tracked with a monotonic session-epoch counter.
  Failures are still propagated to the caller, which drives the logged-out transition.
  Web Locks serialization and refresh-token rotation are unchanged; `authFetch` still
  refreshes at most once and retries at most once.
- **Consequences**: A lost race or a dropped response no longer destroys a valid session,
  and a late success cannot resurrect a session the user has logged out of. Reuse
  detection and family revocation are untouched.

### D-021: Vitest + jsdom + React Testing Library for frontend unit and component tests
2026-11-26 · Accepted
- **Context**: D-017 built the session client with no test runner, so its cross-tab,
  concurrency and restore behaviour was only ever checked with throwaway Node scripts
  (recorded as a known limitation). That behaviour is subtle — D-020 exists because a
  review found two real defects in it — and it must not regress silently.
- **Decision**: **Vitest** as the runner, because it reuses the Vite pipeline the app
  already builds with (no second transform config, no Babel) and understands the project's
  TypeScript and `verbatimModuleSyntax` settings as-is. **jsdom** supplies the DOM, and
  **React Testing Library** + **`@testing-library/user-event`** drive components through
  real DOM events. Test config lives in a separate `vitest.config.ts`, and `tests/` is a
  third TypeScript project (`tsconfig.test.json`) so `npm run build` type-checks it.
  `@testing-library/jest-dom` is deliberately **not** added: every recent version declares
  `node >= 22` while this project targets Node 20.19+, and Vitest's `expect` with Testing
  Library's throwing queries covers the same ground.
- **Consequences**: Four new dev dependencies, no new production dependency. Version
  choice is constrained by Node 20.19: Vitest 5 and jsdom 30+ require Node >= 22, so
  Vitest 4.1.12 and jsdom 29.1.1 are pinned. Those pins must be revisited when the project
  moves to Node 22.

### D-022: Playwright (Chromium) for end-to-end tests, on an isolated database
2026-11-26 · Accepted
- **Context**: The parts of authentication most likely to break are the ones jsdom cannot
  model: a real `HttpOnly` cookie, a real `BroadcastChannel` between two real tabs, and
  the rotating-refresh handshake against the real backend.
- **Decision**: **Playwright**, Chromium only for now. `globalSetup` creates and migrates
  a throwaway `<POSTGRES_DB>_e2e` database, starts a backend on port 8021 with a
  **per-run generated `JWT_SECRET_KEY`**, and serves the production build on port 5174;
  teardown drops the database. The real signing secret is never used and the development
  database is only ever connected to in order to `CREATE`/`DROP` the `_e2e` one. Ports
  differ from the development ones so a running dev server is never used by accident.
  `retries: 0` and `workers: 1`: a retry would mask the races these tests exist to catch,
  and parallel workers would share one database.
- **Consequences**: Real-browser coverage of the flows that matter, including cross-tab
  logout. The run needs PostgreSQL, `backend/.env` and a one-off
  `npx playwright install chromium` (~130 MB), so it is a local/CI step rather than
  something every contributor runs constantly. Firefox and WebKit remain unexercised.

### D-023: The failed-logout warning is owned by `AuthProvider`, not the account panel
2026-11-26 · Accepted
- **Context**: Writing the tests for D-019/D-020 exposed a real defect. `session.logout()`
  clears the local session even when the server request fails, which moves the app to
  `unauthenticated` and unmounts `AccountPanel`. The panel set its warning in its own
  `catch`, guarded by a `mounted` ref — but by then it had already unmounted, so the guard
  suppressed the message and a failed logout looked exactly like a successful one. The
  behaviour documented in `authentication.md` ("the UI never reports a server-side
  revocation that didn't happen") was not actually delivered.
- **Decision**: `AuthProvider` catches the failure, stores `logoutWarning` on the auth
  context and rethrows; `AuthScreen` — the view that replaces the panel — renders it, and
  it is cleared on the next login. `AccountPanel` keeps a local error for the case where
  it stays mounted. The session client, the state machine and the logout flow itself are
  unchanged.
- **Consequences**: The warning survives the view switch that caused it. Covered by a
  component test against the real `App` + `AuthProvider` and by a Playwright test that
  aborts the `/auth/logout` request and then proves the server session really did survive.

### D-024: pypdf (BSD) for PDF validation, not PyMuPDF (AGPL)
2026-11-26 · Accepted
- **Context**: Phase 3 must verify that an upload really is a parseable, unencrypted PDF
  and read its page count. PyMuPDF was proposed as the parser.
- **Decision**: Use **pypdf 7.1.1** (BSD-3-Clause, pure Python, `requires_python >=3.10`).
  PyMuPDF is rejected for now: its PyPI metadata declares *"Dual Licensed - GNU AFFERO
  GPL 3.0 or Artifex Commercial License"*, and AGPL-3.0 is network copyleft — serving users
  from a backend that links it triggers source-disclosure obligations for the combined work,
  or requires a paid Artifex licence. That is too significant a commitment to make
  implicitly, and pypdf covers everything this phase needs (signature and structure
  validation, `is_encrypted`, page count) with no native build.
- **Consequences**: One new production dependency, permissively licensed, usable on the
  project's Python 3.10.12. pypdf also generates valid PDFs, so test fixtures need no
  further dependency and no binary file is committed. PyMuPDF's real advantages (fast text
  extraction, rendering) are Phase 4 concerns; if Phase 4 wants them, the AGPL/commercial
  question must be settled explicitly then, not assumed settled now.

### D-025: An ASGI middleware bounds the request body, because Starlette's parser does not
2026-11-26 · Accepted
- **Context**: Uploads are limited to 50 MiB. The obvious place to enforce that is the
  endpoint — but Starlette's `MultiPartParser` has **no per-file size limit at all** (no
  `max_file_size` attribute or constructor argument; `max_part_size` bounds non-file fields,
  and `spool_max_size` is only the memory-to-disk rollover point). The parser runs when the
  endpoint awaits `UploadFile`, so endpoint validation happens *after* an unbounded amount
  has already been written to the temporary directory. `Content-Length` cannot be trusted
  either: it is client-supplied and absent on chunked requests.
- **Decision**: `BodySizeLimitMiddleware` (`app/api/body_limit.py`) wraps `receive()` and
  counts bytes as they arrive, aborting with `413` the moment the limit is passed; an
  honestly-oversized `Content-Length` is refused without reading the body. It is applied to
  **every** request, not a list of upload paths, and it is added **before** the CORS
  middleware so CORS ends up outermost and a browser can read the 413. A second limit is
  enforced while the file is streamed to its temporary copy, which is what produces the
  user-facing "larger than the 50 MB limit" message.
- **Consequences**: An unauthenticated client cannot make the server spool anything to
  disk — the limit runs before the `CurrentUser` dependency. A test pins the Starlette
  assumption, so if a future version gains a real per-file cap the middleware can be
  reconsidered. A reverse-proxy body limit is still required before deployment, so the
  rejection happens at the edge; it is recorded in `document-management.md`.

### D-026: Files are written before their database row, and compensated on failure
2026-11-26 · Accepted
- **Context**: A document is a row in PostgreSQL plus bytes on a filesystem. There is no
  two-phase commit between them, so no ordering is atomic and every ordering leaves a
  window in which a crash produces an inconsistency.
- **Decision**: **Upload** stores the file first, then inserts and commits the row; a
  failure after the file exists (including losing the duplicate-checksum race) deletes that
  file in compensation, so a failed upload leaves nothing behind. Compensation first
  **confirms the row is really absent**, by looking it up on its unique `storage_key`: a
  failed `commit()` does not prove a rollback, because a connection lost while the server
  was committing raises an exception over a transaction that did commit. If the row exists,
  or the outcome cannot be determined (the session is unusable), the bytes are **kept** —
  deleting them would create exactly the row-without-bytes state this ordering exists to
  avoid. A failed cleanup is logged with the storage key so the orphan can be reconciled. **Delete** commits the row
  removal first, then removes the file; a storage failure afterwards is reported as
  `storage_deleted: false` rather than raised, because the document is already gone from the
  user's library and an error would misreport a deletion that did succeed. Duplicate
  detection relies on the `uq_documents_user_id_checksum` constraint, not on the pre-check,
  so concurrent identical uploads resolve to exactly one row and one file.
- **Consequences**: The only inconsistency a crash can produce is an **orphaned file** —
  bytes no row references. That is unreachable (every read path starts from a row) and costs
  only disk. The reverse ordering would instead produce a row pointing at missing bytes,
  which the user sees as a broken document. Choosing to keep the bytes whenever the
  transaction's outcome is ambiguous makes an orphan **more** likely than a strict
  delete-on-any-error would, which is the intended trade: an orphan is invisible and
  costs disk, a missing file breaks a document the user can see. Phase 3 ships **no
  reconciliation job**, so orphans accumulate until the sweep described in
  `document-management.md` is built; that is a recorded pre-deployment requirement.

### D-027: `documents.user_id` is `ON DELETE RESTRICT`, not `CASCADE`
2026-11-26 · Accepted
- **Context**: `refresh_sessions.user_id` cascades (D-014), and cascading is the usual
  default for rows owned by a user.
- **Decision**: `documents.user_id` uses `ON DELETE RESTRICT`.
- **Consequences**: `DELETE FROM users` fails while that user has documents. That is the
  point: a cascade would drop the rows and leave their files on disk with nothing left in
  the database to identify them — an unbounded, unidentifiable leak. Account deletion must
  therefore go through a service that removes the stored files first. No such feature exists
  yet; when it is added it must delete documents (and their files) before the user row.

### D-028: Upload progress uses XMLHttpRequest through the existing session client
2026-11-26 · Accepted
- **Context**: The frontend shows per-file upload progress, and `fetch` cannot report it.
  The obvious implementation — an `XMLHttpRequest` that fetches its own token — would create
  a second authentication system alongside `src/auth/session.ts`.
- **Decision**: Add `authUpload` **inside** `src/auth/session.ts`. It uses XHR for progress
  but shares that module's in-memory access token, its de-duplicated `refreshAccessToken()`
  and its `endSession()`, and mirrors `authFetch`'s contract (at most one refresh, at most
  one retry on 401, never a loop). Progress comes from real `upload.progress` events; when
  `lengthComputable` is false the item is marked indeterminate and **no percentage is
  invented**.
- **Consequences**: No second token store and no second refresh path, so parallel uploads
  cannot each rotate the refresh cookie — which the server would treat as token theft and
  answer by revoking the whole family (D-014). Tests assert that two parallel uploads share
  exactly one refresh and that no token reaches Web Storage. The queue runs at most two
  uploads at once, one file per request, so one bad file never fails a batch.

### D-029: PDF.js (`pdfjs-dist`, pinned 5.5.207) replaces the sandboxed `<iframe>` preview
2026-11-27 · Accepted
- **Context**: The Phase 3 preview embedded the PDF as `<iframe sandbox="" src={blobUrl}>`
  and relied on the browser's built-in viewer. Measured in Google Chrome, the frame
  rendered **"This page has been blocked by Chrome"** and painted nothing. A controlled A/B
  in the same browser isolated the cause: `sandbox=""` puts the document in an opaque
  origin, and Chrome refuses to start its PDF viewer there. MDN documents this directly —
  "The sandbox attribute can prevent the built-in PDF viewer from loading". The automated
  suite could not catch it: it asserted only that `src` was a `blob:` URL, which is true of
  a blank frame, and bundled Chromium ships no PDF plugin at all.
- **Options**: (a) drop `sandbox` — fixes rendering by granting an untrusted document our
  own origin, the opposite of the intent; (b) make the preview download-only — a
  regression; (c) render the PDF ourselves.
- **Decision**: (c). Render with PDF.js. `pdfjs-dist` is pinned to the **exact** version
  `5.5.207`, chosen under three simultaneous constraints:
  - **Node 20.19.4** (this project's toolchain, not to be upgraded for this task).
    `pdfjs-dist` 6.x requires `node >=22.13.0`, so the whole 6.x line is unusable here.
    5.5.207 declares `node >=20.19.0`, which this toolchain satisfies — and 5.4.x and
    below declare `>=20.16.0`, so several candidates existed.
  - **Security advisories.** GHSA-wgrm-67xf-hhpq (arbitrary JS execution) is fixed in
    **4.2.67**, so anything older is excluded. GHSA-hq66-cqwq-w95j (arbitrary JS execution
    with `enableScripting`) affects **5.6.83 → 6.2.108**, and the fix is only in 6.x, which
    Node 20 cannot run. 5.5.207 is the newest release that is above the first fix and
    **below** the second advisory's introduced version.
  - **Licence.** Apache-2.0, compatible with this project and with no copyleft obligation
    (the same test D-024 applied when rejecting AGPL PyMuPDF).
  Four packages are added in total, and `npm audit` attributes **no** advisory to any of
  them. Direct integration, not `react-pdf`: the wrapper would add a dependency and a
  component API on top of ~200 lines of lifecycle code we need to own anyway for render
  cancellation and teardown.
- **Consequences**: We now run a JavaScript PDF parser **in our own origin** on untrusted
  input, in place of the browser's process-isolated viewer. That is a real trade-off, not a
  free win, and it is mitigated rather than eliminated — see D-030. The library is loaded
  by dynamic `import()`, so it is a separate chunk (~399 kB) fetched only when a preview is
  opened; the main bundle stays at ~264 kB instead of growing to ~663 kB. The worker is
  emitted as a local asset via `?url` and served from our own origin: a CDN would put a
  third party in the execution path of the code that parses users' documents and would leak
  that a document was opened. Rendering no longer depends on a browser PDF plugin, so the
  acceptance run no longer needs real Chrome and `navigator.pdfViewerEnabled` is irrelevant
  to it.

### D-030: The viewer renders page canvases only — no annotation, scripting or XFA layer
2026-11-27 · Accepted
- **Context**: D-029 moves PDF parsing into our origin, where a malicious PDF has more to
  gain. PDF.js ships a full viewer under `pdfjs-dist/web/` that would have been the quickest
  route to a feature-complete UI.
- **Decision**: Import **only** the `pdfjs-dist` API entry point, never `pdfjs-dist/web/`,
  and confine every call to `src/documents/pdfjs.ts`. Concretely:
  - **No scripting sandbox exists in the bundle.** `enableScripting` is not a `getDocument`
    option. Verified against the installed 5.5.207 build: every use of it in `pdf.mjs` is
    inside the **annotation layer** (`AnnotationElement`/`AnnotationLayer`, gating
    `hasJSActions` handlers) and it is read from that layer's own parameters — so it is
    unreachable here, because every render passes `AnnotationMode.DISABLE` and no annotation
    layer is ever constructed. The interpreter itself lives in the separate
    `pdf.sandbox.mjs` shipped with the stock viewer under `pdfjs-dist/web/`; we import
    neither, and `pdf.mjs` contains **no** reference to `pdf.sandbox` (grep: 0 hits), so
    embedded PDF JavaScript has nothing to execute it. Two independent reasons rather than
    one flag, which is why GHSA-hq66-cqwq-w95j does not describe this integration — we still
    avoid its version range anyway (D-029), because defence in depth should not rest on one
    argument.
  - `annotationMode: AnnotationMode.DISABLE` on every render, read from the library's own
    enum rather than hardcoded so an upstream renumbering cannot silently re-enable it. No
    link rectangles, widgets, form fields or embedded attachments are drawn or wired up, so
    a `/JavaScript`, `/Launch` or `/URI` action has no element to be attached to and no
    embedded link can be opened automatically.
  - `isEvalSupported: false`, removing `Function(...)` compilation of attacker-controlled
    font and colour-space programs. This is what lets a strict `script-src` without
    `unsafe-eval` hold.
  - `enableXfa: false`, excluding a second XML parser and form scripting model we never use.
  - `docBaseUrl: undefined`, so a relative reference inside a PDF cannot resolve against
    our origin.
  Bytes are fetched with `authFetch` and passed to `getDocument({ data })` as an
  `ArrayBuffer`; PDF.js is never given a URL, so no token is ever placed in one and no
  `blob:` URL is created for inline rendering.
- **Consequences**: **PDF.js does not sanitise anything, and none of the above makes a
  malicious PDF harmless** — it is still a parser in JavaScript being fed hostile input, and
  a bug in it is not something this application can mitigate. Server-side malware scanning
  and parser isolation stay recorded as pre-deployment requirements. What is given up is
  in-viewer links and form filling, neither of which Phase 3 offers. Text selection and
  citation highlighting are deliberately left for the RAG phase: they need a text layer,
  which is additive to this design (`usePdfViewer` already owns page and scale state) and
  must be built with the same no-raw-HTML rule.

### D-031: A download is named after the document title, in one shared helper
2026-11-28 · Accepted
- **Context**: Manual acceptance testing of the PDF.js viewer reported a download that
  transferred the right bytes under a UUID-style filename with no extension. Investigating
  it turned up three separate problems rather than one:
  1. **Both download buttons named the file from `original_filename`.** That column is
     fixed at upload and deliberately never changes on rename (renaming is a single-column
     update, so `storage_key` and the filename stay independent). A renamed document
     therefore kept downloading under its old name — a real, reproducible defect, and the
     one with user-visible consequences.
  2. **`Content-Disposition` used `original_filename` too**, so a `curl` or scripted
     download disagreed with the UI about a renamed document's name.
  3. **`Content-Disposition` was not in the CORS `expose_headers` list**, so a browser
     could never read the header the API was taking care to construct.

  On the reported symptom specifically: measured in Chromium, an anchor download cannot
  produce a *bare* UUID, because Chromium appends an extension derived from the Blob's MIME
  type — `download=""` on an `application/pdf` Blob yields `<uuid>.pdf`, and a title with
  no extension yields `<title>.pdf`. A bare, extensionless UUID was reproducible only from
  an `application/octet-stream` Blob with an empty `download`, or from handing a `blob:`
  URL to Chrome's own PDF viewer, which derives its save name from the URL's last path
  segment. The application's own buttons cannot reach either state today (the API always
  sends `application/pdf` and `fetchDocumentBlob` coerces the Blob type), so the exact
  reported filename is **not fully explained by code on the download path**; it is
  consistent with the "Open in new tab" button, which hands the viewer a bare `blob:` URL.
  That button is unchanged here.
- **Decision**: Derive the download filename from the **title**, in one helper per side:
  `frontend/src/documents/download.ts` (`downloadFilenameFor`, plus `triggerBlobDownload`,
  which both buttons now call) and `backend/app/services/download_filename.py`
  (`download_filename`, used to build `Content-Disposition`). Both strip one trailing
  `.pdf` before appending exactly one, replace path separators, Windows-illegal characters
  and control characters, collapse whitespace, drop a trailing dot or space, escape Windows
  reserved device names, truncate to 255 **UTF-8 bytes** without splitting a character, and
  fall back to `document.pdf` rather than ever yielding an empty name — an empty
  `download` attribute is what makes a browser invent a UUID. Unicode is preserved, not
  transliterated. `Content-Disposition` was additionally exposed via CORS.
- **Consequences**: The sanitising logic is duplicated across the two languages. That is
  deliberate: the frontend cannot reuse the header, because its download button must fetch
  the bytes with an `Authorization` header and hand them over as an object URL, so the
  browser never sees a `Content-Disposition` on that path. The two test suites assert the
  same table of cases to keep them from drifting. Fixing the header also exposed a latent
  500: the ASCII fallback was built with `str.isalnum()`, which is true for "Ω" and "പ", so
  a non-ASCII title put a non-latin-1 byte in a header and Starlette raised
  `UnicodeEncodeError` — any document with a non-ASCII title failed to download at all.
  It is now covered by a parametrised regression test. One E2E assertion is deliberately
  loose: Chrome applies its own hardening on top of ours and rewrote a leading `..`, so
  that test asserts the browser-observable guarantees (no separator, one `.pdf`, no
  traversal) rather than an exact string.

### D-032: The viewer publishes the page it has painted, and viewer tests wait on it
2026-11-28 · Accepted
- **Context**: Verifying the PDF.js viewer (D-029/D-030) turned up **two** intermittent
  end-to-end failures, both green when run alone and red inside a full run. The project
  runs Playwright with `retries: 0` precisely so flakes are not papered over, so both were
  investigated rather than re-run. The readable fixture was ruled out first: every page
  draws the same panel, heading, giant numeral and footer, so no page is sparser than
  another.

  1. **`navigates directly to a typed page number` read an ink fraction of exactly `0`.**
     It waited on three signals that are all satisfiable *before a render begins*: the page
     box (set synchronously from the typed text, not from the viewer), `preview-next` being
     disabled (derived from the requested page, also synchronous), and `preview-loading`
     having count 0 — as true in the instant before the indicator mounts as after it goes.
     Between claiming a render and resolving it, `renderPage` assigns `canvas.width`, and
     assigning either dimension **clears the canvas**. The test sampled that window.
  2. **`clamps navigation at the document boundaries` saw the box snap back to `3`** where
     `1` was expected. The page box mirrors the viewer's *committed* page, which is what
     makes the ‹ › buttons and the keyboard keep it current. Submitting a second value
     while the first page's render is still in flight races that mirror: the older `page`
     update lands after the new text and repaints the field.
- **Decision**: Two changes, one to the application and one to the tests.
  - `usePdfViewer` tracks **`renderedPage`**: reset to `0` the moment a render is claimed,
    set to the page number only after that render's `RenderTask.promise` resolves *and* it
    still owns the canvas (the existing `renderSeq` check). `DocumentPreview` publishes it
    as **`data-rendered-page`** on the canvas, omitted while nothing is painted. This is
    derived state, not a test-only hook: "which page is on screen" is what a future text
    layer or citation highlight must key off too.
  - `submitPageInput` reads the text from the **event target** rather than from state, so a
    `change` and `keydown` delivered in one tick cannot act on the previous render's copy.
  - Viewer tests wait for `data-rendered-page` before sampling pixels, and the two tests
    above no longer assert a mirrored field at a moment when the mirror is legitimately
    mid-flight: the boundary test lets each clamp paint before submitting the next, and the
    rapid-navigation test asserts the **canvas** end state (the box is checked by the tests
    that navigate at human speed). `openViewer` waits on the attribute, so every viewer
    test inherits the fix.
- **Rejected**: suppressing the mirror for the value a submission had just asked for, via a
  latch. It fixed the boundary sequence and made the field's contents depend on render
  timing, which destabilised rapid navigation instead — traded one flake for another. The
  committed page stays the single source of truth for the field.
- **Also fixed, found by the same verification**: the acceptance run's checkpoint
  screenshots were being deleted by the standard suite. Playwright empties a config's
  `outputDir` at the start of a run and the standard config leaves it at the default
  `test-results/`, which clears that **whole tree** — so both the original
  `test-results/acceptance-screenshots/` and a nested
  `test-results/acceptance/screenshots/` were destroyed by any `npm run test:e2e`, even one
  started later for something unrelated. Measured: 22 screenshots became 0 after a six-test
  run. They now live in `frontend/acceptance-screenshots/`, outside `test-results/`, which
  is the only placement no Playwright config cleans; videos and traces stay under
  `test-results/acceptance/`. Verified by regenerating them and then running the full
  58-test suite: 22 still present. This completes the suite-isolation requirement — ports,
  database, storage directory, build output and artifacts are now all separated.
- **Third finding, and the limit of what was fixed**: the viewer tests are the heaviest in
  the suite — each registers an account (Argon2id), uploads a real PDF (multipart, pypdf
  validation, checksum, disk write, commit), then starts a PDF.js worker and rasterises
  pages, several times over for the navigation and zoom cases. One takes ~7 s alone and the
  block of eleven ~16 s. On a contended machine that stretches past the default budgets and
  they fail on *elapsed time with an empty library* — "element(s) not found" against the
  page box, the snapshot showing no document card, i.e. the upload had not landed yet and
  the viewer was never involved. `openViewer` now allows 30 s for the card to appear and the
  block allows 90 s per test, which is the honest fix for a slow round trip; nothing outside
  this block is affected, so the standard suite stays fast. What that does **not** fix is
  heavy contention: with ~5 GB of unrelated `mysqld` and a desktop session running, the
  58-test suite went from 46 s to 2.3 m and even 90 s was exceeded. Run the suites
  sequentially on a machine that is not otherwise loaded — `--repeat-each` over the viewer
  block, or an acceptance run started alongside `npm run test:e2e`, is enough to trigger it.
  The viewer itself was never implicated: repeated sampling of the canvas after a typed-page
  navigation gives a steady 23.24 % ink over 10 consecutive runs.
- **Consequences**: One extra piece of state and one DOM attribute; rendering behaviour is
  unchanged. Neither failure was something a user would see — the blank canvas is one frame
  of a resize, and the box resolves as soon as the render commits — but both were real
  defects in the *evidence* the suite produced, which is worse: they made a blank canvas and
  a painted one indistinguishable to the check that existed to tell them apart.
- **Root-caused and fixed: initial focus was being re-claimed on every render.**
  `survives rapid page changes` stayed intermittent after the two fixes above (58/58,
  57/58, 58/58 across three full-suite runs), always failing with `element(s) not found`
  for the canvas while the snapshot showed the upload had succeeded and the document was
  listed — i.e. the **modal was gone**, not blank. Instrumenting focus found the cause, and
  it is an application bug rather than a test one:

  `closeButton.current?.focus()` sat inside the keyboard effect, whose dependency list is
  `[onClose, viewer]`. `viewer` is the object `usePdfViewer` returns, which is **new on
  every render** — so the effect re-ran on every render and re-focused the Close button
  each time, **taking focus away from whatever the user was using**. Measured in Chromium:
  focus was on Close after *every* keystroke-driven re-render of the page box. Pressing
  Enter then activated the focused Close button, which **closed the viewer instead of
  navigating**; that happened on roughly one rapid-navigation sequence in three.

  This was never only a test problem. A user typing a page number had focus pulled to Close
  on each re-render, so Enter dismissed the viewer — and for a keyboard or screen-reader
  user, focus moving on its own mid-interaction is a genuine accessibility fault.

  Fix: initial focus moves to its own `useEffect` with an **empty** dependency list, so
  opening the modal claims focus once and nothing afterwards moves it. The keyboard effect
  keeps its `viewer` dependency (it needs current handlers) but no longer touches focus. A
  component test pins the invariant and was confirmed to fail against the old code (the bug
  was deliberately re-introduced to check the test is a real guard, not a passing
  formality).

  Confirmed: focus instrumentation in Chromium shows focus staying in the page box across
  the whole rapid-navigation burst, 8/8 runs, with the modal never closing. Full suite
  **58/58 four times running**, against a measured ~1-in-3 failure rate before the fix.
  The same `fill` + `Enter` pattern appears in the acceptance spec, so this also explains
  that run's earlier intermittent failure.

### D-033: The upload queue's state updater is pure; requests are started from an effect

**Context.** In the dev app one selected PDF produced two upload requests: Chrome showed
`documents` 201 followed by `documents` 409, both initiated from `session.ts:253`
(`request.send(options.body)` in `sendUpload`). The document landed in the library, but the
queue item showed the 409 text ("You have already uploaded this file"), so a successful
upload was reported to the user as a failure.

**Root cause.** `useUploadQueue`'s `pump` chose which items to start *and* started them
from inside a `setItems` updater:

```ts
setItems((current) => {
  const starting = current.filter((i) => i.status === 'queued').slice(0, slots)
  queueMicrotask(() => { for (const item of starting) void runOne(item) })  // side effect
  return current.map(...)                                                   // pure part
})
```

React may call a state updater more than once for a single update, and development
StrictMode double-invokes it deliberately to surface exactly this kind of impurity. Both
invocations scheduled the microtask, so `runOne` ran twice for the same item and
`authUpload` sent two XHRs. The first won (201), the second hit the backend's checksum
duplicate check (409), and the second response was the one written to the item.

The `pumping` ref did not help: it is cleared synchronously after `setItems` returns, while
React's second invocation of the updater happens within that same call. Neither did
"an item leaves `queued` before its request starts" — both invocations saw the same
pre-update `current`.

This was a real bug, not a StrictMode artifact. The double invocation made it reproduce
every time in development, but any extra updater invocation in production would do the
same, and the existing tests missed it only because they all render without StrictMode.

**Decision.**

- The `setItems` updater in `pump` is **pure**: it only moves items from `queued` to
  `uploading`, which still prevents two rapid clicks from claiming the same slot.
- Requests are started from a `useEffect` that scans for `uploading` items, guarded by a
  `started` ref of item ids. The ref is the single source of truth for "a request exists
  for this item", so re-running the effect — a second render pass, a StrictMode remount,
  an unrelated state change — cannot send a second request.
- `retry(id)` deletes the id from `started`, so a deliberate retry still sends one request.
- The unmount cleanup clears `started` along with aborting the controllers, so the items a
  StrictMode remount leaves in `uploading` are sent exactly once afterwards.

**Rejected alternatives.** Disabling StrictMode would hide the defect and give up its
other checks. De-duplicating by file checksum on the client, or treating a 409 as success,
would weaken real duplicate detection — the backend's 409 must keep meaning what it says.

**Consequences.** Concurrency, partial-batch success, progress, cancel and retry behaviour
are unchanged; only where the request is launched moved. `tests/unit/upload-queue.test.tsx`
keeps the non-StrictMode behavioural coverage, and a new
`tests/unit/upload-queue-strict-mode.test.tsx` renders the queue inside `<StrictMode>` and
pins one request per file, one per file across a multi-file selection, one more for a
deliberate retry, and a 201 reported as `done`. All four were confirmed to fail against the
old code (1 request became 2, 2 became 4) before the fix. Frontend suite: 219 tests passing.

**Note for future queues.** A `setItems`/`setState` updater must stay a pure function of
the previous state. Anything that sends a request, starts a timer or touches a ref belongs
in an effect or an event handler, never in an updater.

### D-034: The PDF.js **worker** is the `legacy/` build, for browsers without `Uint8Array.prototype.toHex`
2026-12-09 · Accepted
- **Context**: Manual testing of the viewer in real Google Chrome failed every preview with
  `n.toHex is not a function`; no page ever rendered. The cause is a baseline-JavaScript
  gap, not our code. The `pdfjs-dist/build` worker's `fingerprints` getter ends with
  `[hashOriginal.toHex(), hashModified?.toHex() ?? null]`, and `Uint8Array.prototype.toHex`
  is a 2025 TC39 proposal method (ECMAScript 2027, MDN "Baseline 2025 / Newly available"):
  **Chrome 140**, Firefox 133, Safari 18.2, Node 25. The worker's `GetDoc` handler awaits
  `fingerprints` **unconditionally** on every `getDocument()` call
  (`Promise.all([... "numPages"), ... "fingerprints")])`), before any page is rendered, so
  on any engine below those versions the whole preview is dead rather than degraded.
  Neither existing suite could catch it: the jsdom component tests mock
  `src/documents/pdfjs.ts` wholesale (no Web Worker, no 2D canvas in jsdom), and the
  Playwright tests drive bundled Chromium, which ships `toHex` natively — the failure only
  reproduces on an engine the test runners do not have. This is the second defect in this
  feature visible only in real Chrome (D-029 was the first).
- **Options**: (a) hand-write a `toHex` polyfill and install it before loading PDF.js —
  smallest diff, but it means shipping our own implementation of a spec method into the
  global prototype, where a subtle difference (zero-padding, detached buffers) silently
  corrupts document fingerprints, and it would have to be injected into the worker scope as
  well as the main thread; (b) add `core-js` as a dependency and import the single
  polyfill — a new direct dependency plus build wiring, to obtain exactly what `pdfjs-dist`
  already ships; (c) upgrade `pdfjs-dist` — the version is pinned by three simultaneous
  constraints under D-029 (Node 20.19.4, two security advisories, licence) and newer lines
  do not drop the `toHex` call anyway; (d) use the `legacy/` build, which upstream publishes
  for exactly this purpose.
- **Decision**: (d), applied to the **worker only** — one line in
  `src/documents/pdfjs.ts`:
  `import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'`.
  - It is the **same 5.5.207 worker**, built with core-js polyfills inlined; its
    `apiVersion` still reads `5.5.207`, so PDF.js's API/worker version check keeps passing
    and no `pdfjs-dist` version, dependency or security property changes.
  - Verified empirically against the installed copy *and* against the built
    `dist/` asset, with the native methods deleted to stand in for a pre-140 engine: the
    legacy worker leaves `Uint8Array.prototype.toHex` a `function`, the modern one leaves
    it `undefined`.
  - **The D-030 posture is intact.** core-js adds two `Function(...)` sites and both are
    unreachable in a browser worker — one is a `require` shim behind core-js's `IS_NODE`,
    the other a `globalThis` fallback short-circuited by `globalThis` itself. Measured by
    proxying `Function` while loading the shipped asset: **zero** dynamic-code calls, the
    same as the modern worker. `isEvalSupported: false` and a `script-src` without
    `unsafe-eval` still hold. `AnnotationMode.DISABLE`, `enableXfa: false`,
    `docBaseUrl: undefined`, authenticated-bytes-not-URL and lazy `import()` are untouched.
  - **The main thread stays on the modern build.** Its only two uses of these proposal
    methods are unreachable here: `toBase64()` in `createFontFaceRule()` is the fallback
    for engines lacking the Font Loading API (which Chrome has), and the
    `fromBase64`/`toBase64` pair lives in the signature-editor statics, which this viewer
    never constructs. Swapping it too would enlarge the lazy chunk for no behaviour change.
- **Consequences**: The worker asset grows from ~1,239 kB to ~1,293 kB (+54 kB, ~4%). It is
  a separate lazily-fetched asset, so the main bundle (265 kB) and the `pdf` chunk (399 kB)
  are unchanged and first paint is unaffected. **Supported browsers for the preview are now
  set by PDF.js 5.5.207's own legacy baseline, not by `toHex`** — in practice current
  Chrome, Edge, Firefox and Safari, including versions older than Chrome 140 / Firefox 133 /
  Safari 18.2. Regression cover is `frontend/tests/unit/pdfjs-worker-compat.test.ts`, which
  reads the import specifier out of `pdfjs.ts` (so reverting it to `build/` fails the test)
  and, with the native methods removed, loads the worker and asserts `toHex` is installed
  and returns correct zero-padded hex. Both assertions were confirmed to fail against the
  modern worker before the fix.
- **Note for future upgrades**: prefer `legacy/` for the worker unless the support floor is
  deliberately raised. A new proposal method reaching `pdf.mjs`'s *reachable* main-thread
  paths would need the same treatment there; today's uses are not reachable.
- **Superseded in part by [D-035](#d-035-both-pdfjs-builds-are-the-legacy-ones-and-must-stay-matched).**
  The decision to use the `legacy/` worker stands. The claim in the last two bullets above —
  that the main thread can stay on the modern build because its proposal-method uses are
  unreachable — is **wrong**, and the preview was still broken in real Chrome after this
  entry shipped. That audit covered only `toHex`/`toBase64`; it missed
  `Map.prototype.getOrInsertComputed`, `Promise.try` and `Promise.withResolvers`, which sit
  on the render and worker-RPC paths. The main thread is now the `legacy/` build too, and
  the regression test named below was replaced by the two files D-035 lists.

### D-035: **Both** PDF.js builds are the `legacy/` ones, and must stay matched
2026-12-09 · Accepted
- **Context**: After D-034 shipped the `legacy/` **worker**, manual testing in real Google
  Chrome still failed every preview, now with
  `this[#methodPromises].getOrInsertComputed is not a function`. D-034 had fixed a real
  bug, but only half of one: with the worker polyfilled, document loading got *further* and
  then hit the **main thread's** own baseline gap. The failure moved rather than cleared.

  D-034's reasoning is where the miss sits, and it is worth stating plainly. It concluded
  "the main thread stays on the modern build" because its uses of these proposal methods
  were unreachable — but it audited only `toHex`/`toBase64`, the two methods the *worker*
  bug involved. It never looked for other proposal methods.
  `Map.prototype.getOrInsertComputed` is a **newer** proposal than `toHex` (no stable
  Chrome ships it yet), and in `pdf.mjs` it sits on paths that are not merely reachable but
  unavoidable. Verified by reading the installed 5.5.207 build:
  - `WorkerTransport.#cacheSimpleMethod` → `#methodPromises.getOrInsertComputed(...)` —
    the expression in the reported error; every cached worker round-trip.
  - `PDFPageProxy.render()` → `this._intentStates.getOrInsertComputed(cacheKey, ...)`,
    **and** `#methodPromises.getOrInsertComputed` again via `getOptionalContentConfig()`,
    which `render()` calls unconditionally. Two hits on every single page render.
  - `PDFObjects.#ensureObj` → `this.#objs.getOrInsertComputed(objId, ...)` — every font
    and image a page draws.
  - `MessageHandler`, the RPC layer under *all* main-thread/worker traffic, uses
    `Promise.try` (Chrome 134) and `Promise.withResolvers` (Chrome 119).

  So there is no subset of this library we use that avoids them. Measured: with the DOM
  gaps stubbed so nothing else could interfere, the modern build on an engine lacking these
  methods cannot even *begin* a load — `PDFDocumentLoadingTask`'s constructor calls
  `Promise.withResolvers()`. `Float16Array` is also referenced but is correctly
  feature-detected (`FeatureTest.isFloat16ArraySupported`), so it is not a problem.
- **Decision**: Use the `legacy/` build on **both** sides, and treat "matched" as the
  invariant rather than "worker is legacy". In `src/documents/pdfjs.ts` the runtime import
  becomes `import('pdfjs-dist/legacy/build/pdf.mjs')`, alongside the existing legacy worker.
  - **Types still come from the package root.** `pdfjs-dist`'s `types` field points at one
    declaration set describing both builds, and the deep `legacy/` path ships no `.d.ts`.
    So `import type { ... } from 'pdfjs-dist'` is unchanged and a new
    `type PdfjsModule = typeof import('pdfjs-dist')` annotates the runtime import. Without
    that annotation the module would be implicitly `any` and every call site would quietly
    lose its types while `tsc` still passed — a test pins this.
  - **Same 5.5.207 code, different baseline.** No version, dependency or security property
    changes. `apiVersion` (API) and `workerVersion` (worker) are both `5.5.207`, so PDF.js's
    own API/worker version check still passes — and because both sides are now legacy, they
    cannot drift apart, which was the actual defect in D-034.
  - **D-030's posture is intact.** `isEvalSupported: false`, `enableXfa: false`,
    `docBaseUrl: undefined`, `AnnotationMode.DISABLE`, authenticated-bytes-not-URL and the
    lazy `import()` are all untouched. The shipped `pdf` chunk contains three `Function(`
    sites and none is a dynamic-code path: a core-js `require` shim behind its `IS_NODE`
    guard, a `globalThis` fallback short-circuited by `globalThis`, and PDF.js's own
    `FeatureTest.isEvalSupported` probe — `Function("")` with an empty body in a
    `try/catch`, which compiles nothing attacker-controlled and returns `false` under a
    strict CSP. That probe is present in the modern build too (5 references in each), so it
    is not introduced here. No `new Function` and no `eval(` anywhere in the chunk.
  - **Lazy loading is preserved**, and verified against the built output: the main bundle
    contains no library code (0 hits for `getOrInsertComputed`/`pdfjsVersion`), only our own
    `import('./pdf-<hash>.js')` wrapper that sets `workerSrc` on the result.
- **Rejected**: hand-writing the polyfills. It would mean shipping our own implementations
  of four spec methods into global prototypes, and `getOrInsertComputed` in particular must
  *not* re-run its callback for a key that already exists — including a key whose stored
  value is `undefined`. Get that subtly wrong and `#cacheSimpleMethod` stops being a cache,
  sending a duplicate worker message per call, silently. Also rejected: adding `core-js`
  directly (a new dependency for what `pdfjs-dist` already ships) and upgrading
  `pdfjs-dist` (pinned by three constraints under D-029, and newer lines do not drop these
  calls).
- **Consequences**: The lazily-fetched `pdf` chunk grows **399.46 kB → 457.49 kB**
  (+58 kB raw, +19.6 kB gzipped: 118.45 → 138.09 kB). The main bundle is **unchanged at
  265.03 kB**, so first paint is unaffected; the cost is paid only by a user who opens a
  preview. The worker asset stays at ~1,293 kB. **Supported browsers for the preview are
  now set by PDF.js 5.5.207's own legacy baseline on both sides**, which is the point: the
  modern build's floor was effectively "a browser newer than any current stable release".
- **Regression cover**, in two files, because the isolation matters:
  - `frontend/tests/unit/pdfjs-compat.test.ts` replaces the worker-only
    `pdfjs-worker-compat.test.ts`. It reads **both** import specifiers out of `pdfjs.ts`
    (so reverting either to `build/` fails), asserts they are matched, pins the type-only
    import to the package root, checks `apiVersion == workerVersion == 5.5.207`, asserts the
    modern build still *contains* each call site (so if upstream ever stops using them, the
    test failing is the signal to revisit this), and then — with the native methods deleted
    — loads the legacy build and **renders a real PDF**: a hand-built single-page fixture
    with a `Tj` text operator, asserting a 32-hex-character fingerprint (the D-034 crash
    site, which is `toHex` output) and a completed `render()` that called `fillText` (the
    D-035 crash site). It also asserts the polyfills are *correct*, not just present,
    including `getOrInsertComputed`'s insert-once semantics and the stored-`undefined` case.
  - `frontend/tests/unit/pdfjs-compat-control.test.ts` is the negative control: the same
    load against `build/` must fail. It is a **separate file** for a reason that was
    observed rather than assumed — written as another `describe` in the first file it kept
    passing when deliberately pointed at the legacy build, because core-js patches *global*
    prototypes and ES modules evaluate once per process, so the earlier test had already
    installed the polyfills. Vitest isolates by file.
  - What makes any of this testable: **Node 20.19 natively lacks all of these methods**, so
    the runner already *is* a pre-140 engine. `deleteProposalMethods()` only removes what a
    newer Node would add, so the tests keep meaning the same thing after a Node upgrade.
  - Both new guards were confirmed to fail against the pre-fix code (the two
    specifier/matching assertions) and the control was confirmed to fail when pointed at the
    legacy build, so none is a passing formality.
- **Note for future upgrades**: check for proposal methods on **both** sides and keep the
  two builds matched. `frontend/tests/support/pdfjs-compat.ts` holds the table of methods
  and the engine version each landed in; add to it rather than auditing from scratch, and do
  not conclude a method is unreachable without grepping the build for its call sites.

### D-036: Phase 3 is closed on automated suites plus a recorded manual pass
2026-12-09 · Accepted
- **Context**: Phase 3 had been "implemented, awaiting review" since 2026-11-27. The
  roadmap requires a phase to be reviewed before the next one starts, and several Phase 3
  behaviours cannot be asserted automatically: that a rendered page is *legible*, that zoom
  and fit-to-width look right, and that a downloaded file opens in an external reader. Two
  specific PDFs had previously failed to render (D-034, D-035), so their fix needed
  confirming in a real browser rather than only in the Node-based regression tests.
- **Decision**: Close the phase on two pieces of evidence, both recorded in
  [roadmap.md](roadmap.md): the full automated run (239 backend unit, 145 backend
  integration, 229 frontend unit/component, 58 Playwright, `alembic check` clean, migration
  reversibility confirmed, build and lint clean) **and** a manual pass over duplicate
  uploads, both previously failing PDFs, page navigation, zoom, fit-to-width, download
  filenames and opening a downloaded PDF. The slow visual acceptance suite
  (`npm run test:acceptance`) was deliberately not re-run: its evidence is already recorded
  under D-029 and in the manual pass it exists to support.
- **Consequences**: Phase 4 may begin. The manual checks deliberately **not** done
  (Firefox/Safari, real iOS/Android devices, the true 50 MiB boundary over HTTP, proxy
  limits and timeouts) remain listed under "Outstanding manual verification" in
  [document-management.md](document-management.md), and the operational work under
  "Required before deployment" in that file and in [authentication.md](authentication.md)
  is **unchanged and still outstanding** — closing the phase is not a deployment sign-off.
  Because the manual pass is a point-in-time result on one machine and one browser, it is
  dated rather than treated as a standing guarantee; a change to the viewer or the download
  path needs its own pass.
