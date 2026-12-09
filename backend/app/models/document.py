import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

# Bounds shared with app.schemas.document so the API and the database agree.
TITLE_MAX_LENGTH = 255
FILENAME_MAX_LENGTH = 255
MIME_TYPE_MAX_LENGTH = 127
STORAGE_KEY_MAX_LENGTH = 255
CHECKSUM_LENGTH = 64  # SHA-256, hex encoded

PDF_MIME_TYPE = "application/pdf"

#: The only state a document can be in during Phase 3.
#:
#: Phase 4 adds text extraction, chunking and embeddings, which take time and can fail.
#: Those states ("extracting", "ready", "failed") are introduced then, as a widening of
#: this column's allowed values plus whatever columns the pipeline needs (for example an
#: error message and a processed-at timestamp). Because `uploaded` is the only value
#: written today, that migration can widen the CHECK constraint without rewriting data,
#: and existing rows stay valid: a Phase 3 document is simply one whose processing has
#: not been attempted.
STATUS_UPLOADED = "uploaded"
ALLOWED_STATUSES = (STATUS_UPLOADED,)


class Document(Base):
    """One uploaded PDF belonging to one user.

    The row is the authoritative record of the upload; the bytes live in the storage
    backend under ``storage_key``. ``storage_key`` and the storage layout are internal:
    they are never exposed through an API schema, because they are a filesystem detail
    and would let a client reason about (or try to address) other users' files.
    """

    __tablename__ = "documents"
    __table_args__ = (
        # The same user cannot upload the same bytes twice. Scoped to the owner on
        # purpose: two different users uploading the same textbook is normal, and a
        # global constraint would leak the existence of another user's document.
        UniqueConstraint("user_id", "checksum", name="uq_documents_user_id_checksum"),
        # One row per stored file, so a successful insert also proves nothing else claims
        # that file. Prevents two rows pointing at one blob, which would make deletion
        # unsafe.
        UniqueConstraint("storage_key", name="uq_documents_storage_key"),
        CheckConstraint("file_size > 0", name="file_size_positive"),
        CheckConstraint("page_count > 0", name="page_count_positive"),
        CheckConstraint("length(btrim(title)) > 0", name="title_not_blank"),
        CheckConstraint("length(btrim(original_filename)) > 0", name="original_filename_not_blank"),
        CheckConstraint("length(checksum) = 64", name="checksum_is_sha256_hex"),
        CheckConstraint(f"status IN ('{STATUS_UPLOADED}')", name="status_known"),
        # The listing is always "this user's documents, newest first": one composite index
        # serves the default ordering and the ownership filter together.
        Index("ix_documents_user_id_created_at", "user_id", "created_at"),
        # Case-insensitive title search and title sorting for one user.
        Index("ix_documents_user_id_title_lower", "user_id", func.lower(text("title"))),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    # RESTRICT, not CASCADE: deleting a user through the database alone would drop these
    # rows and orphan their files on disk, with nothing left to say which files to remove.
    # Deleting an account must go through a service that removes the stored files first.
    # No index=True here: ix_documents_user_id_created_at below has user_id as its leftmost
    # column, so it already serves "all documents of this user" and the foreign-key lookup.
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    #: Display name. Defaults to the original filename without its extension, renameable.
    title: Mapped[str] = mapped_column(String(TITLE_MAX_LENGTH))
    #: The name the client sent, kept for display and for the download filename. Never
    #: used as a filesystem path.
    original_filename: Mapped[str] = mapped_column(String(FILENAME_MAX_LENGTH))
    #: Opaque identifier of the stored bytes, generated server-side. Internal only.
    storage_key: Mapped[str] = mapped_column(String(STORAGE_KEY_MAX_LENGTH))
    mime_type: Mapped[str] = mapped_column(String(MIME_TYPE_MAX_LENGTH))
    file_size: Mapped[int] = mapped_column(BigInteger)
    #: Hex-encoded SHA-256 of the file, computed incrementally while it was received.
    checksum: Mapped[str] = mapped_column(String(CHECKSUM_LENGTH))
    page_count: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(32), default=STATUS_UPLOADED, server_default=text(f"'{STATUS_UPLOADED}'"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    def __repr__(self) -> str:
        # Deliberately excludes title, filename and storage_key: titles can carry personal
        # information and the storage key is an internal locator.
        return f"Document(id={self.id!s}, user_id={self.user_id!s}, pages={self.page_count})"
