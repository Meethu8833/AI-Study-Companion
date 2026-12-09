# AI Architecture (planned, NOT implemented)

Status: **design notes only.** Nothing in this document exists in code yet. It records
the principles future AI work must follow and the open decisions still to make. Any
concrete choice (provider, model, vector store) needs approval and an entry in
`decisions.md`.

Phase 3 delivered the *upload* half of step 1 below — storage, validation and the
`documents` table — and nothing else. Extraction, chunking and embedding remain unbuilt.
What Phase 3 already provides for them (`page_count`, `checksum`, `original_filename`, a
widening `status` column, and a streaming storage interface) is listed under "Phase 4
integration" in [document-management.md](document-management.md).

## Planned capabilities

1. **Document ingestion**: upload PDF *(built, Phase 3)* → extract text (per page) →
   split into chunks → embed → store with metadata *(all Phase 4)*.
2. **Retrieval-augmented tutor (RAG)**: retrieve relevant chunks for a question, answer
   grounded in them, and cite sources.
3. **Quizzes and flashcards**: generated from retrieved document content.
4. **Progress tracking**: record answers and review history (not an AI feature, but
   uses its output).
5. **Web-search fallback**: used when the documents don't cover a question, always
   clearly labelled.

## Non-negotiable principles

### 1. Preserve source metadata

Every chunk must carry at least:

| Field | Purpose |
|---|---|
| document ID | which uploaded document |
| original file name | human-readable citation |
| page number(s) | citation and "open at page" |
| chunk index / character offsets | stable ordering and deduplication |
| owner (user ID) | isolation between users |

This metadata must survive every step (chunking → storage → retrieval → prompt →
response) so answers can cite exact sources.

### 2. Never silently mix document and web knowledge

- Each answer has an explicit **source type**: `documents`, `web`, or `mixed`.
- In a `mixed` answer, each part is attributed separately. Web content is never
  presented as coming from the user's documents.
- The fallback to web search is a visible step (and may need user consent), not a
  hidden retry.
- Web results keep their own metadata (URL, title, retrieval time).

### 3. Keep providers swappable

LLM, embedding and web-search providers sit behind interfaces in `app/services/`.
Route handlers never call provider SDKs directly.

### 4. Grounding over fluency

When retrieved context is insufficient, the tutor says so (and may offer the labelled
web fallback) rather than inventing an answer.

## Open decisions

| Decision | Options to evaluate |
|---|---|
| LLM provider / model | hosted API vs. local model |
| Embedding model | hosted vs. local, dimension size |
| Vector store | `pgvector` in the existing PostgreSQL vs. a dedicated store |
| PDF extraction | text-layer extraction library; OCR for scanned PDFs. pypdf is already a dependency and can extract text; faster alternatives such as PyMuPDF carry an AGPL/commercial licence question that D-024 deliberately left open |
| Chunking strategy | size, overlap, page-boundary handling |
| Background processing | how long-running ingestion jobs run. Nothing exists yet: Phase 3 introduced no Celery or Redis, and the choice interacts with Phase 3's single-instance local storage — a worker on another host cannot read local files |
| Web search provider | API choice, rate limits, cost |
| Evaluation | how to measure answer grounding and citation accuracy |
