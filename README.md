# AI Study Companion

AI Study Companion will let learners upload study PDFs and learn from them interactively:
an AI tutor that answers from the uploaded material (RAG), generated quizzes and flashcards,
progress tracking, and a clearly labelled web-search fallback when the documents don't
cover a question.

**Current status: Phase 3: PDF upload and document management — complete.** Automated
suites and manual verification both passed on 2026-12-09; Phase 4 has not started. Users
can register, log in, stay logged in across reloads, and keep a private
library of PDFs: multi-file drag-and-drop upload (50 MB each), search, sorting, paging,
in-browser preview, download, rename and delete. There are no AI, RAG or learning features
yet — no text extraction, embeddings, tutoring or quizzes. See
[docs/roadmap.md](docs/roadmap.md) and
[docs/document-management.md](docs/document-management.md).

## Technology stack

| Area | Tools |
|---|---|
| Backend | Python 3.10+, FastAPI, Pydantic v2 + pydantic-settings, SQLAlchemy 2.x, Alembic, pytest |
| Auth | argon2-cffi (Argon2id), PyJWT, email-validator |
| Documents | python-multipart (uploads), pypdf (PDF validation and page counts; BSD-licensed, see D-024) |
| Database | PostgreSQL 17 (Docker Compose, development only) |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS v4 |
| Frontend tests | Vitest + jsdom + React Testing Library (unit/component), Playwright (end-to-end) |
| Tooling | Git, Docker Compose, environment variables (`.env`) |

## Project layout

```
backend/    FastAPI app (app/), Alembic migrations (alembic/), tests (tests/)
            app/storage/ holds the document storage backends
            var/documents/ is the default upload directory (gitignored, created on use)
frontend/   React + TypeScript + Vite + Tailwind app
docs/       Architecture, database, documents, AI plan, decision log, roadmap
docker-compose.yml   Development PostgreSQL
AGENTS.md   Rules for anyone (human or AI) changing this codebase
```

## Prerequisites

- Python 3.10 or newer
- Node.js 20.19+ (or 22.12+) and npm
- Docker with the Compose plugin

## 1. Configure environment variables

Two env files are needed, and their database values must match. Neither file is committed.

```bash
cp .env.example .env                  # read by docker-compose.yml
cp backend/.env.example backend/.env  # read by the backend and Alembic
# Now set the same strong POSTGRES_PASSWORD in both files, and in backend/.env set
# JWT_SECRET_KEY to a long random value:
#   python3 -c "import secrets; print(secrets.token_urlsafe(48))"
```

`backend/.env.example` also carries the document settings (`MAX_UPLOAD_SIZE_BYTES`,
`DOCUMENT_STORAGE_ROOT`, `MAX_PDF_PAGES`). The defaults work for local development; uploads
go to `backend/var/documents`, which is created on first use and is gitignored. Keep
`DOCUMENT_STORAGE_ROOT` outside `frontend/public` and `frontend/dist` — documents are
private and are only served by authenticated endpoints.

## 2. Start PostgreSQL

```bash
docker compose up -d
docker compose ps          # wait until the db service shows "healthy"
```

PostgreSQL listens on `localhost:5435` by default (set `POSTGRES_PORT` in both env files
to change it). Stop it with `docker compose down`; add `-v` to also delete the data volume.

## 3. Start the backend

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

alembic upgrade head                           # apply migrations
uvicorn app.main:app --reload --port 8020
```

- Health check: <http://localhost:8020/api/v1/health> returns `{"status": "ok"}`
- Interactive API docs: <http://localhost:8020/docs>

Swagger UI can call the document endpoints once you paste an access token into
**Authorize**. The three cookie-based auth endpoints (login, refresh, logout) additionally
require an allowed `Origin` header, which a browser sends but Swagger does not, so get a
token with curl:

```bash
curl -sS -X POST http://localhost:8020/api/v1/auth/login \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:5173' \
  -d '{"email":"you@example.com","password":"your-password"}'
```

Port 8020 is just the port used in these docs; any free port works.

## 4. Start the frontend

```bash
cd frontend
npm install
npm run dev                # http://localhost:5173 (use localhost, not 127.0.0.1)
```

The frontend calls the API at `http://localhost:8020/api/v1` by default. To change it,
copy `frontend/.env.example` to `frontend/.env.local` and set `VITE_API_BASE_URL`. If the
frontend runs on another origin, add it to `CORS_ORIGINS` in `backend/.env`.

## 5. Try the document library

With the backend and frontend running, open <http://localhost:5173>, register an account and
log in. Under **My Study Materials** you can:

