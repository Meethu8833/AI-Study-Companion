"""Document business logic: upload, listing, rename, delete and read access.

Framework-free (no FastAPI import). Functions take a SQLAlchemy session plus typed
arguments and commit their own unit of work, like ``services/auth.py``.

Consistency strategy (the important part)
-----------------------------------------

A PostgreSQL transaction and a filesystem write **cannot** be one atomic operation. There
is no two-phase commit between them, so every ordering leaves one window. The ordering
chosen here makes the only possible inconsistency the harmless one:

**Upload** writes the file first, then inserts the row, then commits.

- If the insert or commit fails (including losing the duplicate-checksum race), the file
  we just wrote is deleted in compensation — but only after confirming that no row claims
  it. A failed ``commit()`` does not prove a rollback: a connection lost while the server
  was committing raises an exception over a transaction that *did* commit. Compensation
  therefore checks for the row (by its unique ``storage_key``) and keeps the bytes
  whenever the row exists or the outcome cannot be determined. Deleting them in that case
  would create the one state this ordering exists to avoid: a visible row with no bytes.
- If the process is killed between the storage write and the commit, an *orphaned file*
  remains: bytes on disk that no row references. That wastes space and nothing else — it
  is unreachable, because every read path starts from a database row. The reverse order
  (row first) would instead produce a row pointing at bytes that do not exist, which the
  user sees as a broken document in their library. An invisible orphan is strictly better
  than a visible broken record.

**Delete** removes the row and commits first, then deletes the file.

- If the file deletion fails after the commit, the result is again an orphaned file, not a
  row referencing missing bytes. The deletion is reported as successful because, from the
  user's point of view, it was: the document is gone from their library and unreachable.
- Deleting the file first would mean a failed commit left a row whose bytes are gone.

**Remaining limitation.** Neither window is closed by this code, and a crash at exactly
the wrong moment leaks disk space. Phase 3 does not include a reconciliation job; see
"Known limitations" in ``docs/document-management.md`` for the planned sweep (list storage
keys, left-join against ``documents``, delete orphans older than a safety margin).

Ownership
---------

Every query filters on ``user_id`` in the WHERE clause, so a document belonging to another
user is not "found and then rejected" — it is never selected at all. A missing document
and someone else's document therefore produce the same 404, revealing nothing about what
other users have uploaded.
"""

import logging
import math
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from sqlalchemy import Select, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.document import PDF_MIME_TYPE, STATUS_UPLOADED, Document
from app.schemas.document import DocumentSort
from app.storage.base import DocumentStorage, FileNotFoundInStorageError

CHECKSUM_UNIQUE_CONSTRAINT = "uq_documents_user_id_checksum"
STORAGE_KEY_UNIQUE_CONSTRAINT = "uq_documents_storage_key"

#: Module logger. The only thing logged here is a storage-cleanup failure, which would
#: otherwise be invisible: the API reports the operation as the success it is.
logger = logging.getLogger(__name__)

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


class DocumentNotFoundError(Exception):
    """No document with this ID is owned by this user (missing or owned by someone else)."""


class DuplicateDocumentError(Exception):
    """This user has already uploaded a file with identical content."""

    def __init__(self, existing: Document) -> None:
        super().__init__("This document has already been uploaded.")
        #: The user's own existing document, so the API can point them at it. Always one of
        #: their own rows: the constraint is scoped to the owner, so this can never be
        #: another user's document.
        self.existing = existing


class DocumentStorageMissingError(Exception):
    """The row exists but its stored bytes do not (see "Remaining limitation" above)."""


@dataclass(frozen=True)
class DocumentContent:
    """An openable document, ready to be returned as a response."""

    document: Document
    #: Set when the backend can expose a local path (FileResponse can then use sendfile).
    path: Path | None
    #: Always available: a chunked iterator over the bytes.
    stream: Iterator[bytes]


# --------------------------------------------------------------------------------------
# Reads
# --------------------------------------------------------------------------------------


def _owned(user_id: uuid.UUID) -> Select[tuple[Document]]:
    """Base SELECT restricted to one owner. Every read path starts here."""
    return select(Document).where(Document.user_id == user_id)


def get_owned_document(db: Session, *, user_id: uuid.UUID, document_id: uuid.UUID) -> Document:
    """Load one document the user owns, or raise ``DocumentNotFoundError``.

    Ownership is part of the query, not a check afterwards, so there is no code path that
    has another user's row in hand.
    """
    document = db.scalar(_owned(user_id).where(Document.id == document_id))
    if document is None:
        raise DocumentNotFoundError
    return document


