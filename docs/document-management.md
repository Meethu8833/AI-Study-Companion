# Document Management

Status: **Phase 3, complete and verified (2026-12-09).** A private per-user PDF library:
upload, list, search, preview, download, rename and delete. No text extraction, chunking,
embeddings or OCR — those are Phase 4.

## Contents

- [Upload architecture](#upload-architecture)
- [Database schema](#database-schema)
- [API endpoints](#api-endpoints)
- [File validation](#file-validation)
- [Duplicate detection](#duplicate-detection)
- [Storage abstraction](#storage-abstraction)
- [File lifecycle and consistency](#file-lifecycle-and-consistency)
- [Ownership enforcement](#ownership-enforcement)
- [Preview and download](#preview-and-download)
- [Frontend](#frontend)
- [Environment variables](#environment-variables)
- [Local storage setup](#local-storage-setup)
- [Testing](#testing)
- [Known limitations](#known-limitations)
- [Outstanding manual verification](#outstanding-manual-verification)
- [Required before deployment](#required-before-deployment)
- [Phase 4 integration](#phase-4-integration)

## Upload architecture

One request per file. The frontend sends several in parallel (at most two) rather than one
multi-file request, so a single rejected file cannot fail a whole batch.

```
browser                     FastAPI                          disk            PostgreSQL
   │                           │                               │                  │
   │ POST /documents           │                               │                  │
   │ multipart, 1 file ───────▶│ BodySizeLimitMiddleware       │                  │
   │                           │   counts bytes, 413 if over   │                  │
   │                           │ CurrentUser (bearer JWT)      │                  │
   │                           │ stream → SpooledTemporaryFile │                  │
   │                           │   SHA-256 incrementally       │                  │
   │                           │   stop at the size limit      │                  │
   │                           │ validate: signature, pypdf,   │                  │
   │                           │   encryption, page count      │                  │
   │                           │ storage.save() ──────────────▶│ atomic rename    │
   │                           │ INSERT documents ─────────────────────────────── ▶│
   │                           │   on failure: delete the file │                  │
   │◀── 201 + metadata ────────│                               │                  │
```

Blocking work (hashing, PDF parsing, filesystem writes) runs in a worker thread via
`anyio.to_thread.run_sync`. The handlers are `async def` so they can stream the body, but
nothing CPU- or IO-bound executes on the event loop, where it would stall every other
request for the duration of a 50 MB upload.

### The request-body limit

`app/api/body_limit.py` is middleware, not a dependency, and this is deliberate.

Starlette's `MultiPartParser` has **no per-file size limit**: there is no `max_file_size`
attribute or constructor argument. `max_part_size` (1 MiB) bounds non-file *fields*, and
`spool_max_size` (1 MiB) is only the point at which a file part stops being buffered in
memory and starts being written to a `SpooledTemporaryFile` — with no cap on how much is
written. The parser runs when the endpoint awaits `UploadFile`, so endpoint-level
validation happens *after* an arbitrary amount has already landed in the temporary
directory. A client sending a 10 GB body would fill the disk before any validation ran.

`BodySizeLimitMiddleware` wraps `receive()` and counts bytes as they arrive, aborting the
request the moment it passes the limit. It also refuses an honestly-oversized
`Content-Length` without reading the body at all. It is applied to every request, not only
uploads, and it runs **before authentication**, so an unauthenticated client cannot make
the server spool anything to disk. The CORS middleware is added after it, so it ends up
outermost and a 413 still carries the headers a browser needs in order to read it.

`Content-Length` alone is not sufficient: it is client-supplied and a chunked request has
none. The limit is therefore enforced on bytes actually received, and again while the file
is copied into its temporary file.

#### Two different limits: the file, and the whole request

These are not the same number, and conflating them is what makes a size limit reject files
that should pass:

| Limit | Value | Applies to |
|---|---|---|
| **PDF file size** | `MAX_UPLOAD_SIZE_BYTES` (50 MiB) | the file's own bytes, counted while streaming into the temporary file (`stream_to_temp_file`) |
| **Whole multipart request** | `MAX_UPLOAD_SIZE_BYTES` + `overhead_allowance` (8 KiB) | every byte of the request body, counted in `BodySizeLimitMiddleware` |

A multipart body is not just the file. It also carries the boundary delimiters, a
`Content-Disposition` header per part (including the filename), a `Content-Type` per part,
the optional `title` field and the trailing CRLFs. Measured on a browser-style body with a
255-character filename, that framing is about **440 bytes**, rising to roughly **780
bytes** when a 255-character `title` field is also sent.

So a file of *exactly* 50 MiB produces a request body slightly **larger** than 50 MiB. If
the middleware enforced the file limit on the whole body, that file would be rejected for
its framing. The `overhead_allowance` (8 KiB — an order of magnitude above the measured
worst case, so no realistic client trips it) exists precisely to prevent that, which is why
the error the user sees is about their file rather than about protocol framing.

The file limit is still the authoritative one: the allowance only widens the *outer* bound,
and a file that is over the limit is rejected by the byte-counting check in
`stream_to_temp_file` regardless.

#### Reverse-proxy limits must allow for the overhead

A proxy in front of the application sees the **whole request body**, so configuring it with
the bare file limit would make it reject a legitimate 50 MiB upload before the application
ever sees it — and with the proxy's own HTML error page rather than the JSON `413` the
frontend knows how to display. Set the proxy's limit at or above the request limit, not the
file limit:

```nginx
# nginx: must be >= MAX_UPLOAD_SIZE_BYTES + overhead, not == MAX_UPLOAD_SIZE_BYTES.
client_max_body_size 51m;   # 50 MiB file + 8 KiB framing, rounded up
```

```apache
# Apache
LimitRequestBody 53477376   # 51 MiB
```

Traefik, HAProxy, API gateways and cloud load balancers each have an equivalent; the rule
is the same. If the proxy's limit is lower than the application's, the application's limit
becomes unreachable and its 413 (with the CORS headers the browser needs) is never sent.

## Database schema

One table, `documents`. See [database.md](database.md) for the conventions.

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | generated in Python (`uuid4`) |
| `user_id` | `uuid` FK → `users.id` | **`ON DELETE RESTRICT`** (see below) |
| `title` | `varchar(255)` | display name, renameable; defaults to the filename stem |
| `original_filename` | `varchar(255)` | as sent by the client; **never** used as a path |
| `storage_key` | `varchar(255)` | opaque storage locator, **not exposed by the API** |
| `mime_type` | `varchar(127)` | `application/pdf` |
| `file_size` | `bigint` | bytes, measured while streaming |
| `checksum` | `varchar(64)` | hex SHA-256, computed incrementally |
| `page_count` | `integer` | from pypdf, not from the client |
| `status` | `varchar(32)` | only `uploaded` in Phase 3 |
| `created_at`, `updated_at` | `timestamptz` | `server_default now()`, `onupdate` |

Constraints and indexes:

| Name | Purpose |
|---|---|
| `uq_documents_user_id_checksum` | a user cannot upload the same bytes twice; **scoped to the owner**, so two users may upload the same file |
| `uq_documents_storage_key` | one row per stored file, so a successful insert proves nothing else claims those bytes |
| `ck_documents_file_size_positive` | no zero-byte documents |
| `ck_documents_page_count_positive` | no zero-page documents |
| `ck_documents_title_not_blank` | a blank title is not a usable name |
| `ck_documents_original_filename_not_blank` | |
| `ck_documents_checksum_is_sha256_hex` | length 64 |
| `ck_documents_status_known` | `status IN ('uploaded')` |
| `ix_documents_user_id_created_at` | the default listing (this user's documents, newest first) and the ownership filter |
| `ix_documents_user_id_title_lower` | case-insensitive title search and title ordering, per user |

There is no separate `ix_documents_user_id`: `user_id` is the leftmost column of
`ix_documents_user_id_created_at`, which already serves the ownership filter and the
foreign-key lookup.

### Why `ON DELETE RESTRICT` and not `CASCADE`

`CASCADE` would let `DELETE FROM users` succeed and silently drop these rows, leaving
their files on disk with nothing left in the database to say which files to remove — an
unbounded, unidentifiable leak. `RESTRICT` makes the database refuse such a delete, which
forces account deletion to go through a service that removes the stored files first. There
is no account-deletion feature yet; when one is added, it must delete documents (and their
files) before the user row.

### Migration

`2026_11_26_1743-2d2eec0a39e8_add_documents.py`, revising `416180de8ddf`. Verified:
`alembic upgrade head`, `alembic check` (clean), `alembic downgrade -1`, re-upgrade.

`downgrade()` drops the table and both indexes. It deliberately does **not** delete stored
files: a migration knows nothing about the storage backend, and destroying a user's uploads
as a side effect of a schema rollback would be irreversible.

### Future states (Phase 4)

`status` currently accepts only `uploaded`. Phase 4 adds extraction, chunking and
embeddings, which take time and can fail, so it will need states such as `extracting`,
`ready` and `failed`, plus whatever columns the pipeline requires (an error message, a
processed-at timestamp). Because every existing row is `uploaded`, that migration widens
`ck_documents_status_known` without rewriting data, and existing documents stay valid: a
Phase 3 document is simply one whose processing has not been attempted. The API already
publishes `status` as an enum, so clients can switch on it today and a new member is an
additive change.

## API endpoints

All under `/api/v1/documents`, all requiring `Authorization: Bearer <access token>` via
the existing `CurrentUser` dependency. `storage_key` is never returned.

| Method | Path | Success | Notes |
|---|---|---|---|
| POST | `/documents` | `201` document | one PDF, multipart; optional `title` form field |
| GET | `/documents` | `200` page | `page`, `page_size` (≤100), `search`, `sort` |
| GET | `/documents/{id}` | `200` document | |
| PATCH | `/documents/{id}` | `200` document | `{"title": "..."}` only |
| DELETE | `/documents/{id}` | `200` `{id, deleted, storage_deleted}` | |
| GET | `/documents/{id}/download` | `200` PDF | `Content-Disposition: attachment`, filename from the **title** |
| GET | `/documents/{id}/preview` | `200` PDF | `Content-Disposition: inline` |

Error responses:

| Status | When |
|---|---|
| `400` | not a usable PDF: empty, wrong type, corrupt, or encrypted |
| `401` | missing or invalid access token |
| `404` | no such document **or** owned by another user (deliberately the same) |
| `409` | this user already uploaded a file with identical content |
| `413` | over `MAX_UPLOAD_SIZE_BYTES` |
| `422` | malformed id, blank/overlong title, bad `sort`, `page_size` > 100 |
| `503` | storage could not be written or read |

Sorting is a closed allow-list (`DocumentSort`): `-created_at` (default), `created_at`,
`title`, `-title`, `-file_size`, `file_size`. Anything else is a 422, so no client-supplied
string ever reaches an `ORDER BY`.

Ordering always ends in `Document.id` as a tiebreaker. Without it, documents sharing a
title (or a timestamp, or a size) could come back in any order between two queries, and a
row could appear on two pages or on none even against an unchanging table. The tiebreaker
makes the order **total**, which removes that cause.

It does **not** make offset pagination immune to concurrent modification. Offsets are
positional: if a document is inserted or deleted earlier in the sort order while the user
is paging, every later row shifts, so a row can still be skipped or repeated between two
requests. A total order fixes ties; it cannot fix a moving window. Only keyset (cursor)
pagination removes that, and it is deliberately **not** implemented in Phase 3: the window
here is one user's own library moving under their own upload or delete, and the list is
refetched after any such action.

### Example usage

```bash
API=http://localhost:8020/api/v1
TOKEN=$(curl -sS -X POST "$API/auth/login" \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:5173' \
  -d '{"email":"you@example.com","password":"your-password"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')

# Upload
curl -sS -X POST "$API/documents" -H "Authorization: Bearer $TOKEN" \
  -F 'file=@notes.pdf;type=application/pdf'

# List, search, sort
curl -sS "$API/documents?page=1&page_size=20&sort=-created_at" -H "Authorization: Bearer $TOKEN"
curl -sS "$API/documents?search=biology" -H "Authorization: Bearer $TOKEN"

# Rename, download, delete
curl -sS -X PATCH "$API/documents/$ID" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"title":"Biology Notes"}'
curl -sS -o out.pdf "$API/documents/$ID/download" -H "Authorization: Bearer $TOKEN"
curl -sS -X DELETE "$API/documents/$ID" -H "Authorization: Bearer $TOKEN"
```

Note that `/documents` needs no `Origin` header: the CSRF `Origin` check applies only to
the cookie-authenticated auth endpoints (D-016). Document endpoints authenticate with a
bearer token, which a cross-site page cannot attach.

## File validation

`app/services/pdf_validation.py`. In order:

1. **Filename** — stripped of any directory component (both `/` and `\`), rejected if
   blank, `.`/`..`, over 255 characters, containing control characters or NUL, or without
   a `.pdf` extension. The result is stored as `original_filename` and used for display
   and for deriving the default title; the **download filename comes from the title**
   instead, so a renamed document downloads under its new name (see D-031).
2. **Declared content type** — advisory. `application/pdf`, `application/x-pdf`,
   `application/octet-stream`, `binary/octet-stream` and empty are accepted; an obviously
   wrong one (`image/png`) is rejected only to give a better message. `octet-stream` is
   accepted because several real clients send it for a PDF, and because the checks below
   are what actually decide.
3. **Streaming** — copied into a bounded temporary file in 1 MiB chunks, hashing with
   SHA-256 as it goes. Memory use does not scale with file size. The size limit is enforced
   on bytes read and copying **stops** when it is passed, so an oversized upload is never
   fully written.
4. **Non-empty** — a zero-byte upload is rejected.
5. **Signature** — the real first bytes must be `%PDF-`.
6. **Structure** — pypdf parses the document. Encrypted files are detected (`is_encrypted`)
   and reported as password-protected, which is distinct from corrupt because the user can
   act on it. Anything unparseable is rejected.
7. **Page count** — must be ≥ 1 and ≤ `MAX_PDF_PAGES`.

A file whose name and content type both claim PDF but whose bytes are not is rejected at
step 5 or 6, and nothing is stored.

### Parser safety

pypdf is a parser, not a renderer or an interpreter. It reads the object graph; it does not
evaluate `/JavaScript`, follow `/OpenAction`, open `/EmbeddedFile` attachments or execute
embedded programs. This code only asks it for `is_encrypted` and `len(reader.pages)`.

Resource limits applied: the file is already bounded to 50 MiB, `MAX_PDF_PAGES` bounds the
page count, and parsing happens in a worker thread. `RecursionError` and `MemoryError` are
caught alongside the parser's own errors, because a crafted object graph can provoke deep
recursion or a large allocation.

**Remaining risk**: a crafted PDF could still make pypdf consume significant CPU or memory
within those bounds (an algorithmic-complexity denial of service). There is no per-request
CPU or memory cap and no process isolation. See
[Required before deployment](#required-before-deployment).

### Dependency choice: pypdf, not PyMuPDF

PyMuPDF was proposed. Its PyPI metadata declares *"Dual Licensed - GNU AFFERO GPL 3.0 or
Artifex Commercial License"*. AGPL-3.0 is network copyleft: serving users from a backend
that links it triggers source-disclosure obligations for the combined work, or requires
purchasing a commercial licence. That is a significant commitment and was not made
silently.

**pypdf 7.1.1** is BSD-3-Clause, pure Python (no native build), and `requires_python
>=3.10`, matching this project's Python 3.10.12. It does everything this phase needs.
PyMuPDF's real advantages — fast text extraction and rendering — are Phase 4 concerns, and
that decision can be taken then, on its merits, with the licence question explicit.
Recorded as D-024.

## Duplicate detection

Scoped to the owner, by SHA-256 of the file content.

- A cheap `SELECT` before storing anything handles the common case without writing a file.
- The `uq_documents_user_id_checksum` constraint is the actual guarantee. Two simultaneous
  uploads of the same bytes can both pass the pre-check; exactly one `INSERT` succeeds, and
  the loser gets `DuplicateDocumentError` **and deletes the file it had already written**,
  so the end state is one row and one file. This is covered by a real two-thread test.
- The 409 message names the user's **own** existing document. Because the constraint is
  per-user, that can never be someone else's.
- Detection is never global. A global constraint would tell a user that *somebody* has
  already uploaded a given file, which leaks the existence of other users' documents.
  Uploading a file another user already has looks completely ordinary.

## Storage abstraction

`app/storage/`:

- `base.py` — `DocumentStorage`, an ABC with `generate_key`, `save`, `open_stream`,
  `delete`, `exists`, `size`, `resolve_for_response`. A storage key is an **opaque string**
  and reads are **streams**, so the interface says nothing about paths or directories and
  an object-storage backend can implement it without the service changing.
  `resolve_for_response` returns `Path | None`: a local backend can offer a path (letting
  `FileResponse` use `sendfile`), and anything else returns `None` so the caller streams.
- `local.py` — `LocalDocumentStorage`, the only Phase 3 backend.
- `__init__.py` — `get_document_storage()`, cached. Adding a second backend is a change to
  this one function; callers depend on `DocumentStorage`.

It is exposed to endpoints as the `Storage` dependency in `app/api/deps.py`, so tests
redirect it with `app.dependency_overrides` exactly as they redirect `get_db`.

### Local filesystem backend

Layout: `<root>/<aa>/<bb>/<uuid4-hex>.pdf`, where `aa`/`bb` are the first two byte-pairs of
the UUID. The fan-out keeps any one directory from growing to millions of entries.

Safety properties, enforced in the backend rather than trusted of callers:

- **Keys come from `uuid4` only.** A user-supplied filename never reaches the filesystem,
  so there is nothing to sanitize and no encoding trick to get wrong. `generate_key` takes
  no filename parameter at all — a structural guarantee, not a convention.
- **Keys do not encode the owner**, so a path never reveals who owns a file.
- **Every key is validated** against a strict pattern (`^[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{32}(\.[a-z0-9]{1,16})?$`),
  which rejects `..`, absolute paths, backslashes, NUL bytes and anything else by
  construction — *and* the resolved absolute path is re-checked to be inside the resolved
  root, which also catches a symlinked parent directory redirecting outside it.
- **Writes are atomic**: a temporary file in the same directory, `fsync`, then
  `os.replace`. A crash leaves either nothing or the complete file, never a half-written one
  that would fail its checksum later. The temporary file is removed on every failure path,
  so no `.part` artifact is left behind.
- **Overwrites are refused.** Silently replacing another document's bytes would be
  unrecoverable.
- **`O_NOFOLLOW` on reads**, so a symlink planted inside the storage root cannot be used to
  read an arbitrary file. `resolve_for_response` returns `None` for a symlink, so one is
  never handed to `FileResponse` either.
- **Permissions are explicit**: root `0700`, files `0600`, set with `chmod` rather than left
  to the umask.
- **Copying streams** in fixed-size chunks, so a 50 MiB file is never held in memory whole.
- **`delete` is idempotent** — a missing object is a success, so a retried deletion cannot
  fail on its second attempt.

### Never served statically

Nothing in `app/main.py` mounts the storage directory (there is a test asserting the app has
no `StaticFiles` mount at all). The only way to read a stored file is through an
authenticated, ownership-checked endpoint. The default root is `backend/var/documents`,
outside `frontend/public` and `frontend/dist`, so Vite never publishes it; a test asserts
the configured root is not inside a served directory.

## File lifecycle and consistency

**A PostgreSQL transaction and a filesystem write cannot be one atomic operation.** There
is no two-phase commit between them, so every ordering leaves a window. The orderings here
are chosen so the only possible inconsistency is the harmless one.

### Upload: file first, then row

1. `storage.save()` writes the bytes.
2. `INSERT` + `COMMIT`.
3. If the insert or commit fails — including losing the duplicate-checksum race — the
   file just written is **deleted in compensation**. The user gets an error and nothing is
   left behind.

#### A failed commit does not prove a rollback

Compensation does **not** delete the file on the strength of the exception alone. PostgreSQL
can commit a transaction and then lose the connection before the acknowledgement arrives,
which surfaces in the application as an error over a transaction that *did* commit. Deleting
the file there would leave the surviving row pointing at bytes that no longer exist — the
precise state this ordering exists to prevent.

So before deleting anything, the service looks the row up by its **unique `storage_key`**
(`uq_documents_storage_key`, freshly generated from `uuid4`, so only this insert could ever
claim it):

| Outcome of the lookup | Action | Result |
|---|---|---|
| no row claims the key | delete the file | clean failure, nothing left behind |
| a row claims the key | **keep the file** | the commit actually succeeded; the document is intact |
| the lookup itself fails (session unusable) | **keep the file** | outcome unknown, so an orphan is preferred to a broken document |

This deliberately makes an orphaned file *more* likely than unconditional deletion would.
That is the intended trade: an orphan is invisible to users and costs only disk, while a
row without bytes is a document the user can see and cannot open.

If the process dies between (1) and (2), an **orphaned file** remains: bytes that no row
references. That wastes disk and nothing else, because every read path starts from a
database row, so the file is unreachable. The reverse order would instead leave a row
pointing at bytes that do not exist — a visibly broken document in the user's library. An
invisible orphan is strictly better than a visible broken record.

### Delete: row first, then file

1. `DELETE` + `COMMIT` (the storage key is read **before** the commit, since the instance
   is expired afterwards).
2. `storage.delete()`.

A storage failure after the commit is **not** raised: the document is already gone from the
user's library and unreachable, so reporting an error would misreport an operation that did
succeed and would invite a retry that cannot help. The response carries
`storage_deleted: false` instead.

Note what that flag does and does not tell a caller. `false` covers **two** situations and
does not distinguish them: the file was already missing (nothing dangling), or removing it
failed and an **orphaned file** is now on disk. Both need no action from the user and both
are reported as success, which is why they share a value. The second needs an operator, so
the failure is **logged** with the storage key and the exception type — without it an
orphan would be recorded nowhere at all, since the response reports success by design. The
log line is deliberately free of the filesystem path and the owner: a storage key is an
opaque `uuid4`-derived locator. Deleting
the file first would mean a failed commit left a row whose bytes were gone.

### Other cases

- **Rename** is a single-row `UPDATE`. `storage_key` is independent of the title, so a
  rename cannot leave the file and the metadata disagreeing, and the stored file is never
  renamed or moved.
- **A missing stored file** on read is reported as `404` with a message distinct from
  "no such document", so the user knows to re-upload rather than thinking the document
  vanished.
- **A concurrent delete during a read** surfaces as the same `404`: by then the document
  really has been deleted, and that is the honest answer.
- **Deleting another user's file never happens**: the storage key is only ever obtained
  from a row the ownership filter already matched.

### Remaining crash-recovery limitation

Neither window above is closed by this code. A crash at exactly the wrong moment leaks disk
space. Phase 3 includes **no reconciliation job**.

Planned sweep (deferred): list storage keys under the root, left-join against
`documents.storage_key`, and delete orphans older than a safety margin (long enough that an
in-flight upload is never collected — the margin must exceed the maximum request duration).
It must run read-only first and log what it would remove. Nothing should delete a database
row on the basis of a missing file: that direction is a restore problem, not a leak, and is
better surfaced to the user as "please re-upload".

## Ownership enforcement

Every query filters on `user_id` **in the WHERE clause**. A document belonging to another
user is not found-then-rejected; it is never selected. `app/services/document.py` has a
single `_owned(user_id)` helper that every read path starts from.

- The user id comes only from the verified JWT, via `CurrentUser`. A `user_id` in a form
  field or query string is ignored (there is a test that submits one and proves the document
  is assigned to the authenticated user).
- A missing document and another user's document both return the **same 404 body**, so the
  response cannot be used to discover which ids exist.
- `find_by_checksum` is owner-scoped too, so duplicate detection cannot reveal another
  user's documents.

## Preview and download

Same bytes, same checks; only `Content-Disposition` differs (`inline` vs `attachment`).

Headers on both:

| Header | Why |
|---|---|
| `Content-Type: application/pdf` | |
| `X-Content-Type-Options: nosniff` | stops a browser re-interpreting the body as HTML, which would turn a crafted "PDF" into stored XSS on the API origin |
| `Cache-Control: private, no-store, max-age=0, must-revalidate` | keeps a private document out of shared caches and the browser disk cache |
| `Content-Security-Policy: default-src 'none'; object-src 'none'; frame-ancestors 'none'` | limits what a viewer plugin rendering in this origin's context could reach |
| `Referrer-Policy: no-referrer` | keeps the document URL out of onward referrers |

`Content-Disposition` is built safely: an ASCII-only, punctuation-stripped `filename` for
old clients plus a percent-encoded `filename*` (RFC 5987/6266) for the real name. A
filename containing quotes, semicolons or newlines therefore cannot inject or truncate a
header (there is a test with a hostile filename).

There is **no public or permanent URL**. Both paths require the `Authorization` header on
every request, so neither can be pasted into another tab or shared as a link, and no
internal path is exposed.

### Frontend preview

The viewer is **PDF.js**, rendering each page onto a `<canvas>` in our own origin. It
replaced a sandboxed `<iframe>` that Chrome refused to render at all; the measurement and
the reasoning are in [D-029](decisions.md) and summarised under
[Why the sandboxed viewer failed](#why-the-sandboxed-viewer-failed) below.

**How the bytes get there.** `fetchDocumentBytes` calls `authFetch`, so the access token
travels in the `Authorization` header and **never** in a query string, which would leak
into history, referrers and server logs. The response is read as an `ArrayBuffer` and
handed straight to `getDocument({ data })`. PDF.js is never given a URL. Nothing is
persisted and, for inline rendering, **no object URL is created at all** — so there is no
`blob:` link to revoke, nothing shareable, and nothing that can outlive the component.
(Download and "Open in new tab" still use a short-lived object URL, because the browser
needs a URL for those; both revoke it, and the modal's unmount revokes any that remain.)

**Module layout.** Three files, deliberately separated so the next phase does not need a
redesign:

| File | Owns |
|---|---|
| `src/documents/pdfjs.ts` | The only import of `pdfjs-dist`. Dynamic `import()`, one-time worker configuration, and the security options in a single reviewable function. |
| `src/documents/usePdfViewer.ts` | The lifecycle: load, render, cancel, clean up; page, zoom and fit-to-width state. No layout. |
| `src/components/documents/DocumentPreview.tsx` | The modal chrome, toolbar and keyboard map. No PDF.js objects. |

**Worker architecture.** PDF.js parses and rasterises on a Web Worker, so a large or
hostile document cannot block the UI thread. `GlobalWorkerOptions.workerSrc` is
process-global mutable state, so it is assigned exactly once, inside the memoised dynamic
import — two modules racing to set it is the classic way to get a worker that never
starts. The worker file is emitted as a **local** asset (`pdf.worker.min.mjs?url`,
~1.3 MB) and served from our own origin. It is deliberately not a CDN: that would put a
third party in the execution path of the code parsing users' documents, and would leak to
them that a document was opened. An end-to-end test asserts that opening a preview makes
**no** request to any non-localhost host.

**The worker comes from `legacy/build/`, and this matters (D-034).** The stock
`build/` worker calls `Uint8Array.prototype.toHex()` in its `fingerprints` getter, which
the worker awaits on *every* `getDocument()` before rendering anything. That method is a
2025 TC39 proposal (Chrome 140, Firefox 133, Safari 18.2, Node 25), so on any older engine
the preview died with `n.toHex is not a function` — observed in real Google Chrome. The
`legacy/` worker is the same 5.5.207 build with core-js polyfills inlined, so it supplies
the method itself; its `apiVersion` still matches `pdf.mjs`, so the version check passes.
It does **not** reintroduce dynamic code evaluation: core-js's `Function(...)` sites are a
`require` shim behind its `IS_NODE` guard and a `globalThis` fallback short-circuited by
`globalThis` itself, and the only other one in the shipped chunk is PDF.js's own
`FeatureTest.isEvalSupported` probe — `Function("")` with an empty body in a `try/catch`,
which compiles nothing attacker-controlled and returns `false` under a strict CSP. That
probe is in the modern build too. There is no `new Function` and no `eval(` in the chunk, so
`isEvalSupported: false` and a `script-src` without `unsafe-eval` still hold.

**The main-thread library is the `legacy/` build as well** (D-035). Fixing only the worker
left the preview broken in real Chrome with
`this[#methodPromises].getOrInsertComputed is not a function`: `pdf.mjs` reaches
`Map.prototype.getOrInsertComputed` from `WorkerTransport`'s round-trip cache, from
`PDFPageProxy.render()` (twice — its intent state, and `getOptionalContentConfig()`), and
from `PDFObjects.#ensureObj` for every font and image, plus `Promise.try` and
`Promise.withResolvers` in the `MessageHandler` that carries *all* worker traffic. Those are
core paths, not edge cases. **Keep the two builds matched**: either one alone on `legacy/`
is a half-fix, which is how this shipped broken twice.

**Supported browsers.** The preview's floor is PDF.js 5.5.207's own legacy baseline on both
sides — current Chrome, Edge, Firefox and Safari, *including* versions older than Chrome
140, Firefox 133 and Safari 18.2. Note that bundled Chromium (what Playwright drives) ships
these methods natively, so no browser test can see that class of gap. The guards are the
unit tests `frontend/tests/unit/pdfjs-compat.test.ts` — which checks both import specifiers,
that they are matched, that `apiVersion == workerVersion`, and then, with the native methods
deleted, loads the legacy build and renders a real one-page PDF (asserting a 32-hex
fingerprint and a `fillText` call) — and `pdfjs-compat-control.test.ts`, the negative
control asserting the modern build fails the same load. The control is a separate file
because core-js patches *global* prototypes and ES modules evaluate once per process, so a
file that has already loaded the legacy build would see the modern one succeed.

**Bundle cost.** The library is behind a dynamic `import()`, so it is a separate chunk
fetched only when a preview is first opened — measured at **457 kB** (138 kB gzipped) for
the legacy build, up from 399 kB (118 kB) for the modern one. The main bundle is unchanged
at **265 kB**, so first paint is unaffected and only a user who opens a preview pays the
difference; a static import would have put the whole library in every visitor's first load.
The worker asset is a further ~1,293 kB, also lazy.

#### Features

First page on open, previous/next, direct page entry (clamped to the document, with
non-numeric input rejected), zoom in/out across a bounded ladder (50 %–300 %),
fit-to-width (the default, which re-fits on resize and rotation), a page/total readout,
loading indicators, error states with a retry, download, and open-in-new-tab. The toolbar
wraps rather than overflowing on a phone, and every control has an accessible name;
`Escape` closes, `←`/`→` and `PageUp`/`PageDown` page, `+`/`-` zoom, and all of it is
suppressed while the page-number box has focus so typing a number is not also navigation.

Opening the modal moves focus to its Close button **once**, and nothing afterwards moves
focus again. That is load-bearing: the focus call previously sat in the keyboard effect,
which depends on the per-render `viewer` object, so it re-ran on every render and pulled
focus back to Close mid-interaction — typing a page number then had Enter activate Close
and dismiss the viewer rather than navigate (D-032). Anything added here that focuses an
element needs its own effect with the narrowest dependencies.

#### Memory and resource management

At a 50 MiB upload limit this is not optional, and it is where most of the complexity sits.

- **One render at a time.** Every change — page, zoom, fit, document, close — cancels the
  render in flight before starting another. A monotonic sequence number then discards any
  result that arrives from a cancelled or superseded render, because `cancel()` is a
  request, not an instant stop.
- **The painted page is observable.** `renderedPage` holds the page whose pixels are on the
  canvas, cleared when a render is claimed and set only when that render resolves while
  still owning the canvas; `DocumentPreview` publishes it as `data-rendered-page`. It is
  what distinguishes "a page is drawn" from "a render has been requested" — the two are not
  the same, because resizing the canvas to start a render clears it. Browser tests wait on
  it before sampling pixels (D-032), and a text layer or citation highlight will need the
  same signal to know when it may position itself.
- **On-demand rendering.** Only the current page is ever rasterised; `pdfPage.cleanup()`
  releases its decoded resources after each paint, so page turns do not accumulate.
- **Bounded canvas.** Scale is clamped to the zoom ladder, and the canvas backing store is
  capped at `MAX_CANVAS_PIXELS` (16 Mpx, ~64 MB RGBA). Past a browser's own limit the
  allocation fails *silently* and yields a blank canvas, so the cap is what keeps the page
  visible as much as what keeps memory bounded. A render that would exceed it is done at a
  lower scale and still fills the same CSS box.
- **Teardown.** Unmount aborts the fetch, cancels the render and `destroy()`s the document
  (which owns worker-side memory), in that order — a render holds a page from the
  document. A document whose parse finishes *after* unmount is still destroyed, and never
  reaches the UI.
- **Logout.** Logging out unmounts the tree, which runs exactly that teardown. Tests cover
  logout while loading and while rendering, and assert that no private content is restored
  afterwards, including after a reload.

#### Security

PDFs are untrusted user uploads, and this section is about what the design does and does
not buy.

What is configured, all of it in `src/documents/pdfjs.ts` (full reasoning in
[D-030](decisions.md)):

- **No scripting sandbox is in the bundle.** `enableScripting` is not a `getDocument`
  option in 5.x — it belongs to the stock viewer under `pdfjs-dist/web/`, which loads the
  separate `pdf.sandbox.mjs`. We import neither, so embedded PDF JavaScript has nothing to
  execute it.
- **`annotationMode: DISABLE`** on every render: no links, widgets, form fields or
  attachments are drawn or wired up, so an embedded `/JavaScript`, `/Launch` or `/URI`
  action has no element to attach to and no embedded link is ever opened automatically.
  The value is read from the library's own enum, not hardcoded.
- **`isEvalSupported: false`**, removing `Function(...)` compilation of attacker-controlled
  font and colour-space programs — and what lets a strict `script-src` without
  `unsafe-eval` hold.
- **`enableXfa: false`** and **`docBaseUrl: undefined`**.
- No `innerHTML`/`dangerouslySetInnerHTML` anywhere in the viewer; the page is pixels on a
  canvas. No document content is sent anywhere — parsing is entirely local.
- Ownership enforcement is untouched: every byte still comes from the authenticated,
  owner-scoped `GET /documents/{id}/preview`.

**The trade-off, stated plainly.** The old design handed the file to the *browser's* PDF
viewer, which is process-isolated, sandboxed and among the most heavily fuzzed code in a
browser. We have replaced it with a JavaScript parser running **in our own origin**, where
a successful exploit has our origin in scope. The options above remove the classes of
attack that are configuration (scripting, eval, XFA, annotation actions); they do not
remove parser bugs. **PDF.js does not sanitise PDFs and nothing here makes a malicious PDF
harmless.** Server-side malware scanning and parser isolation remain
[required before deployment](#required-before-deployment).

**The open-in-new-tab fallback** is kept, and its security reviewed. It hands the bytes to
the browser's own viewer via a short-lived `blob:` URL, so for *viewing* it is the safer of
the two paths, not the riskier one. The risk it does carry is that a `blob:` URL inherits
our origin, so an exploit of the browser's viewer would run with our origin in scope;
`rel="noopener noreferrer"` prevents the new tab reaching back through `window.opener`, and
the URL is revoked once consumed, so it is not a durable or shareable link. It is retained
because it is genuinely useful (full-window view, the browser's own search and print) and
because it is the escape hatch if PDF.js ever fails on a file the browser can read.

#### Why the sandboxed viewer failed

The previous implementation was `<iframe sandbox="" src={blobUrl}>`. In Google Chrome it
displayed **"This page has been blocked by Chrome"** and painted nothing. A controlled A/B
in the same browser isolated the cause: `sandbox=""` gives the document an opaque origin,
and Chrome will not start its built-in PDF viewer there. MDN documents the behaviour —
"The `sandbox` attribute can prevent the built-in PDF viewer from loading"
([MDN, `<iframe>`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)).

Dropping `sandbox` would have fixed the rendering by granting an untrusted document our own
origin, which is the opposite of what the attribute was there for. Hence PDF.js.

Worth recording, because it is the more useful lesson: **the automated suite passed
throughout.** It asserted that the frame's `src` was a `blob:` URL, which is equally true
of a frame showing nothing, and bundled Chromium has no PDF plugin, so there were no pixels
to check even in principle. The replacement tests therefore assert that pixels were
actually painted — see [Testing](#testing).

Download is unaffected by any of this: an authenticated fetch, then an object URL on a
temporary `<a download>`, because a plain `<a href>` to the API would carry no
`Authorization` header. Both download buttons — the library's and the viewer's — go through
`src/documents/download.ts`, which names the file from the document **title** and sanitises
it (one `.pdf`, no path separators or control characters, byte-bounded length, never empty).
`Content-Disposition` is built from the same rules server-side and is exposed via CORS, so
a direct API download agrees with the UI. See D-031.

Note that **"Open in new tab" is different**: it hands Chrome's own PDF viewer a bare
`blob:` URL, and that viewer derives its save name from the URL's last path segment — a
UUID — because a Blob carries no filename and no `Content-Disposition`. Saving from inside
that tab therefore yields a UUID-based name, which the `download` attribute cannot
influence. Use the Download button for a correctly named file.

## Frontend

```
src/documents/
  types.ts            Document, list response, sort options, upload-queue item
  api.ts              list/rename/delete/preview/download/upload; retryability rules
  format.ts           file size, dates, page counts; client-side pre-checks
  download.ts         suggested download filename (from the title) + blob download helper
  useUploadQueue.ts   the queue: concurrency 2, retry, cancel, unmount safety
src/components/documents/
  DocumentLibrary.tsx "My Study Materials": search, sort, paging, actions
  DocumentList.tsx    one card per document, with inline rename and delete confirmation
  UploadArea.tsx      drag-and-drop plus a real multi-file <input type="file">
  UploadQueue.tsx     per-file status, progress and errors
  DocumentPreview.tsx authenticated preview modal with Blob-URL lifecycle
```

No new dependency, and no router or state-management library (D-017): state is local React
state, and the list is refetched after any change so what the user sees matches the server.

### Authentication: one system, not two

`fetch` cannot report upload progress, so uploads use `XMLHttpRequest` — but through
`authUpload`, added to the existing `src/auth/session.ts`. It shares that module's
in-memory access token, its **de-duplicated** `refreshAccessToken()` and its `endSession()`.
There is no second token store and no second refresh path.

This matters: an independent refresh path would let two parallel uploads each rotate the
refresh cookie, which the server treats as token theft and answers by revoking the whole
session family (D-014). `authUpload` mirrors `authFetch`'s contract — at most one refresh,
at most one retry on 401, never a loop — and there are tests asserting two parallel uploads
share exactly one refresh.

Tokens are never written to Web Storage or a cookie (asserted in a test).

### Upload queue

- One request per file, at most **two** concurrent.
- Progress comes from real `XMLHttpRequest.upload` progress events. When the browser
  reports no usable total (`lengthComputable` false), the item is marked **indeterminate**
  and the UI shows a pulsing indicator with no `aria-valuenow` — **no percentage is ever
  invented**.
- Client-side type and size checks give immediate feedback; a file that fails them is shown
  as a failure with **no request sent**. The server remains authoritative.
- A valid file succeeds even when another file in the same batch fails.
- **Retry is offered only when it could work.** A 4xx (invalid PDF, duplicate, oversized)
  describes the file, so an identical retry would fail identically and no retry button
  appears. A 5xx, a 408/429 or a transport failure is retryable.
- Repeated clicks cannot start duplicate requests: an item leaves `queued` inside the same
  state update that starts it.
- Cancellation and unmount abort in-flight requests via `AbortController`, and no state is
  written after unmount.

## Environment variables

Added to `backend/.env.example`:

| Variable | Default | Purpose |
|---|---|---|
| `MAX_UPLOAD_SIZE_BYTES` | `52428800` (50 MiB) | largest accepted upload; enforced while streaming |
| `DOCUMENT_STORAGE_ROOT` | `var/documents` | storage directory; relative paths resolve against `backend/` |
| `MAX_PDF_PAGES` | `5000` | reject PDFs with more pages (parser resource guard) |

`DOCUMENT_STORAGE_ROOT` **must not** be inside `frontend/public`, `frontend/dist` or any
directory served as static files. The frontend's displayed limit
(`MAX_UPLOAD_SIZE_BYTES` in `src/documents/api.ts`) mirrors the backend default; if you
change the backend limit, change that constant too, or the UI will advertise the wrong
number. The server is authoritative either way.

## Local storage setup

Nothing to do: the directory is created on first use with mode `0700`.

```bash
# Where uploads will go (relative to backend/)
grep DOCUMENT_STORAGE_ROOT backend/.env

# Inspect it
find backend/var/documents -type f
```

`backend/var/` and `*.part` are gitignored, so no uploaded document or temporary artifact
can be committed.

To reset your local library, delete the rows and the directory together — removing only one
of them produces exactly the inconsistency described above:

```bash
psql "$DATABASE_URL" -c 'TRUNCATE documents;'
rm -rf backend/var/documents
```

### Persistent volumes (deployment)

Local filesystem storage means **the storage root must outlive the process**. Specifically:

- A container must mount `DOCUMENT_STORAGE_ROOT` on a persistent volume. A container
  filesystem is ephemeral: without a volume, every deploy silently loses every uploaded
  document while the database keeps rows pointing at files that no longer exist.
- Running more than one backend instance requires **shared** storage (NFS, EFS) or a move
  to object storage, because an instance can only serve files it can see. This is the main
  reason the storage interface exists.
- The volume needs its own backups, and they must be **consistent with the database dump**:
  restoring one without the other reproduces the orphan/missing-file states above.
- The database and the files must be restored as a pair, or the reconciliation sweep (when
  it exists) will see a mismatch.

## Testing

```bash
# Backend
cd backend
pytest                       # unit: validation, storage, body limit, settings
pytest -m integration        # API, service, migrations (needs PostgreSQL + backend/.env)

# Frontend
cd frontend
npm test                     # unit + component (jsdom; no server)
npm run test:e2e             # real browser, real backend (needs PostgreSQL + Chromium)
npm run build && npm run lint
```

### Fixtures: generated, never committed

Every test PDF is generated — by `pypdf` in the backend (`tests/support/pdfs.py`) and by a
small hand-written generator in the frontend (`tests/e2e/fixtures.ts`, verified to produce
PDFs pypdf accepts with the expected page counts). No binary fixture is committed: there is
nothing to review for safety and nothing that can drift from the parser.

**The size limit is tested by lowering `MAX_UPLOAD_SIZE_BYTES`**, not by building a 50 MiB
file. A valid PDF padded past the lowered limit proves the *size check* rejected it, and a
companion test proves the padded file is accepted when the limit allows — otherwise that
test could pass for the wrong reason.

### Isolation

- Backend integration tests use `<POSTGRES_DB>_test` (D-018) and a **per-test storage
  directory under pytest's `tmp_path`**, injected by overriding `get_document_storage`. The
  configured `DOCUMENT_STORAGE_ROOT` is never read during a test.
- `tests/integration/conftest.py` truncates `documents` explicitly: its `user_id` FK is
  `ON DELETE RESTRICT`, so a `CASCADE` from `users` would not reach it.
- Playwright uses `<POSTGRES_DB>_e2e` plus a throwaway storage directory under the OS
  temporary directory, named with the process id. `global-setup.ts` creates it and removes
  it on teardown, guarded by a check that **refuses to delete anything outside the OS
  temporary directory** — the guard is what makes a recursive delete safe.

**No suite can write to, or delete from, development storage or the development database.**

### Coverage

| Area | Where |
|---|---|
| validation: filenames, content types, signature, structure, encryption, pages, size | `tests/core/test_pdf_validation.py` |
| storage: keys, path traversal, symlinks, atomicity, permissions, idempotent delete | `tests/core/test_storage.py` |
| download filenames: extension, unicode, unsafe characters, reserved names, byte-bounded length, fallback | `tests/core/test_download_filename.py`, `frontend/tests/unit/download-filename.test.ts` |
| the body limit, including that it precedes authentication | `tests/api/test_body_limit.py` |
| API: upload, rejection, duplicates, listing, search, sort, paging, rename, delete, download, preview, headers, cross-user isolation on every endpoint | `tests/integration/test_document_api.py` |
| consistency: DB-failure compensation, storage failure, concurrent duplicates, delete failures, FK restriction | `tests/integration/test_document_service.py` |
| migration: reversibility, constraints, indexes, FK behaviour, `timestamptz` | `tests/integration/test_migrations.py` |
| `authUpload` sharing the session's auth state | `tests/unit/session-upload.test.ts` |
| queue: concurrency, partial batches, retry rules, progress, cancel, unmount | `tests/unit/upload-queue.test.tsx` |
| library: listing, search, paging, rename, delete, preview lifecycle, session expiry | `tests/components/DocumentLibrary.test.tsx` |
| real browser: upload, multi-upload, duplicates, search, rename, preview, download, delete, isolation, mobile | `tests/e2e/documents.spec.ts`, `tests/e2e/mobile.spec.ts` |

## Known limitations

- **PDF rendering happens in our own origin.** PDF.js is a JavaScript parser fed
  untrusted input; the configuration in [Security](#security) removes the configurable
  attack classes (scripting, `eval`, XFA, annotation actions) but not parser bugs, and it
  does **not** sanitise PDFs. Malware scanning and parser isolation are
  [required before deployment](#required-before-deployment).
- **Rendering is verified automatically only as "pixels were painted".** The tests assert
  a non-blank canvas and correct page/zoom behaviour; they cannot establish that a page is
  legible or correctly laid out. That remains a human check — `npm run test:acceptance`.
- **No text layer**, so text cannot be selected or searched in the viewer, and there is no
  citation highlighting yet. Deliberate: it is RAG-phase work (see
  [Phase 4 integration](#phase-4-integration)).
- **No reconciliation job**, so a crash between storing a file and committing its row (or
  between committing a delete and removing the file) leaks disk space. The orphan is
  unreachable, not user-visible. See
  [File lifecycle and consistency](#file-lifecycle-and-consistency).
- **Local filesystem storage only.** Single-instance until the storage root is shared or an
  object-storage backend is added.
- **No upload rate limiting and no per-user storage quota.** An authenticated user can fill
  the disk.
- **No malware scanning.** A stored PDF is whatever the user uploaded.
- **No parser resource isolation.** A crafted PDF can consume CPU or memory inside the size
  and page bounds.
- **Only the text-layer-free checks are done.** Nothing verifies the PDF has extractable
  text, so a scanned-image PDF uploads happily and will need OCR in Phase 4.
- **`page_count` is trusted after upload.** It is never re-derived, so a file replaced out
  of band on disk would leave stale metadata. Nothing in the app replaces files.
- **No account deletion**, so the `ON DELETE RESTRICT` path is untested in production terms:
  deleting a user with documents currently fails at the database (deliberately).
- **No virus-like content checks on the filename** beyond control characters; a name such as
  `invoice.pdf.exe` is rejected, but a plausible-looking misleading name is accepted for
  display.
- **Three oxlint warnings** remain (`react(set-state-in-effect)`), in
  `DocumentLibrary.tsx:110`, `DocumentPreview.tsx:62` and `usePdfViewer.ts:138`. All three
  are **retained deliberately, not suppressed**, and each is explained where it occurs; the
  full reasoning is in [testing.md](testing.md). In `DocumentLibrary.tsx`, `load()` sets the
  loading and error state and is called both from this effect (on `page`/`search`/`sort`
  change) and from three event handlers (rename, delete, upload-finished), where that update
  is plainly correct; the rule cannot distinguish the two callers. Fetching a list is
  synchronisation with an external system — the case the rule's own help text excludes — and
  the alternatives are worse: dropping the reset leaves a stale list visible during the
  request, and splitting the fetch duplicates the error and pagination handling. A
  `key={document.id}` remount was tried for `DocumentPreview.tsx` and **reverted**: making
  the page field's contents depend on render timing destabilised rapid navigation, so `page`
  stays the single source of truth and the field mirrors it. A disable comment would hide
  the rule from future code in those files. Lint exits 0 with no errors.
- **The npm audit limitation recorded in Phase 2 is unchanged**, and no dependency was
  upgraded in this phase.

## Outstanding manual verification

These cannot be settled by the automated suites and are **not** claimed as verified.

| Check | Why automation cannot answer it | How to verify |
|---|---|---|
| A rendered page is **legible and correctly laid out** | the suites can prove a canvas is non-blank and that navigation and zoom re-render, but not that the result reads correctly | run `npm run test:acceptance` and look at the three pages, trying next/previous, the page box, zoom and fit-to-width |
| **Firefox and Safari** | only Chromium is installed for Playwright in this project | open a document in each; PDF.js has no plugin dependency, so the expected result is identical rendering |
| **iOS Safari / Android Chrome** behaviour | no mobile browser engine in CI | open a document on a real device; confirm the page renders, the toolbar is tappable, and download and open-in-new-tab both work |
| The **50 MiB** boundary end to end | the suites deliberately lower `MAX_UPLOAD_SIZE_BYTES` instead of generating 50 MiB files, so the real default is never exercised over HTTP | upload a genuine ~50 MiB PDF through a browser against a production-like proxy, and one slightly over, and confirm a JSON `413` (not the proxy's HTML error) reaches the UI |
| Proxy limits and timeouts | no proxy in the test environment | verify `client_max_body_size` and the upload timeouts against the table in [Required before deployment](#required-before-deployment) |

### Preview rendering in Chrome (measured, and resolved)

**Measured 2026-11-27 in Google Chrome on Linux during a Phase 3 acceptance run, against
the then-current `<iframe sandbox="">` preview. Recorded here because it is the evidence
behind [D-029](decisions.md); the defect itself is fixed.**

What was observed:

- Chrome **did** have a working PDF viewer in that environment
  (`navigator.pdfViewerEnabled === true`), so a blank frame was not a missing plugin.
- The preview modal nevertheless rendered **no PDF content**: Chrome painted its
  "This page has been blocked by Chrome" placeholder inside the frame.
- A controlled A/B in the same Chrome build, same page, same file settled the cause: an
  `<iframe sandbox="" src="...pdf">` is blocked, while an otherwise identical
  `<iframe src="...pdf">` loads Chrome's PDF viewer normally.

Every HTTP-level assertion passed throughout — the authenticated `GET /preview` returned
200 `application/pdf` with `Content-Disposition: inline` — which is exactly why none of
those assertions should have been read as evidence of rendering.

**Resolution.** The iframe was replaced by PDF.js rendering to a canvas
([D-029](decisions.md), [D-030](decisions.md)). Dropping `sandbox` was rejected: it would
have fixed rendering by granting an untrusted document our own origin. The regression
tests were changed to sample the canvas and require non-blank output, so a silently blank
viewer now fails the suite instead of passing it.

`navigator.pdfViewerEnabled` is no longer relevant to the inline preview: PDF.js does not
use a browser plugin. It still governs what the "Open in new tab" fallback shows.

## Required before deployment

In addition to the authentication items in
[authentication.md](authentication.md#required-before-deployment):

| Item | Why |
|---|---|
| **Upload rate limiting** | nothing bounds how often a user uploads; combined with 50 MB files this fills a disk quickly |
| **Per-user storage quota** | no limit on total stored bytes per account |
| **Malicious-file scanning** | stored PDFs are served back to users; a scanner (ClamAV or a service) belongs between validation and storage |
| **Parser resource isolation** | cap CPU/memory for PDF parsing, or move it to a separate process or worker, so one crafted file cannot degrade the API |
| **Reverse-proxy request-size limit** | set `client_max_body_size` (nginx) or the equivalent **at or above the whole-request limit** (`MAX_UPLOAD_SIZE_BYTES` + multipart overhead), not at the file limit — see [Two different limits](#two-different-limits-the-file-and-the-whole-request). Set to exactly 50 MiB it rejects valid 50 MiB uploads, and with the proxy's own HTML error page instead of the JSON 413 the frontend can display |
| **Proxy timeouts** | a 50 MB upload on a slow connection must not hit a default 60 s proxy timeout |
| **Persistent storage volume** | see [Persistent volumes](#persistent-volumes-deployment); without it every deploy loses every document |
| **Storage reconciliation** | the orphan sweep described above |
| **Backup consistency** | database dumps and the storage volume must be restored as a pair |
| **Antivirus/CSP review for preview** | the preview serves untrusted PDFs to browsers; confirm the CSP and `sandbox` posture against the deployment's threat model |

None of these are implemented in Phase 3; implementing them was outside the approved scope.

## Phase 4 integration

What Phase 3 deliberately leaves in place for it:

- **`status` widens**, not changes type — see [Future states](#future-states-phase-4).
- **`page_count` is already recorded**, so chunk metadata can cite page numbers without
  re-parsing (AGENTS.md rule 17 requires document id, file name, page numbers and chunk
  position on every chunk; `documents` already supplies the first three).
- **`checksum` identifies content**, so re-processing can be skipped when a document is
  unchanged, and a chunk set can be tied to the exact bytes it came from.
- **The storage interface returns streams**, so extraction can read a document without
  loading it whole and without knowing where it lives.
- **`original_filename` is preserved** for human-readable citations. (It is deliberately
  *not* the download filename: that follows the renameable title — D-031.)
- **pypdf is already a dependency** and can extract text per page. If Phase 4 needs faster
  extraction or rendering, the PyMuPDF licence question (D-024) must be settled explicitly
  at that point, not assumed.
- **Processing will need to run outside the request.** Phase 3 adds no Celery, Redis or
  background framework (out of scope), so Phase 4 must choose one — and that choice
  interacts with the single-instance local-storage limitation above: a worker on another
  host cannot read local files.
