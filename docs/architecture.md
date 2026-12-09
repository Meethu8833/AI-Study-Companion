# Architecture

Status: Phase 3 (documents) complete, verified 2026-12-09. This file describes what exists
today and the layering that future code must follow.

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
├── main.py              create_app(): builds the FastAPI app, body limit, CORS, routers
├── api/
│   ├── deps.py          shared dependencies: DbSession, CurrentUser, Storage,
│   │                    require_trusted_origin
│   ├── body_limit.py    ASGI middleware bounding the request body (D-025)
│   └── v1/
│       ├── router.py    api_router: aggregates all v1 endpoint routers
│       └── endpoints/   one module per resource (health.py, auth.py, documents.py).
│                        Thin handlers only
├── core/
│   ├── config.py        Settings (pydantic-settings) loaded from env vars / backend/.env
│   └── security.py      password hashing and token primitives (no DB, no HTTP)
├── db/
│   ├── base.py          DeclarativeBase + constraint naming convention
│   └── session.py       lazy engine, sessionmaker, get_db() dependency
├── models/              ORM models (User, RefreshSession, Document); __init__ imports all
├── schemas/             Pydantic request/response models
├── services/            business logic (auth.py, document.py, pdf_validation.py)
└── storage/             document storage: DocumentStorage ABC + local filesystem backend
```

### Middleware order

`create_app()` adds `BodySizeLimitMiddleware` first and `CORSMiddleware` second, which
makes CORS the outer layer. Both details matter: the body limit must see the request stream
**before** Starlette's multipart parser can spool an unbounded amount to disk, and CORS must
be outside it so a browser can actually read the resulting `413` (D-025). The body limit
also runs before the `CurrentUser` dependency, so an unauthenticated client cannot make the
server write anything to disk.

Nothing mounts a static-files directory. Uploaded documents are reachable only through
authenticated, ownership-checked endpoints; there is a test asserting the app has no
`StaticFiles` mount at all.

Request flow and responsibilities:

1. **Endpoint** (`api/v1/endpoints/*`): validates input via schemas, gets dependencies
   (e.g. `db: Session = Depends(get_db)`), calls a service, returns a schema.
2. **Service** (`services/*`): all business rules. Plain Python functions or classes
   taking typed arguments, testable without HTTP.
3. **Models** (`models/*`): persistence mapping only.
4. **Storage** (`storage/*`): byte persistence behind the `DocumentStorage` interface,
   injected as the `Storage` dependency. Services take it as an argument, so swapping the
   local backend for object storage touches one factory function. A storage key is an
   opaque string and reads are streams, so no caller depends on there being a filesystem.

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
| POST | `/api/v1/documents` | `201` document | Upload one PDF (multipart); `409` duplicate, `413` oversized |
| GET | `/api/v1/documents` | `200` page | Owner-scoped; pagination, title search, allow-listed sorting |
| GET | `/api/v1/documents/{id}` | `200` document | |
| PATCH | `/api/v1/documents/{id}` | `200` document | Rename only; the stored file is untouched |
| DELETE | `/api/v1/documents/{id}` | `200` `{id, deleted, storage_deleted}` | |
| GET | `/api/v1/documents/{id}/download` | `200` PDF | `attachment` |
| GET | `/api/v1/documents/{id}/preview` | `200` PDF | `inline`, `nosniff`, `no-store` |

Every document endpoint uses `CurrentUser` and filters on `user_id` **in the query**, so a
document owned by someone else is never selected; it and a non-existent id return the same
`404`. Document endpoints need no `Origin` header: the CSRF check applies only to the
cookie-authenticated auth endpoints.

Details: [authentication.md](authentication.md),
[document-management.md](document-management.md).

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
    ├── documents/       api.ts, types.ts, format.ts, useUploadQueue.ts,
    │                    pdfjs.ts (the only import of pdfjs-dist), usePdfViewer.ts
    ├── components/      auth forms, account panel, components/documents/ (library,
    │                    list, upload area and queue, PDF viewer modal)
    └── index.css        @import "tailwindcss"
```

Auth logic lives in `src/auth/` and `src/api/`; components only call `useAuth()`. No
router or state-management library is used: React context covers authentication state
(D-017). Routing is still undecided.

**The PDF viewer** keeps the same separation of concerns as the backend's
endpoint→service→model split. `pdfjs.ts` is the only module that imports `pdfjs-dist`: it
owns the dynamic import, the one-time worker configuration and the security options, so
the posture for parsing untrusted files is in one reviewable place (D-029, D-030).
`usePdfViewer.ts` owns the lifecycle — load, render, cancel, release — and knows nothing
about layout; `DocumentPreview.tsx` owns the chrome and knows nothing about PDF.js. That
boundary is what lets the planned text layer, text selection and citation highlighting be
added for RAG without redesigning the viewer. PDF.js is code-split, so it is fetched only
when a preview is opened, and its worker is served from our own origin, never a CDN.

## Testing

- `backend/tests/api/`: API tests using FastAPI `TestClient` (no external services),
  including the request-body limit.
- `backend/tests/core/`: unit tests for settings, security primitives, PDF validation and
  the local storage backend.
- `backend/tests/integration/`: tests needing PostgreSQL, marked `integration` and
  excluded by default. Run them with `pytest -m integration`. They run against a
  temporary `<POSTGRES_DB>_test` database built with the Alembic migrations (D-018) and,
  where files are involved, a per-test storage directory under pytest's `tmp_path`, so the
  configured `DOCUMENT_STORAGE_ROOT` is never touched.

See [testing.md](testing.md) for all four suites.