- drag PDFs onto the drop zone, or use **Choose PDF files** to select several at once
- watch each file's upload progress; two upload at a time, and one bad file does not stop
  the others
- search by title, change the sort order and page through the list
- **Preview** a document in the browser, **Download** it, **Rename** it, or **Delete** it
  (with a confirmation step)

Things worth trying, because they are the interesting cases:

| Try this | Expected |
|---|---|
| Upload the same PDF twice | the second is refused as a duplicate (409), naming the existing document |
| Rename a file to `.pdf` and upload it (e.g. `cp notes.txt fake.pdf`) | refused: the server reads the real bytes, not the name |
| Upload a password-protected PDF | refused, with a message about the password rather than "corrupt" |
| Upload something over 50 MB | refused with 413 before the whole body is read |
| Upload the same PDF from two different accounts | both succeed; duplicate detection is per user |
| Open a document with **Preview** | the pages render in an in-app PDF viewer; try next/previous, the page box, zoom and **Fit width** |
| Open the browser devtools network tab during a preview | one request for the PDF, carrying `Authorization` — no token in any URL, and the PDF.js worker loads from this origin, not a CDN |

## 6. Run tests

### Backend

```bash
cd backend
source .venv/bin/activate
pytest                     # unit tests; no database needed
pytest -m integration      # needs PostgreSQL + backend/.env; uses a temporary <db>_test database
alembic check              # models and migrations in sync
```

### Frontend

```bash
cd frontend
npm test                   # unit + component tests (Vitest + jsdom); no server needed
npm run test:watch         # the same tests in watch mode
npm run build              # type-check (src and tests) + production build
npm run lint               # oxlint
```

Uploaded test documents never reach `DOCUMENT_STORAGE_ROOT`: integration tests get a
per-test directory under pytest's `tmp_path`.

### Frontend end-to-end tests (real browser)

Install the browser once per machine:

```bash
cd frontend
npx playwright install chromium
```

Then, with PostgreSQL running (`docker compose up -d`) and `backend/.env` in place:

```bash
npm run test:e2e           # Chromium, headless
npm run test:e2e:ui        # the same tests in Playwright's interactive UI
```

The end-to-end run is self-contained: it builds the frontend, serves it on port 5174,
creates and migrates a throwaway `<POSTGRES_DB>_e2e` database, starts a backend on port
8021 with a per-run signing secret and a throwaway document storage directory under the OS
temporary directory, and drops both afterwards. **The development database, any accounts in
it, and your own uploaded documents are never read, modified or deleted.** Ports can be
overridden with `E2E_WEB_PORT` and `E2E_API_PORT`.

### Visual acceptance run (watch it work)

```bash
cd frontend
npm run test:acceptance                          # visible browser, slow motion, pauses for you
ACCEPTANCE_NO_PAUSE=1 npm run test:acceptance    # same assertions, unattended
```

This drives the whole document workflow in a visible, slowed-down browser and stops at the
PDF viewer so you can read the pages yourself, then resume with ▶ (or F8) in the Playwright
Inspector. There is no timeout on that pause. Screenshots land in
`frontend/acceptance-screenshots/`; video and traces go to
`frontend/test-results/acceptance/`. The screenshots are deliberately kept outside
`test-results/`, because a later `npm run test:e2e` empties that directory and would
delete the pictures you are meant to review.

It is isolated from everything else: its own ports (8031/5184), its own
`<POSTGRES_DB>_acceptance` database and its own storage directory, so it cannot collide
with `npm run test:e2e` even if both are started at once — and, like the e2e run, it never
touches development data. See [docs/testing.md](docs/testing.md).

See [docs/testing.md](docs/testing.md) for the full picture, including limitations.

## Database migrations

```bash
cd backend
alembic revision --autogenerate -m "describe the change"   # after changing models
alembic upgrade head
alembic check              # fails if models and migrations are out of sync
```

See [docs/database.md](docs/database.md) for conventions.

## Documentation

- [docs/architecture.md](docs/architecture.md): system structure and layering
- [docs/authentication.md](docs/authentication.md): auth flows, tokens, cookies, security notes
- [docs/document-management.md](docs/document-management.md): PDF upload, validation, storage, consistency, preview/download
- [docs/database.md](docs/database.md): database setup, sessions, migrations
- [docs/ai-architecture.md](docs/ai-architecture.md): planned AI/RAG design (not implemented)
- [docs/testing.md](docs/testing.md): test architecture and how to run every suite
- [docs/decisions.md](docs/decisions.md): decision log
- [docs/roadmap.md](docs/roadmap.md): phases
- [AGENTS.md](AGENTS.md): development rules
