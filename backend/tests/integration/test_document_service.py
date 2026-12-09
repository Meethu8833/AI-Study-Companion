"""Document service tests: the consistency guarantees that the API tests cannot reach.

These exercise the failure paths described at the top of ``app/services/document.py``:
what happens when the database insert fails after the file is written, when storage
fails, and when two identical uploads race. Each one needs a fault injected into the
middle of an operation, which is why they test the service directly rather than through
HTTP.
"""

import io
import threading
import uuid
from pathlib import Path

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session, sessionmaker

from app.models import Document
from app.services import document as document_service
from app.services.document import (
    DocumentNotFoundError,
    DocumentStorageMissingError,
    DuplicateDocumentError,
)
from app.storage import LocalDocumentStorage, StorageError
from app.storage.base import FileNotFoundInStorageError
from tests.integration.conftest import Account
from tests.support.pdfs import make_pdf

pytestmark = pytest.mark.integration


def _create(
    db: Session,
    storage: LocalDocumentStorage,
    account: Account,
    content: bytes,
    *,
    title: str = "Doc",
    pages: int = 1,
) -> Document:
    """Call the service the way the endpoint does."""
    import hashlib

    return document_service.create_document(
        db,
        storage,
        user_id=account.user.id,
        title=title,
        original_filename="notes.pdf",
        source=io.BytesIO(content),
        size=len(content),
        checksum=hashlib.sha256(content).hexdigest(),
        page_count_value=pages,
    )


# --------------------------------------------------------------------------------------
# Compensation: a database failure after the file is stored
# --------------------------------------------------------------------------------------


def test_database_failure_after_storing_deletes_the_file(
    db: Session, storage: LocalDocumentStorage, account: Account, storage_root: Path
) -> None:
    """The compensating delete is the whole point of the file-first ordering.

    The commit is made to fail, so the file exists but no row does. The service must
    remove that file rather than leave an orphan.
    """
    content = make_pdf(2, marker="compensate")
    boom = RuntimeError("commit failed")

    original_commit = db.commit

    def failing_commit() -> None:
        raise boom

    db.commit = failing_commit  # type: ignore[method-assign]
    try:
        with pytest.raises(RuntimeError):
            _create(db, storage, account, content)
    finally:
        db.commit = original_commit  # type: ignore[method-assign]

    # No row, and critically no leftover file.
    assert db.scalar(select(Document)) is None
    remaining = [path for path in storage_root.rglob("*") if path.is_file()]
    assert remaining == [], f"a failed insert left {remaining} behind"


def test_integrity_error_after_storing_deletes_the_file(
    db: Session, storage: LocalDocumentStorage, account: Account, storage_root: Path
) -> None:
    """Same compensation for an IntegrityError that is not the duplicate constraint."""
    content = make_pdf(1, marker="integrity")
    original_commit = db.commit

    def failing_commit() -> None:
        raise IntegrityError("INSERT", {}, Exception("unexpected constraint"))

    db.commit = failing_commit  # type: ignore[method-assign]
    try:
        with pytest.raises(IntegrityError):
            _create(db, storage, account, content)
    finally:
        db.commit = original_commit  # type: ignore[method-assign]

    assert [path for path in storage_root.rglob("*") if path.is_file()] == []


def test_storage_failure_creates_no_database_record(
    db: Session, storage: LocalDocumentStorage, account: Account
) -> None:
    """The file is written first, so a storage failure must leave the database untouched."""

    def failing_save(key: str, source: object) -> int:
        raise StorageError("disk full")

    storage.save = failing_save  # type: ignore[method-assign]

    with pytest.raises(StorageError):
        _create(db, storage, account, make_pdf(1, marker="nostore"))

    db.rollback()
    assert db.scalar(select(Document)) is None


def test_a_failed_upload_does_not_block_a_later_identical_one(
    db: Session, storage: LocalDocumentStorage, account: Account
) -> None:
    """Compensation has to be complete: a retry of the same file must succeed.

    If the failed attempt had left its row or its file behind, this upload would be
    rejected as a duplicate — which is exactly the symptom a half-rollback produces.
    """
    content = make_pdf(2, marker="retry")
    original_commit = db.commit
    db.commit = lambda: (_ for _ in ()).throw(RuntimeError("transient"))  # type: ignore[method-assign]
    try:
        with pytest.raises(RuntimeError):
            _create(db, storage, account, content)
    finally:
        db.commit = original_commit  # type: ignore[method-assign]

    document = _create(db, storage, account, content)
    assert document.id is not None


