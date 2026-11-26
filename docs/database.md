# Database

## Setup

- **Engine**: PostgreSQL 17 (`postgres:17-alpine`), run by `docker-compose.yml` for
  development. Bound to `127.0.0.1:${POSTGRES_PORT}` (default **5435**), with data kept
  in the `postgres_data` named volume.
- **Driver**: psycopg 3 (`postgresql+psycopg://` SQLAlchemy dialect).
- **Credentials**: environment variables only. The root `.env` configures the container;
  `backend/.env` configures the app and Alembic. The values must match.

| Variable | Used by | Example |
|---|---|---|
| `POSTGRES_USER` | compose, backend | `study_companion` |
| `POSTGRES_PASSWORD` | compose, backend | *(secret)* |
| `POSTGRES_DB` | compose, backend | `study_companion` |
| `POSTGRES_PORT` | compose (host port), backend | `5435` |
| `POSTGRES_HOST` | backend | `localhost` |

## Connection and sessions (`app/db/session.py`)

- `get_engine()` creates the engine lazily (cached) with `pool_pre_ping=True`. Importing
  the module never connects.
- `get_sessionmaker()` uses `autoflush=False, expire_on_commit=False`.
- `get_db()` is the FastAPI dependency. It yields one session per request and always
  closes it. Services decide when to `commit()`.

## Models

- All models subclass `app.db.base.Base` (SQLAlchemy 2.x `DeclarativeBase`, typed
  `Mapped[...]` / `mapped_column()` style).
- `Base.metadata` has a **naming convention** for indexes and constraints (`pk_`, `fk_`,
  `uq_`, `ix_`, `ck_`), so migrations get stable, predictable names.
- Every model module must be imported in `app/models/__init__.py`, or Alembic
  autogenerate won't see it.
- Primary keys are UUIDs generated in Python (`uuid.uuid4`). Timestamps are
  `timestamptz` with `server_default=now()`.

### Tables

**`users`**: `id` UUID PK · `name` varchar(100) · `email` varchar(320) · `password_hash`
varchar(255) (Argon2id) · `is_active` bool default `true` · `created_at`, `updated_at`.
Constraints: `uq_users_email`, `ck_users_email_normalized` (`email = lower(btrim(email))`,
so uniqueness can't be bypassed with case or spaces), `ck_users_name_not_blank`.

**`refresh_sessions`**: one row per issued refresh token. `id` UUID PK · `user_id` FK →
`users.id` `ON DELETE CASCADE` (indexed) · `family_id` UUID (indexed; all rotations of
one login share it) · `token_hash` varchar(64) SHA-256 hex,
`uq_refresh_sessions_token_hash` · `expires_at` · `revoked_at` (null = active) ·
`created_at`. The raw token is never stored. See
[authentication.md](authentication.md) for rotation and reuse detection.

## Migrations (Alembic)

- Config: `backend/alembic.ini`, environment: `backend/alembic/env.py`.
- `alembic.ini` contains **no database URL**. `env.py` builds it from `Settings`.
- File names include a timestamp: `YYYY_MM_DD_HHMM-<rev>_<slug>.py`.
- History starts with `a86ec448672e: initial empty baseline`, an intentionally empty
  revision that proves the setup works.
- `416180de8ddf: add users and refresh sessions` (Phase 2).
- `env.py` uses a connection passed in `config.attributes["connection"]` when present.
  The integration tests use this to migrate their own test database.

Workflow (run from `backend/` with the venv active):

```bash
alembic revision --autogenerate -m "add documents table"   # 1. generate
# 2. review the generated file; autogenerate is not always right
alembic upgrade head                                       # 3. apply
alembic downgrade -1 && alembic upgrade head               # 4. check reversibility
alembic check                                              # 5. models == migrations
```

Rules: schema changes go through Alembic only (never `create_all()` or manual DDL), and
every migration implements `downgrade()`.

## Test database

`pytest -m integration` creates `<POSTGRES_DB>_test` (dropping any leftover copy), runs
`alembic upgrade head` on it, truncates the tables after each test and drops the
database at the end. It also checks that the migrations downgrade/upgrade cleanly and
that models and migrations match (`alembic check`). The database user needs permission
to create databases.

## Future considerations (not decided)

- Vector storage for RAG embeddings (e.g. the `pgvector` extension vs. a separate vector
  store). See `ai-architecture.md`.

