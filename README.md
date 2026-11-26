# AI Study Companion

AI Study Companion will let learners upload study PDFs and learn from them interactively:
an AI tutor that answers from the uploaded material (RAG), generated quizzes and flashcards,
progress tracking, and a clearly labelled web-search fallback when the documents don't
cover a question.

**Current status: Phase 2: authentication.** Users can register, log in and stay
logged in across reloads. There are no AI, RAG, PDF or learning features yet. See
[docs/roadmap.md](docs/roadmap.md).

## Technology stack

| Area | Tools |
|---|---|
| Backend | Python 3.10+, FastAPI, Pydantic v2 + pydantic-settings, SQLAlchemy 2.x, Alembic, pytest |
| Auth | argon2-cffi (Argon2id), PyJWT, email-validator |
| Database | PostgreSQL 17 (Docker Compose, development only) |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS v4 |
| Frontend tests | Vitest + jsdom + React Testing Library (unit/component), Playwright (end-to-end) |
| Tooling | Git, Docker Compose, environment variables (`.env`) |

## Project layout

```
backend/    FastAPI app (app/), Alembic migrations (alembic/), tests (tests/)
frontend/   React + TypeScript + Vite + Tailwind app
docs/       Architecture, database, AI plan, decision log, roadmap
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

## 5. Run tests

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
8021 with a per-run signing secret, and drops the database afterwards. **The development
database and any accounts in it are never read or modified.** Ports can be overridden with
`E2E_WEB_PORT` and `E2E_API_PORT`.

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
- [docs/database.md](docs/database.md): database setup, sessions, migrations
- [docs/ai-architecture.md](docs/ai-architecture.md): planned AI/RAG design (not implemented)
- [docs/testing.md](docs/testing.md): test architecture and how to run every suite
- [docs/decisions.md](docs/decisions.md): decision log
- [docs/roadmap.md](docs/roadmap.md): phases
- [AGENTS.md](AGENTS.md): development rules