def list_documents(
    db: Session,
    *,
    user_id: uuid.UUID,
    page: int = 1,
    page_size: int = DEFAULT_PAGE_SIZE,
    search: str | None = None,
    sort: DocumentSort = DocumentSort.CREATED_DESC,
) -> tuple[list[Document], int]:
    """One page of the user's documents plus the total match count.

    ``search`` is a case-insensitive substring match on the title. The user's input is
    passed as a bound parameter and its LIKE metacharacters are escaped, so a title
    containing ``%`` or ``_`` matches literally and no input can widen the search.
    """
    page = max(1, page)
    page_size = min(max(1, page_size), MAX_PAGE_SIZE)

    statement = _owned(user_id)
    count_statement = select(func.count()).select_from(Document).where(Document.user_id == user_id)

    normalized_search = (search or "").strip()
    if normalized_search:
        escaped = normalized_search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        # ilike() is PostgreSQL's case-insensitive LIKE; the ix_documents_user_id_title_lower
        # index supports the lower(title) ordering that goes with it.
        condition = Document.title.ilike(pattern, escape="\\")
        statement = statement.where(condition)
        count_statement = count_statement.where(condition)

    total = db.scalar(count_statement) or 0
    statement = statement.order_by(*_order_by(sort)).limit(page_size).offset((page - 1) * page_size)
    return list(db.scalars(statement)), total


def _order_by(sort: DocumentSort) -> tuple[object, ...]:
    """Columns for ORDER BY, always ending in a unique tiebreaker.

    Without the trailing ``Document.id`` two documents sharing a title (or a created_at,
    or a size) could come back in either order between two queries, so the same row could
    show up on two pages or on none even against an unchanging table. The tiebreaker makes
    the order **total**, which removes that cause.

    **It does not make offset pagination immune to concurrent modification, and nothing
    here claims it does.** Offsets are positional: if a document is inserted or deleted
    earlier in the order while the user is paging, every later row shifts, so a row can
    still be skipped or repeated across two requests. A total order fixes ties; it cannot
    fix a moving window. Eliminating that needs keyset (cursor) pagination, which is not a
    Phase 3 change — the practical impact here is a user's own library shifting under their
    own concurrent upload or delete, and the list is refetched after any such action.
    """
    columns: dict[DocumentSort, tuple[object, ...]] = {
        DocumentSort.CREATED_DESC: (Document.created_at.desc(),),
        DocumentSort.CREATED_ASC: (Document.created_at.asc(),),
        DocumentSort.TITLE_ASC: (func.lower(Document.title).asc(),),
        DocumentSort.TITLE_DESC: (func.lower(Document.title).desc(),),
        DocumentSort.SIZE_DESC: (Document.file_size.desc(),),
        DocumentSort.SIZE_ASC: (Document.file_size.asc(),),
    }
    return (*columns[sort], Document.id.desc())


def page_count(total: int, page_size: int) -> int:
    """Number of pages for a total, 0 when there is nothing to show."""
    if total <= 0:
        return 0
    return math.ceil(total / max(1, page_size))


def open_document(
    db: Session,
    storage: DocumentStorage,
    *,
    user_id: uuid.UUID,
    document_id: uuid.UUID,
) -> DocumentContent:
    """Load a document the user owns together with a way to read its bytes.

    Raises ``DocumentNotFoundError`` when it is not theirs, and
    ``DocumentStorageMissingError`` when the row exists but the file does not.

    A concurrent delete between the row lookup and the read shows up as
    ``FileNotFoundInStorageError``, which is reported the same way: by then the document
    really has been deleted, and a 404 is the honest answer.
    """
    document = get_owned_document(db, user_id=user_id, document_id=document_id)
    try:
        stream = storage.open_stream(document.storage_key)
    except FileNotFoundInStorageError:
        raise DocumentStorageMissingError from None
    return DocumentContent(
        document=document,
        path=storage.resolve_for_response(document.storage_key),
        stream=stream,
    )


def find_by_checksum(db: Session, *, user_id: uuid.UUID, checksum: str) -> Document | None:
    """The user's existing document with this content, if any. Scoped to the owner."""
    return db.scalar(_owned(user_id).where(Document.checksum == checksum))


# --------------------------------------------------------------------------------------
# Writes
# --------------------------------------------------------------------------------------


