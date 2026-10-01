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
- **There are no application models yet.** They arrive with the features that need them.

## Migrations (Alembic)

- Config: `backend/alembic.ini`, environment: `backend/alembic/env.py`.
- `alembic.ini` contains **no database URL**. `env.py` builds it from `Settings`.
- File names include a timestamp: `YYYY_MM_DD_HHMM-<rev>_<slug>.py`.
- History starts with `a86ec448672e: initial empty baseline`, an intentionally empty
  revision that proves the setup works.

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

## Future considerations (not decided)

- Vector storage for RAG embeddings (e.g. the `pgvector` extension vs. a separate vector
  store). See `ai-architecture.md`.
- A separate test database for integration tests once there are tables to test.
