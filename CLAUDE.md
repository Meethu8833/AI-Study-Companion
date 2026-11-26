# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**Read [AGENTS.md](AGENTS.md) first.** It is the binding rulebook (scope discipline, no
architecture redesign without approval, dependency justification, Alembic-only schema
changes, decision log entries). This file summarizes how the pieces fit together; it does
not replace those rules.

## Project shape

Monorepo with two independent apps plus docs. Only PostgreSQL runs in Docker; backend and
frontend run on the host.

- `backend/`: FastAPI JSON API under `/api/v1` (Python 3.10+, SQLAlchemy 2.x, Alembic,
  pydantic-settings, psycopg 3).
- `frontend/`: React 19 + TypeScript + Vite 8 + Tailwind v4 (via `@tailwindcss/vite`, no
  tailwind/PostCSS config). Linter is **oxlint**, not ESLint. Tests are Vitest + jsdom +
  React Testing Library (`vitest.config.ts`) and Playwright (`playwright.config.ts`);
  `tests/` is its own TS project (`tsconfig.test.json`), so `npm run build` checks it.
  Version pins are constrained by Node 20.19 (Vitest 4, jsdom 29 — see D-021).
- `docs/`: `architecture.md`, `database.md`, `authentication.md`, `decisions.md`
  (append-only decision log, `D-NNN` entries), `roadmap.md` (phases, built strictly in
  order), `testing.md` (all four test suites), `ai-architecture.md` (planned RAG design,
  not implemented).

## Commands

```bash
# Database (root .env feeds docker-compose; backend/.env feeds the app + Alembic; values must match)
docker compose up -d                   # Postgres 17 on 127.0.0.1:5435 by default

# Backend (from backend/, venv active)
pip install -r requirements.txt        # deps live in requirements.txt; pyproject.toml is tool config only
uvicorn app.main:app --reload --port 8020
pytest                                 # unit tests; integration tests excluded by default
pytest -m integration                  # needs Postgres + backend/.env; creates/drops <db>_test
pytest tests/api/test_health.py::test_health_returns_ok   # single test

# Migrations (from backend/)
alembic revision --autogenerate -m "describe change"
alembic upgrade head
alembic downgrade -1 && alembic upgrade head   # reversibility check
alembic check                                  # models == migrations

# Frontend (from frontend/)
npm run dev        # http://localhost:5173
npm run build      # tsc -b type-check (src + tests) + vite build
npm run lint       # oxlint
npm test           # Vitest unit + component tests (jsdom; no server needed)
npm run test:watch # the same, in watch mode
npm run test:e2e   # Playwright/Chromium; builds the app, starts a test backend on 8021
                   # and an isolated <POSTGRES_DB>_e2e database, then drops it
```

## Backend architecture

Strict three-layer flow: **endpoint → service → model**.

- `app/api/v1/endpoints/<resource>.py`: thin handlers only (parse input via schema, get
  deps, call a service, return a Pydantic schema). Each module exposes `router`, which
  must be registered in `app/api/v1/router.py`; `app/main.py:create_app()` mounts
  `api_router` at `settings.API_V1_PREFIX`.
- `app/services/`: all business logic. Services must **not** import FastAPI; they take
  typed args (including a `Session`) and decide when to `commit()`.
- `app/schemas/`: Pydantic request/response models. Never return ORM objects or dicts.
- `app/models/`: ORM models subclassing `app.db.base.Base` (typed `Mapped[...]` style).
  **Every model module must be imported in `app/models/__init__.py`**, since Alembic's
  `env.py` imports `Base` from there for autogenerate.

Non-obvious infrastructure details:

- **Settings** (`app/core/config.py`): use `get_settings()` (lru-cached). Env vars take
  priority over `backend/.env`, whose path is resolved from the source file, not the CWD.
  DB credentials have no defaults, so the app fails fast without them. New settings go
  in `Settings` **and** `backend/.env.example`. `database_url` is built with
  `URL.create` (password escaping).
- **DB session** (`app/db/session.py`): engine and sessionmaker are created lazily on
  first use, so importing the app never connects (this is what lets unit tests run with
  no DB). Sessions use `autoflush=False, expire_on_commit=False`. Use the `get_db`
  dependency; never create engines/sessions ad hoc.
