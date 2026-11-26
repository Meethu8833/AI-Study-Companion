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
