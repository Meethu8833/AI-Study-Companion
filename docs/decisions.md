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