- **Naming convention** on `Base.metadata` (`pk_`, `fk_`, `uq_`, `ix_`, `ck_`): don't
  hand-name constraints in a way that fights it.
- **Alembic**: `alembic.ini` intentionally has no URL; `env.py` reads it from Settings,
  unless a connection is supplied in `config.attributes["connection"]` (used by tests).
  Migration filenames are timestamped (`YYYY_MM_DD_HHMM-<rev>_<slug>.py`). History
  starts at the empty baseline `a86ec448672e`; don't edit it. Every migration needs a
  working `downgrade()`.

## Authentication (see docs/authentication.md)

- Protect an endpoint by adding `current_user: CurrentUser` (from `app/api/deps.py`);
  it validates the bearer JWT and reloads an active user. Scope data by
  `current_user.id`; never accept a user ID from the client as identity.
- `app/core/security.py` holds primitives (Argon2id, JWT, refresh-token hashing);
  `app/services/auth.py` holds the flows and raises plain exceptions that endpoints map
  to HTTP codes.
- Refresh tokens are opaque, stored only as SHA-256 hashes in `refresh_sessions`, rotated
  on every refresh; presenting a revoked token revokes the whole `family_id`.
- Login/refresh/logout require an `Origin` header listed in `CORS_ORIGINS` (CSRF guard).
  curl/Swagger calls need `-H 'Origin: http://localhost:5173'`.
- `JWT_SECRET_KEY` is required (≥ 32 chars); `REFRESH_COOKIE_SECURE=false` is refused
  unless `ENVIRONMENT=development`.

## Testing conventions

- `pyproject.toml` sets `addopts = -m 'not integration'` and `--strict-markers`; any test
  touching Postgres must be marked `@pytest.mark.integration` (or use
  `pytestmark = pytest.mark.integration` at module level).
- `tests/conftest.py` injects placeholder `POSTGRES_*` env vars **only when
  `backend/.env` does not exist**, because env vars would otherwise override the real
  `.env` used by integration tests. Auth settings (JWT secret, secure cookie, CORS
  origin) are **always** forced to test values there.
- `tests/integration/conftest.py` builds a separate `<POSTGRES_DB>_test` database via
  Alembic, overrides `get_db`, truncates tables after each test, and provides an HTTPS
  `client` (so `Secure` cookies round-trip). Integration tests never touch the dev DB.
- The `client` fixture builds a fresh app via `create_app()` inside `TestClient`.
  The test client depends on `httpx2` (not `httpx`; see D-010).
- Layout: `tests/api/` and `tests/core/` (no DB), `tests/integration/` (needs DB).

## Frontend

No router or state library: auth state is a React context (`src/auth/AuthProvider.tsx`,
`useAuth`) over the framework-free `src/auth/session.ts`, which keeps the access token in
memory only (never Web Storage), de-dupes refreshes in-tab and serializes them across tabs
with Web Locks, and exposes `authFetch` (one refresh + one retry on 401). API base URL
comes from `VITE_API_BASE_URL` (`src/api/http.ts`). Tests: `npm test` (Vitest + jsdom,
`frontend/tests/unit` and `tests/components`) and `npm run test:e2e` (Playwright/Chromium,
`frontend/tests/e2e`, needs `npx playwright install chromium` and PostgreSQL); full
verification is `npm test` + `npm run build` + `npm run lint`. See
[docs/testing.md](docs/testing.md); a module instance of `src/auth/session.ts` is treated
as one browser tab in the unit tests.
TS config is strict about unused locals/params and uses `verbatimModuleSyntax` (use
`import type` for type-only imports).

## Project-specific rules worth remembering (from AGENTS.md)

- Stay within the current roadmap phase; don't build later-phase features early.
- Pin and justify any new dependency (`backend/requirements.txt`, `frontend/package.json`).
- Future AI/RAG work: every chunk/passage keeps source metadata (document ID, file name,
  page numbers, chunk position), answers must cite sources, and document vs. web-search
  knowledge must always be explicitly labelled. Keep LLM/embedding/search providers
  behind service interfaces.
