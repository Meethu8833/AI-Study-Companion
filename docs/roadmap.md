# Roadmap

Phases are delivered in order. Work on a phase starts only after the previous one is
reviewed. Anything past the current phase is indicative and may change.

## Phase 1: Development foundation ✅ (current)

- Monorepo structure, git, `.gitignore`, env-var configuration
- FastAPI app with versioned router and `GET /api/v1/health`
- SQLAlchemy 2.x engine/session infrastructure, PostgreSQL via Docker Compose
- Alembic configured with an empty baseline migration
- pytest with unit/integration separation
- React + TypeScript + Vite + Tailwind app shell
- README, AGENTS.md, docs

## Phase 2: Documents (proposed)

- Decide auth approach and user model
- PDF upload, storage and text extraction with page metadata
- First real models and migrations (users, documents, chunks)

## Phase 3: Retrieval and AI tutor (proposed)

- Embeddings, vector search, RAG answers with citations
- Chat UI

## Phase 4: Learning tools (proposed)

- Quiz and flashcard generation from documents
- Progress tracking

## Phase 5: Web-search fallback (proposed)

- Clearly labelled external search when documents don't cover a question

## Later

- Containerize backend/frontend, CI, deployment
