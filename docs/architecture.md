# Architecture

Status: Phase 2 (authentication). This file describes what exists today and the
layering that future code must follow.

## Overview

```
┌──────────────────┐      HTTP/JSON       ┌──────────────────────┐     SQL      ┌──────────────┐
│  frontend/       │  ───────────────▶    │  backend/ (FastAPI)  │  ─────────▶  │  PostgreSQL  │
│  React + Vite    │   /api/v1/...        │  app/                │  SQLAlchemy  │  (Docker)    │
└──────────────────┘                      └──────────────────────┘              └──────────────┘
```

A monorepo with two independent applications:

- **backend/**: a Python FastAPI service exposing a versioned JSON API under `/api/v1`.
- **frontend/**: a React + TypeScript single-page app built with Vite and styled with
  Tailwind CSS.

The frontend calls the backend directly (cross-origin) with credentialed CORS restricted
to the origins in `CORS_ORIGINS` (D-016). Authentication is described in
[authentication.md](authentication.md).

Only PostgreSQL runs in Docker. The backend and frontend run on the host during
development (see `decisions.md`).

## Backend layering

```
backend/app/
├── main.py              create_app(): builds the FastAPI app, CORS, mounts routers
├── api/
│   ├── deps.py          shared dependencies: DbSession, CurrentUser, require_trusted_origin
│   └── v1/
│       ├── router.py    api_router: aggregates all v1 endpoint routers
│       └── endpoints/   one module per resource (health.py, auth.py). Thin handlers only
├── core/
│   ├── config.py        Settings (pydantic-settings) loaded from env vars / backend/.env
│   └── security.py      password hashing and token primitives (no DB, no HTTP)
├── db/
│   ├── base.py          DeclarativeBase + constraint naming convention
│   └── session.py       lazy engine, sessionmaker, get_db() dependency
├── models/              SQLAlchemy ORM models (User, RefreshSession); __init__ imports all
├── schemas/             Pydantic request/response models
└── services/            business logic (auth.py)
```

Request flow and responsibilities:

1. **Endpoint** (`api/v1/endpoints/*`): validates input via schemas, gets dependencies
   (e.g. `db: Session = Depends(get_db)`), calls a service, returns a schema.
2. **Service** (`services/*`): all business rules. Plain Python functions or classes
   taking typed arguments, testable without HTTP.
3. **Models** (`models/*`): persistence mapping only.

Endpoints must not contain business logic, and services must not import FastAPI.
Services raise plain exceptions (e.g. `InvalidCredentialsError`) that endpoints map to
HTTP status codes.

### Protecting an endpoint

Declare the current user as a parameter. The dependency validates the bearer access
token and loads an active user, or responds `401`:

```python
from app.api.deps import CurrentUser, DbSession

@router.get("/documents")
def list_documents(current_user: CurrentUser, db: DbSession) -> ...:
    ...  # scope every query to current_user.id; never trust a user ID from the request
```

### Configuration

`app.core.config.Settings` reads environment variables first, then `backend/.env`
(the path is resolved from the source file, so the working directory doesn't matter).
Database credentials have no defaults, so the app refuses to start without them. Always
use `get_settings()`, which caches the instance.

### Current API

| Method | Path | Response | Purpose |
|---|---|---|---|
| GET | `/api/v1/health` | `200 {"status": "ok"}` | Liveness: the process is up. It does **not** check the database. |
| POST | `/api/v1/auth/register` | `201` user | Create an account (doesn't log in) |
| POST | `/api/v1/auth/login` | `200` access token + refresh cookie | Origin-checked |
| POST | `/api/v1/auth/refresh` | `200` access token + rotated cookie | Origin-checked, cookie-authenticated |
| POST | `/api/v1/auth/logout` | `204`, cookie cleared | Origin-checked |
| GET | `/api/v1/auth/me` | `200` user | Requires `Authorization: Bearer` |

Details: [authentication.md](authentication.md).

## Frontend

```
frontend/
├── index.html
├── vite.config.ts       React + Tailwind (@tailwindcss/vite) plugins
└── src/
    ├── main.tsx         React root, wraps <App> in <AuthProvider>
    ├── App.tsx          shell: loading / auth screens / signed-in view
    ├── api/http.ts      API base URL, fetch wrapper, ApiError (FastAPI error parsing)
    ├── auth/            session.ts (framework-free token handling), AuthProvider, useAuth
    ├── components/      auth forms and account panel
    └── index.css        @import "tailwindcss"
```

Auth logic lives in `src/auth/` and `src/api/`; components only call `useAuth()`. No
router or state-management library is used: React context covers authentication state
(D-017). Routing is still undecided.

## Testing

- `backend/tests/api/`: API tests using FastAPI `TestClient` (no external services).
- `backend/tests/core/`: unit tests for settings and security primitives.
- `backend/tests/integration/`: tests needing PostgreSQL, marked `integration` and
  excluded by default. Run them with `pytest -m integration`. They run against a
  temporary `<POSTGRES_DB>_test` database built with the Alembic migrations (D-018).