def create_document(
    db: Session,
    storage: DocumentStorage,
    *,
    user_id: uuid.UUID,
    title: str,
    original_filename: str,
    source: BinaryIO,
    size: int,
    checksum: str,
    page_count_value: int,
    mime_type: str = PDF_MIME_TYPE,
) -> Document:
    """Store a validated PDF and record it, or raise and leave nothing behind.

    ``source`` must be positioned at the start and contain exactly the validated bytes.

    Order and compensation are described at the top of this module. In short: file first,
    row second, and any failure after the file exists deletes that file before raising.
    """
    # Cheap pre-check so the common duplicate case never writes a file at all. It is not
    # the guarantee: two simultaneous uploads can both pass it, and the unique constraint
    # below is what actually decides.
    existing = find_by_checksum(db, user_id=user_id, checksum=checksum)
    if existing is not None:
        raise DuplicateDocumentError(existing)

    storage_key = storage.generate_key(owner_id=str(user_id), suffix="pdf")
    source.seek(0)
    storage.save(storage_key, source)

    document = Document(
        user_id=user_id,
        title=title,
        original_filename=original_filename,
        storage_key=storage_key,
        mime_type=mime_type,
        file_size=size,
        checksum=checksum,
        page_count=page_count_value,
        status=STATUS_UPLOADED,
    )
    db.add(document)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        # Compensate: the bytes are written but no row owns them, so remove them now
        # rather than leaving an orphan for a future reconciliation sweep.
        #
        # An IntegrityError is raised by the server *rejecting* the statement, so unlike a
        # connection failure it does prove nothing was committed. The absence check is
        # still applied, because it costs one indexed lookup and keeps a single rule for
        # every failure path: never delete bytes a row might still reference.
        if _row_is_absent(db, storage_key):
            _discard_stored_file(storage, storage_key)
        if _violated_constraint(error) == CHECKSUM_UNIQUE_CONSTRAINT:
            # A concurrent upload of the same content won the race. Report it as the
            # duplicate it is, pointing at the row that won.
            winner = find_by_checksum(db, user_id=user_id, checksum=checksum)
            if winner is not None:
                raise DuplicateDocumentError(winner) from None
        raise
    except Exception:
        # Any other failure (lost connection, constraint we did not anticipate): never
        # report success, and clean up the file — but only once we know the row is really
        # not there.
        #
        # A failed commit does NOT prove the transaction rolled back. If the server
        # committed and the acknowledgement was lost on the way back (connection reset
        # during COMMIT), the row exists while we hold an exception. Deleting the file
        # then would produce exactly the state this ordering exists to prevent: a visible
        # row pointing at bytes that are gone. So the outcome is resolved first, and the
        # file is kept whenever the row might have survived.
        db.rollback()
        if _row_is_absent(db, storage_key):
            _discard_stored_file(storage, storage_key)
        raise

    db.refresh(document)
    return document


def rename_document(
    db: Session,
    *,
    user_id: uuid.UUID,
    document_id: uuid.UUID,
    title: str,
) -> Document:
    """Change a document's title.

    A single-row UPDATE. The stored file is untouched: ``storage_key`` has nothing to do
    with the title, so a rename cannot leave the file and the metadata disagreeing.
    """
    document = get_owned_document(db, user_id=user_id, document_id=document_id)
    document.title = title
    db.commit()
    db.refresh(document)
    return document


def delete_document(
    db: Session,
    storage: DocumentStorage,
    *,
    user_id: uuid.UUID,
    document_id: uuid.UUID,
) -> bool:
    """Delete a document the user owns. Returns whether stored bytes were removed.

    Row first, then the file (see the module docstring). ``storage_key`` is read before the
    row is deleted, because the object is expired after the commit.

    A storage failure after the commit is not raised: the document is already gone from the
    user's library and unreachable, so reporting an error would be wrong and would invite a
    retry that cannot succeed. It returns False instead, which the response reports.
    """
    document = get_owned_document(db, user_id=user_id, document_id=document_id)
    # Captured now: after db.commit() the instance is detached and its attributes are gone.
    storage_key = document.storage_key

    db.delete(document)
    db.commit()

    return _discard_stored_file(storage, storage_key)


def _row_is_absent(db: Session, storage_key: str) -> bool:
    """Whether no document row claims ``storage_key`` — i.e. the bytes are safe to delete.

    Answers the one question compensation needs: did the insert really not happen? A
    failed ``commit()`` does not settle it, because a connection lost while the server was
    committing raises an exception over a transaction that did commit.

    ``storage_key`` is unique (``uq_documents_storage_key``) and freshly generated from
    ``uuid4``, so exactly one row can ever claim it: this one. A hit therefore means the
    insert survived and the file must be kept.

    Returns False — keep the file — whenever the answer cannot be established, which is
    the safe direction. Keeping an orphaned file wastes disk; deleting a live document's
    bytes breaks the document. The orphan is what the planned reconciliation sweep is for.
    """
    try:
        return db.scalar(select(func.count()).select_from(Document).where(Document.storage_key == storage_key)) == 0
    except Exception:
        # The session is unusable (the typical case when the connection dropped), so the
        # outcome is genuinely unknown. Keep the bytes.
        return False


def _discard_stored_file(storage: DocumentStorage, storage_key: str) -> bool:
    """Best-effort file removal. Never raises.

    Used both for compensating a failed upload and for completing a delete. In both cases
    the database is already in its intended final state, so a storage error must not turn
    into a failed request: it would misreport an operation that did succeed. The cost of
    swallowing it is an orphaned file, which the planned reconciliation sweep collects.

    The failure is **logged** rather than discarded silently. Without that, an orphaned
    file would leave no trace in the response (which reports success by design) or
    anywhere else, and a future reconciliation would have nothing to work from. The log
    record carries the storage key and the exception type only: the key is an opaque
    uuid4-derived locator that encodes neither the owner nor the filename, and the
    exception message is left out because a filesystem error can embed an absolute path.
    """
    try:
        return storage.delete(storage_key)
    except Exception as error:
        logger.warning(
            "Could not delete stored file for key %s (%s); it is now an orphaned file "
            "and needs reconciliation.",
            storage_key,
            type(error).__name__,
        )
        return False


def _violated_constraint(error: IntegrityError) -> str | None:
    """The name of the constraint a psycopg IntegrityError violated, when it says."""
    return getattr(getattr(error.orig, "diag", None), "constraint_name", None)
