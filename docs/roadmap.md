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

## Phase 3: Documents (proposed, next)

- PDF upload, storage and text extraction with page metadata
- Documents and chunks models, owned by users

## Phase 4: Retrieval and AI tutor (proposed)

- Embeddings, vector search, RAG answers with citations
- Chat UI

## Phase 5: Learning tools (proposed)

- Quiz and flashcard generation from documents
- Progress tracking

## Phase 6: Web-search fallback (proposed)

- Clearly labelled external search when documents don't cover a question

## Later

- Containerize backend/frontend, CI, deployment
