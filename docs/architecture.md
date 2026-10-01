# Architecture

Status: Phase 1 (foundation). This file describes what exists today and the layering
that future code must follow.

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

The frontend doesn't call the backend yet. When it does, CORS settings (or a Vite dev
proxy) will be added as a recorded decision.

Only PostgreSQL runs in Docker. The backend and frontend run on the host during
development (see `decisions.md`).

## Backend layering

```
backend/app/
├── main.py              create_app(): builds the FastAPI app, mounts routers
├── api/v1/
│   ├── router.py        api_router: aggregates all v1 endpoint routers
│   └── endpoints/       one module per resource (health.py, ...). Thin handlers only
├── core/config.py       Settings (pydantic-settings) loaded from env vars / backend/.env
├── db/
│   ├── base.py          DeclarativeBase + constraint naming convention
│   └── session.py       lazy engine, sessionmaker, get_db() dependency
├── models/              SQLAlchemy ORM models (none yet); __init__ imports all models
├── schemas/             Pydantic request/response models
└── services/            business logic (none yet)
```

Request flow and responsibilities:

1. **Endpoint** (`api/v1/endpoints/*`): validates input via schemas, gets dependencies
   (e.g. `db: Session = Depends(get_db)`), calls a service, returns a schema.
2. **Service** (`services/*`): all business rules. Plain Python functions or classes
   taking typed arguments, testable without HTTP.
3. **Models** (`models/*`): persistence mapping only.

Endpoints must not contain business logic, and services must not import FastAPI.

### Configuration

`app.core.config.Settings` reads environment variables first, then `backend/.env`
(the path is resolved from the source file, so the working directory doesn't matter).
Database credentials have no defaults, so the app refuses to start without them. Always
use `get_settings()`, which caches the instance.

### Current API

| Method | Path | Response | Purpose |
|---|---|---|---|
| GET | `/api/v1/health` | `200 {"status": "ok"}` | Liveness: the process is up. It does **not** check the database. |

## Frontend

```
frontend/
├── index.html
├── vite.config.ts       React + Tailwind (@tailwindcss/vite) plugins
└── src/
    ├── main.tsx         React root
    ├── App.tsx          minimal application shell
    └── index.css        @import "tailwindcss"
```

Routing, state management and an API client aren't chosen yet. They will be decided
when the first real screens are built.

## Testing

- `backend/tests/api/`: API tests using FastAPI `TestClient` (no external services).
- `backend/tests/integration/`: tests needing PostgreSQL, marked `integration` and
  excluded by default. Run them with `pytest -m integration`.
- Future unit tests for services go in `backend/tests/services/` (or similar per package).
