# AGENTS.md: Development Rules

These rules apply to every contributor, human or AI agent. Read this file, the
[README](README.md) and [docs/architecture.md](docs/architecture.md) before making changes.

## Scope and change discipline

1. **Do not redesign the architecture without approval.** The structure in
   `docs/architecture.md` and the choices in `docs/decisions.md` are agreed. If a task
   seems to need a structural change, stop and propose it instead of making it.
2. **Do not modify unrelated files.** Keep each change focused on its task. No drive-by
   refactors, reformatting or renames.
3. **Do not add dependencies without explaining why they are needed.** State what the
   package does, why existing tools aren't enough, and pin the version
   (`backend/requirements.txt`, `frontend/package.json`).
4. **Stay in the current phase.** Don't build features from later phases of
   `docs/roadmap.md` early.
5. **Record significant decisions** as a new entry in `docs/decisions.md`.

## Backend code

6. **Keep business logic outside FastAPI route handlers.** Handlers in
   `app/api/v1/endpoints/` only parse input, call a function in `app/services/`, and
   return a schema. Logic lives in services; persistence goes through SQLAlchemy models.
7. **Use type hints** on all functions, methods and return values (Python and TypeScript).
8. Request and response bodies are Pydantic models in `app/schemas/`. Don't return ORM
   objects or raw dicts from endpoints.
9. Use the `get_db` dependency for database sessions. Never create engines or sessions
   ad hoc.

## Configuration and secrets

10. **Never hardcode secrets.** No passwords, API keys, tokens or connection strings in
    source code, tests, docs examples or `alembic.ini`.
11. **Use environment variables for configuration**, read through
    `app.core.config.get_settings()`. Add every new setting to `Settings` and to
    `backend/.env.example` with a safe placeholder value.
12. Never commit `.env` files. Only `.env.example` files belong in git.

## Database

13. **Use Alembic for all database schema changes.** Never change the schema by hand or
    with `Base.metadata.create_all()`. Import new models in `app/models/__init__.py`,
    autogenerate a migration, review it, and make sure `alembic check` passes.
14. Migrations must be reversible (`downgrade()` implemented) unless a documented reason
    says otherwise.

## Testing

15. **Write tests for important business logic.** Unit tests go under `backend/tests/`
    and must not need external services. Tests that need PostgreSQL or other services
    are marked `@pytest.mark.integration`.
16. Before finishing a change, run `pytest` (and `pytest -m integration` for DB changes);
    run `npm run build` and `npm run lint` for frontend changes. Report failures honestly.

## AI / RAG (future phases)

17. **Preserve source metadata in RAG.** Every stored chunk and every retrieved passage
    must keep its origin (document ID, file name, page number(s), chunk position).
    Answers built from documents must be able to cite those sources.
18. **Never silently mix document knowledge and external web knowledge.** Every answer
    must make its source clear: from the user's documents, from web search, or from
    both, with each part labelled. Web fallback must be explicit, not hidden.
19. Keep LLM, embedding and search providers behind service interfaces so they can be
    swapped. Don't call provider SDKs directly from route handlers.
