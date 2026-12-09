import uuid
from datetime import datetime
from enum import Enum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.models.document import TITLE_MAX_LENGTH

TITLE_MIN_LENGTH = 1

#: A title, trimmed, non-blank and bounded. Used for both rename input and defaults.
DocumentTitle = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=TITLE_MIN_LENGTH, max_length=TITLE_MAX_LENGTH),
]


class DocumentStatus(str, Enum):
    """Lifecycle state of a document.

    Phase 3 has only ``uploaded``. Phase 4 adds the processing states; declaring this as an
    enum now means clients can switch on it from the start and a new member is an additive
    change rather than a change of type.
    """

    UPLOADED = "uploaded"


class DocumentPublic(BaseModel):
    """The only document representation the API returns.

    Deliberately omits ``storage_key``: it is an internal locator for the storage backend.
    Exposing it would leak the storage layout, invite clients to build their own paths, and
    couple the API to a filesystem detail that an object-storage backend would change.
    """

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    title: str
    original_filename: str
    mime_type: str
    file_size: int = Field(description="Size of the stored PDF in bytes")
    page_count: int
    checksum: str = Field(description="Hex-encoded SHA-256 of the file content")
    status: DocumentStatus
    created_at: datetime
    updated_at: datetime


class DocumentUpdateRequest(BaseModel):
    """Rename a document. Only the title can change.

    The stored file is not renamed or moved: ``storage_key`` is independent of the title
    precisely so that renaming is a single-row database update and cannot fail halfway.
    """

    title: DocumentTitle


class DocumentSort(str, Enum):
    """Allowed sort orders.

    A closed enum rather than a free-text column name: the value reaches an ORDER BY, so an
    allow-list is what keeps it from becoming an injection point or exposing a column the
    API does not publish.
    """

    CREATED_DESC = "-created_at"
    CREATED_ASC = "created_at"
    TITLE_ASC = "title"
    TITLE_DESC = "-title"
    SIZE_DESC = "-file_size"
    SIZE_ASC = "file_size"


class DocumentListResponse(BaseModel):
    """One page of a user's documents, newest first by default."""

    items: list[DocumentPublic]
    total: int = Field(description="Total documents matching the search, across all pages")
    page: int = Field(description="1-based page number")
    page_size: int
    pages: int = Field(description="Total number of pages, 0 when there are no results")
    sort: DocumentSort
    search: str | None = None


class DocumentDeletedResponse(BaseModel):
    """Confirmation that a document is gone.

    ``deleted`` is always true: the row is gone, so the document has left the user's
    library and is unreachable. That is the part the user cares about, and it is why a
    storage problem does not turn this into an error response.

    ``storage_deleted`` reports whether stored bytes were actually removed. **False covers
    two different situations, and this response does not distinguish them:**

    - the file was already missing, so there is nothing dangling; or
    - removing it failed (permissions, an IO error), leaving an **orphaned file** on disk.

    Either way the user needs to take no action and a retry would not help, which is why
    both are reported as success. The second case does need an operator: it is the
    orphaned-file condition that the reconciliation sweep described in
    ``docs/document-management.md`` is meant to collect. The distinction is deliberately
    kept out of the response body, because which of the two occurred is an internal
    storage detail; it is recoverable from the server logs instead.
    """

    id: uuid.UUID
    deleted: Literal[True] = True
    storage_deleted: bool