# --------------------------------------------------------------------------------------
# Concurrency
# --------------------------------------------------------------------------------------


def test_concurrent_identical_uploads_leave_one_row_and_one_file(
    session_factory: sessionmaker[Session],
    storage: LocalDocumentStorage,
    account: Account,
    storage_root: Path,
    db: Session,
) -> None:
    """Two threads upload the same bytes at once.

    The unique constraint decides the winner. The loser must raise
    ``DuplicateDocumentError`` *and* clean up the file it had already written, so the end
    state is exactly one row and exactly one file.
    """
    import hashlib

    content = make_pdf(3, marker="race")
    checksum = hashlib.sha256(content).hexdigest()
    user_id = account.user.id

    start = threading.Barrier(2)
    outcomes: list[object] = []
    lock = threading.Lock()

    def attempt(index: int) -> None:
        session = session_factory()
        try:
            start.wait(timeout=10)
            result = document_service.create_document(
                session,
                storage,
                user_id=user_id,
                title=f"Race {index}",
                original_filename="race.pdf",
                source=io.BytesIO(content),
                size=len(content),
                checksum=checksum,
                page_count_value=3,
            )
            with lock:
                outcomes.append(result.id)
        except Exception as error:  # noqa: BLE001 - recorded and asserted on below
            with lock:
                outcomes.append(error)
        finally:
            session.close()

    threads = [threading.Thread(target=attempt, args=(index,)) for index in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    successes = [item for item in outcomes if isinstance(item, uuid.UUID)]
    duplicates = [item for item in outcomes if isinstance(item, DuplicateDocumentError)]
    assert len(successes) == 1, f"expected exactly one winner, got {outcomes}"
    assert len(duplicates) == 1, f"expected the loser to report a duplicate, got {outcomes}"

    # One row...
    db.expire_all()
    rows = list(db.scalars(select(Document).where(Document.user_id == user_id)))
    assert len(rows) == 1
    # ...and one file: the loser removed the one it wrote.
    files = [path for path in storage_root.rglob("*") if path.is_file()]
    assert len(files) == 1
    assert str(files[0].relative_to(storage_root)) == rows[0].storage_key


def test_the_losing_concurrent_upload_points_at_the_winning_document(
    db: Session, storage: LocalDocumentStorage, account: Account
) -> None:
    """``DuplicateDocumentError.existing`` is always one of the caller's own documents."""
    content = make_pdf(1, marker="existing")
    winner = _create(db, storage, account, content, title="The Original")

    with pytest.raises(DuplicateDocumentError) as caught:
        _create(db, storage, account, content, title="The Copy")

    assert caught.value.existing.id == winner.id
    assert caught.value.existing.user_id == account.user.id


def test_a_delete_during_a_read_is_reported_as_missing(
    db: Session, storage: LocalDocumentStorage, account: Account, storage_root: Path
) -> None:
    """Concurrent read and delete: the reader gets a clean not-found, never a crash."""
    document = _create(db, storage, account, make_pdf(2, marker="concurrent"))
    (storage_root / document.storage_key).unlink()

    with pytest.raises(DocumentStorageMissingError):
        document_service.open_document(
            db, storage, user_id=account.user.id, document_id=document.id
        )


# --------------------------------------------------------------------------------------
# Deletion
# --------------------------------------------------------------------------------------


def test_delete_reports_false_when_storage_removal_fails(
    db: Session, storage: LocalDocumentStorage, account: Account
) -> None:
    """A storage failure after the commit must not fail the request.

    The row is already gone and the document is unreachable, so raising here would
    misreport a deletion that did happen and invite a retry that cannot help.
    """
    document = _create(db, storage, account, make_pdf(1, marker="undeletable"))
    document_id = document.id

    def failing_delete(key: str) -> bool:
        raise StorageError("permission denied")

    storage.delete = failing_delete  # type: ignore[method-assign]

    storage_deleted = document_service.delete_document(
        db, storage, user_id=account.user.id, document_id=document_id
    )
    assert storage_deleted is False
    db.expire_all()
    assert db.scalar(select(Document).where(Document.id == document_id)) is None


def test_delete_never_touches_another_users_file(
    db: Session, storage: LocalDocumentStorage, account: Account, other_account: Account
) -> None:
    theirs = _create(db, storage, other_account, make_pdf(1, marker="theirs"))

    with pytest.raises(DocumentNotFoundError):
        document_service.delete_document(
            db, storage, user_id=account.user.id, document_id=theirs.id
        )

    db.expire_all()
    assert db.scalar(select(Document).where(Document.id == theirs.id)) is not None
    assert storage.exists(theirs.storage_key)


# --------------------------------------------------------------------------------------
# Ownership at the query level
# --------------------------------------------------------------------------------------


def test_get_owned_document_filters_by_owner(
    db: Session, storage: LocalDocumentStorage, account: Account, other_account: Account
) -> None:
    theirs = _create(db, storage, other_account, make_pdf(1, marker="scoped"))

    with pytest.raises(DocumentNotFoundError):
        document_service.get_owned_document(
            db, user_id=account.user.id, document_id=theirs.id
        )
    # The same call as the real owner works, proving the row exists and only the filter
    # stopped the other user.
    assert document_service.get_owned_document(
        db, user_id=other_account.user.id, document_id=theirs.id
    ).id == theirs.id


def test_find_by_checksum_is_scoped_to_the_owner(
    db: Session, storage: LocalDocumentStorage, account: Account, other_account: Account
) -> None:
    import hashlib

    content = make_pdf(1, marker="checksum-scope")
    _create(db, storage, other_account, content)
    checksum = hashlib.sha256(content).hexdigest()

    assert document_service.find_by_checksum(db, user_id=account.user.id, checksum=checksum) is None
    assert (
        document_service.find_by_checksum(db, user_id=other_account.user.id, checksum=checksum)
        is not None
    )


def test_open_document_raises_not_found_for_another_user(
    db: Session, storage: LocalDocumentStorage, account: Account, other_account: Account
) -> None:
    theirs = _create(db, storage, other_account, make_pdf(1, marker="noopen"))
    with pytest.raises(DocumentNotFoundError):
        document_service.open_document(
            db, storage, user_id=account.user.id, document_id=theirs.id
        )


def test_page_count_helper() -> None:
    assert document_service.page_count(0, 20) == 0
    assert document_service.page_count(1, 20) == 1
    assert document_service.page_count(20, 20) == 1
    assert document_service.page_count(21, 20) == 2
    assert document_service.page_count(100, 7) == 15


# --------------------------------------------------------------------------------------
# Foreign-key deletion behaviour
# --------------------------------------------------------------------------------------


def test_deleting_a_user_with_documents_is_refused_by_the_database(
    db: Session, storage: LocalDocumentStorage, account: Account
) -> None:
    """ON DELETE RESTRICT, deliberately.

    A CASCADE would silently drop these rows and leave their files on disk with nothing
    left to identify them. The database refusing the delete is what forces account
    deletion to go through a service that removes the stored files first.
    """
    _create(db, storage, account, make_pdf(1, marker="fk"))

    db.delete(account.user)
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()


def test_file_not_found_in_storage_is_raised_for_a_missing_key(
    storage: LocalDocumentStorage,
) -> None:
    key = storage.generate_key(owner_id="irrelevant", suffix="pdf")
    with pytest.raises(FileNotFoundInStorageError):
        list(storage.open_stream(key))
    with pytest.raises(FileNotFoundInStorageError):
        storage.size(key)


# --------------------------------------------------------------------------------------
# Compensation must not delete the bytes of a row that actually committed
# --------------------------------------------------------------------------------------


def test_a_lost_commit_acknowledgement_keeps_the_stored_file(
    db: Session,
    storage: LocalDocumentStorage,
    account: Account,
    storage_root: Path,
    session_factory: "sessionmaker[Session]",
) -> None:
    """A failed ``commit()`` does not prove the transaction rolled back.

    PostgreSQL can commit and then lose the connection before the acknowledgement gets
    back, which surfaces as an exception over a transaction that *did* commit. If
    compensation deleted the file on that signal alone, the surviving row would point at
    bytes that no longer exist — the one state the file-first ordering exists to prevent.

    Simulated faithfully rather than with a mock: the real commit is performed, and only
    then is an error raised, so the row is genuinely in the database while the service is
    handling the exception.
    """
    content = make_pdf(2, marker="lost-ack")
    original_commit = db.commit
    committed: list[bool] = []

    def commit_then_lose_the_connection() -> None:
        original_commit()  # the row really is committed
        committed.append(True)
        raise OperationalError("COMMIT", {}, Exception("server closed the connection unexpectedly"))

    db.commit = commit_then_lose_the_connection  # type: ignore[method-assign]
    try:
        with pytest.raises(OperationalError):
            _create(db, storage, account, content)
    finally:
        db.commit = original_commit  # type: ignore[method-assign]

    assert committed == [True], "the test must actually commit for this to mean anything"

    # Verified on an independent session, because the one above was left mid-failure.
    verifier = session_factory()
    try:
        row = verifier.scalar(select(Document))
        assert row is not None, "the committed row should have survived"
        stored = [path for path in storage_root.rglob("*") if path.is_file()]
        assert stored, "the committed document's bytes were deleted by compensation"
        # The surviving file is the one the surviving row points at, and it is readable.
        assert storage.exists(row.storage_key)
        assert b"".join(storage.open_stream(row.storage_key)) == content
    finally:
        verifier.close()


def test_compensation_keeps_the_file_when_the_outcome_is_unknown(
    db: Session, storage: LocalDocumentStorage, account: Account, storage_root: Path
) -> None:
    """If the row's fate cannot be established, the bytes are kept.

    An orphaned file wastes disk and is unreachable; deleting a live document's bytes
    breaks the document. When the session is too broken to answer, the service must choose
    the orphan.
    """
    content = make_pdf(1, marker="unknown-outcome")
    original_commit = db.commit
    original_scalar = db.scalar

    # Declared before the closure that reads it: the duplicate pre-check runs before the
    # commit and must still work, while afterwards the session is unusable, which is what
    # a dropped connection looks like.
    session_broken = False

    def scalar_then_break(*args: object, **kwargs: object) -> object:
        if session_broken:
            raise OperationalError("SELECT", {}, Exception("connection already closed"))
        return original_scalar(*args, **kwargs)  # type: ignore[arg-type]

    def commit_and_break_the_session() -> None:
        nonlocal session_broken
        session_broken = True
        raise OperationalError("COMMIT", {}, Exception("connection reset"))

    db.scalar = scalar_then_break  # type: ignore[method-assign]
    db.commit = commit_and_break_the_session  # type: ignore[method-assign]
    try:
        with pytest.raises(OperationalError):
            _create(db, storage, account, content)
    finally:
        db.commit = original_commit  # type: ignore[method-assign]
        db.scalar = original_scalar  # type: ignore[method-assign]

    assert [path for path in storage_root.rglob("*") if path.is_file()], (
        "the file was deleted although the transaction's outcome was unknown"
    )


def test_a_failed_file_deletion_is_logged_for_reconciliation(
    db: Session,
    storage: LocalDocumentStorage,
    account: Account,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An orphaned file must leave a trace somewhere.

    The API reports the deletion as the success it is (the row is gone), so the response
    cannot carry this. If the storage error were also swallowed silently, the orphaned
    file would be recorded nowhere at all and no future reconciliation could know about
    it. The log record is the only operational signal, so it is asserted.

    It must also be safe to emit: the storage key is an opaque uuid4 locator that encodes
    neither the owner nor the filename, and the exception's message is deliberately
    excluded because a filesystem error can embed an absolute path.
    """
    document = _create(db, storage, account, make_pdf(1, marker="log-orphan"))
    storage_key = document.storage_key
    secret_path = "/srv/private/storage/root"

    def failing_delete(key: str) -> bool:
        raise StorageError(f"permission denied: {secret_path}/{key}")

    storage.delete = failing_delete  # type: ignore[method-assign]

    with caplog.at_level("WARNING", logger="app.services.document"):
        assert (
            document_service.delete_document(
                db, storage, user_id=account.user.id, document_id=document.id
            )
            is False
        )

    records = [record for record in caplog.records if record.levelname == "WARNING"]
    assert records, "a failed storage deletion produced no log record"
    message = records[0].getMessage()
    assert storage_key in message, "the record must name the key so it can be reconciled"
    assert "StorageError" in message
    assert secret_path not in message, "the filesystem path must not be logged"
