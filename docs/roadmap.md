# Roadmap

Phases are delivered in order. Work on a phase starts only after the previous one is
reviewed. Anything past the current phase is indicative and may change.

## Phase 1: Development foundation ✅

- Monorepo structure, git, `.gitignore`, env-var configuration
- FastAPI app with versioned router and `GET /api/v1/health`
- SQLAlchemy 2.x engine/session infrastructure, PostgreSQL via Docker Compose
- Alembic configured with an empty baseline migration
- pytest with unit/integration separation
- React + TypeScript + Vite + Tailwind app shell
- README, AGENTS.md, docs

## Phase 2: Authentication ✅

- `users` and `refresh_sessions` models and migration
- Register, login, refresh (rotating), logout, `/me`; reusable `CurrentUser` dependency
- Argon2id passwords, 15-minute JWT access tokens, 7-day HttpOnly refresh cookie
- CORS + Origin-check CSRF protection
- Frontend login/register screens, in-memory access token, session restore on reload
- Cross-tab logout (BroadcastChannel) and hardened concurrent-refresh handling
- Frontend test suites: Vitest/jsdom unit + component tests and Playwright end-to-end
  tests against an isolated database (see [testing.md](testing.md))
- See [authentication.md](authentication.md)

Authentication work that must be done before any internet-facing deployment (rate
limiting, refresh-session cleanup, registration enumeration review, refresh lifetime
review) is listed under "Required before deployment" in
[authentication.md](authentication.md). It is tracked there, not as a roadmap phase.

## Phase 3: Documents — PDF upload and management ✅

- `documents` model and migration, owned by users (`ON DELETE RESTRICT`, D-027)
- Upload (one PDF per request, 50 MiB limit), list with pagination/search/sorting,
  rename, delete, authenticated download and preview
- Real PDF validation with pypdf (signature, structure, encryption, page count; D-024)
  and per-user duplicate detection by SHA-256
- A storage abstraction with a local filesystem backend (path-traversal and symlink
  defences, atomic writes); object storage remains a later swap
- A request-body limit in ASGI middleware, because Starlette's multipart parser has no
  per-file cap (D-025)
- Documented file/database consistency strategy: file first, compensating delete on
  failure (D-026)
- Frontend "My Study Materials": drag-and-drop multi-file upload queue (concurrency 2,
  real progress, per-file errors and retry), search, sorting, paging; `authUpload` reuses
  the existing session client (D-028)
- **PDF viewer built on PDF.js** (`pdfjs-dist`, pinned 5.5.207): pages rendered to a
  canvas with a locally served worker, page navigation, direct page entry, bounded zoom
  and fit-to-width, keyboard controls, on-demand rendering with render cancellation and
  explicit teardown. It replaced a sandboxed `<iframe>` that Chrome refused to render
  (D-029); the parsing posture — no scripting sandbox, no annotation layer, no `eval`,
  no XFA — is D-030. The viewer publishes the page it has painted
  (`data-rendered-page`), which is what the browser tests wait on before sampling the
  canvas (D-032)
- See [document-management.md](document-management.md)

**Completed and verified 2026-12-09.** Every automated suite passed: **239 backend unit**,
**145 backend integration**, **229 frontend unit/component**, **58 Playwright** end-to-end
(desktop Chromium and mobile Chrome). `alembic check` reports no drift, and the `documents`
migration was confirmed reversible (`downgrade -1` then `upgrade head`). `npm run build`
and `npm run lint` are clean — three `react(set-state-in-effect)` warnings are retained
deliberately and explained in [testing.md](testing.md).

Manual verification also passed, covering what the suites cannot assert: duplicate-upload
handling, the two PDFs that previously failed to render, page navigation, zoom, fit-to-width,
download filenames, and opening a downloaded PDF in an external reader. The remaining
manual checks that were **not** performed (Firefox/Safari, real mobile devices, the true
50 MiB boundary over HTTP, and proxy limits) are still listed under "Outstanding manual
verification" in [document-management.md](document-management.md).

**Deliberately not in Phase 3:** a text layer (so no in-viewer text selection, search or
citation highlighting). It belongs with retrieval in Phase 4 and is additive to the viewer
rather than a redesign of it.

**Scope note.** The original Phase 3 line above also listed *text extraction with page
metadata* and a *chunks* model. Those were deliberately excluded from the approved Phase 3
scope and belong to Phase 4 with the rest of the ingestion pipeline: extraction only has a
consumer once embeddings and retrieval exist, and it needs background processing, which
Phase 3 does not introduce. `documents` already records `page_count`, `checksum` and
`original_filename`, which is what Phase 4's chunk metadata needs.

Operational work required before any internet-facing deployment (upload rate limiting,
per-user storage quotas, malicious-file scanning, parser resource isolation, a
reverse-proxy request-size limit, storage reconciliation, a persistent storage volume) is
listed under "Required before deployment" in
[document-management.md](document-management.md). It is tracked there, not as a roadmap
phase.

## Phase 4: Retrieval and AI tutor (proposed, next — not started)

- Per-page text extraction and chunking, with the source metadata AGENTS.md rule 17
  requires; `documents.status` widens to carry the processing states (see
  [document-management.md](document-management.md#future-states-phase-4))
- Background processing (none exists yet — Phase 3 introduced no Celery/Redis)
- Embeddings, vector search, RAG answers with citations
- Chat UI

## Phase 5: Learning tools (proposed)

- Quiz and flashcard generation from documents
- Progress tracking

## Phase 6: Web-search fallback (proposed)

- Clearly labelled external search when documents don't cover a question

## Later

- Containerize backend/frontend, CI, deployment
