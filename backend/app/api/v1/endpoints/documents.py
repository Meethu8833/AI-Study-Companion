"""Document endpoints: upload, list, read, rename, delete, download and preview.

Thin handlers, per AGENTS.md rule 6: they parse input, map service exceptions to HTTP
status codes and return a schema. Everything else lives in ``app/services/document.py``,
``app/services/pdf_validation.py`` and ``app/storage/``.

Two things worth knowing:

- **Blocking work runs in a worker thread.** The handlers are ``async def`` so they can
  stream the upload, but hashing, PDF parsing and every filesystem write go through
  ``anyio.to_thread.run_sync``. Running them inline would block the event loop for the
  whole upload, stalling every other request on the process.
- **Ownership is enforced in the query**, inside the service. There is no handler that
  loads a document and then compares user IDs.
"""

import tempfile
import uuid
from typing import Annotated, Any, BinaryIO
from urllib.parse import quote

import anyio.to_thread
from fastapi import APIRouter, File, Form, HTTPException, Query, Response, UploadFile, status
from fastapi.responses import FileResponse, StreamingResponse

from app.api.deps import CurrentUser, DbSession, Storage
from app.core.config import Settings, get_settings
from app.models.document import PDF_MIME_TYPE, TITLE_MAX_LENGTH, Document
from app.schemas.document import (
    DocumentDeletedResponse,
    DocumentListResponse,
    DocumentPublic,
    DocumentSort,
    DocumentUpdateRequest,
)
from app.services import document as document_service
from app.services import pdf_validation
from app.services.document import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    DocumentNotFoundError,
    DocumentStorageMissingError,
    DuplicateDocumentError,
)
from app.services.download_filename import DEFAULT_DOWNLOAD_FILENAME, download_filename
from app.storage import DocumentStorage, StorageError

router = APIRouter(prefix="/documents", tags=["documents"])

_NOT_FOUND: dict[int | str, dict[str, Any]] = {
    status.HTTP_404_NOT_FOUND: {"description": "No such document for the authenticated user"}
}
_UNAUTHENTICATED: dict[int | str, dict[str, Any]] = {
    status.HTTP_401_UNAUTHORIZED: {"description": "Missing or invalid access token"}
}

#: Headers applied to every response that returns PDF bytes.
#:
#: ``nosniff`` stops a browser from re-interpreting the body as HTML (which would turn a
#: crafted "PDF" into a stored-XSS vector on the API origin), and ``no-store`` keeps a
#: private document out of shared caches and out of the browser's disk cache.
_PDF_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store, max-age=0, must-revalidate",
    "Pragma": "no-cache",
    # The PDF is data, not a page, but a restrictive CSP costs nothing and limits what a
    # viewer plugin rendering in this origin's context could reach.
    "Content-Security-Policy": "default-src 'none'; object-src 'none'; frame-ancestors 'none'",
    # Keep a document out of a referrer sent onward by an embedded viewer.
    "Referrer-Policy": "no-referrer",
}


def _not_found() -> HTTPException:
    """The same 404 for a document that does not exist and one owned by another user.

    Distinguishing them would tell an attacker which document IDs exist.
    """
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Document not found.")


@router.post(
    "",
    response_model=DocumentPublic,
    status_code=status.HTTP_201_CREATED,
    responses={
        status.HTTP_400_BAD_REQUEST: {"description": "Not a usable PDF (empty, corrupt, encrypted or wrong type)"},
        status.HTTP_409_CONFLICT: {"description": "This user already uploaded a file with identical content"},
        status.HTTP_413_CONTENT_TOO_LARGE: {"description": "The file exceeds the configured size limit"},
        **_UNAUTHENTICATED,
    },
)
async def upload_document(
    current_user: CurrentUser,
    db: DbSession,
    storage: Storage,
    file: Annotated[UploadFile, File(description="The PDF to upload")],
    title: Annotated[str | None, Form(description="Optional title; defaults to the filename")] = None,
) -> DocumentPublic:
    """Upload one PDF. The owner is always the authenticated user.

    The frontend sends several of these in parallel for a multi-file selection; one request
    per file keeps a single bad file from failing the whole batch.
    """
    settings = get_settings()

    filename = _validated_filename(file)
    _validated_content_type(file)

    # A bounded temporary file: the upload is streamed into it so the bytes can be parsed
    # and hashed without ever holding the whole document in memory, and it is removed on
    # every exit path (success, validation failure and exception) by the context manager.
    with tempfile.SpooledTemporaryFile(max_size=1024 * 1024, suffix=".pdf") as scratch:
        try:
            validated = await anyio.to_thread.run_sync(
                _receive_and_validate, file.file, scratch, settings
            )
        except pdf_validation.FileTooLargeError as error:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail=str(error)
            ) from None
        except pdf_validation.PdfValidationError as error:
            # Empty, wrong type, corrupt or encrypted: all the user's file being unusable.
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from None

        resolved_title = _resolve_title(title, filename, settings)

        try:
            document = await anyio.to_thread.run_sync(
                lambda: document_service.create_document(
                    db,
                    storage,
                    user_id=current_user.id,
                    title=resolved_title,
                    original_filename=filename,
                    source=scratch,
                    size=validated.size,
                    checksum=validated.checksum,
                    page_count_value=validated.page_count,
                )
            )
        except DuplicateDocumentError as error:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"You have already uploaded this file as “{error.existing.title}”.",
            ) from None
        except StorageError:
            # The file could not be stored, so no row was created: nothing to clean up and
            # nothing partially applied. Deliberately not echoing the storage message,
            # which can contain a filesystem path.
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="The file could not be stored. Please try again.",
            ) from None

    return DocumentPublic.model_validate(document)


def _receive_and_validate(
    source: BinaryIO, scratch: BinaryIO, settings: Settings
) -> pdf_validation.ValidatedPdf:
    """Stream the upload into ``scratch``, then validate it. Blocking: runs in a thread."""
    size, checksum = pdf_validation.stream_to_temp_file(
        source, scratch, max_bytes=settings.MAX_UPLOAD_SIZE_BYTES
    )
    return pdf_validation.validate_pdf_file(
        scratch, size=size, checksum=checksum, max_pages=settings.MAX_PDF_PAGES
    )


def _validated_filename(file: UploadFile) -> str:
    try:
        return pdf_validation.validate_filename(file.filename)
    except pdf_validation.PdfValidationError as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from None


def _validated_content_type(file: UploadFile) -> None:
    try:
        pdf_validation.validate_content_type(file.content_type)
    except pdf_validation.PdfValidationError as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from None


def _resolve_title(title: str | None, filename: str, settings: Settings) -> str:
    """The supplied title if usable, otherwise one derived from the filename."""
    if title is not None and title.strip():
        trimmed = title.strip()
        if len(trimmed) > TITLE_MAX_LENGTH:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"The title must be at most {TITLE_MAX_LENGTH} characters.",
            )
        return trimmed
    return pdf_validation.default_title_from_filename(filename, max_length=TITLE_MAX_LENGTH)


@router.get("", response_model=DocumentListResponse, responses=_UNAUTHENTICATED)
def list_documents(
    current_user: CurrentUser,
    db: DbSession,
    page: Annotated[int, Query(ge=1, description="1-based page number")] = 1,
    page_size: Annotated[int, Query(ge=1, le=MAX_PAGE_SIZE)] = DEFAULT_PAGE_SIZE,
    search: Annotated[str | None, Query(max_length=TITLE_MAX_LENGTH, description="Case-insensitive title search")] = None,
    sort: Annotated[DocumentSort, Query(description="Sort order")] = DocumentSort.CREATED_DESC,
) -> DocumentListResponse:
    """The authenticated user's documents only, paginated, newest first by default.

    ``page_size`` is bounded by FastAPI (``le=MAX_PAGE_SIZE``) so one request cannot ask
    for the whole table, and ``sort`` is an enum so only the allow-listed orders reach the
    query.
    """
    documents, total = document_service.list_documents(
        db,
        user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
        sort=sort,
    )
    return DocumentListResponse(
        items=[DocumentPublic.model_validate(document) for document in documents],
        total=total,
        page=page,
        page_size=page_size,
        pages=document_service.page_count(total, page_size),
        sort=sort,
        search=(search or "").strip() or None,
    )


@router.get("/{document_id}", response_model=DocumentPublic, responses={**_NOT_FOUND, **_UNAUTHENTICATED})
def get_document(current_user: CurrentUser, db: DbSession, document_id: uuid.UUID) -> DocumentPublic:
    """Metadata for one document the user owns."""
    try:
        document = document_service.get_owned_document(db, user_id=current_user.id, document_id=document_id)
    except DocumentNotFoundError:
        raise _not_found() from None
    return DocumentPublic.model_validate(document)


@router.patch("/{document_id}", response_model=DocumentPublic, responses={**_NOT_FOUND, **_UNAUTHENTICATED})
def update_document(
    current_user: CurrentUser,
    db: DbSession,
    document_id: uuid.UUID,
    payload: DocumentUpdateRequest,
) -> DocumentPublic:
    """Rename a document. The stored file is not renamed or moved.

    A blank or whitespace-only title is rejected by the schema (422) before reaching here.
    """
    try:
        document = document_service.rename_document(
            db, user_id=current_user.id, document_id=document_id, title=payload.title
        )
    except DocumentNotFoundError:
        raise _not_found() from None
    return DocumentPublic.model_validate(document)


@router.delete("/{document_id}", response_model=DocumentDeletedResponse, responses={**_NOT_FOUND, **_UNAUTHENTICATED})
async def delete_document(
    current_user: CurrentUser, db: DbSession, storage: Storage, document_id: uuid.UUID
) -> DocumentDeletedResponse:
    """Delete a document the user owns, then its stored file.

    Always a predictable body rather than a bare 204: ``storage_deleted`` tells the caller
    whether bytes were removed or were already missing, and both are successes.
    """
    try:
        storage_deleted = await anyio.to_thread.run_sync(
            lambda: document_service.delete_document(
                db, storage, user_id=current_user.id, document_id=document_id
            )
        )
    except DocumentNotFoundError:
        raise _not_found() from None
    return DocumentDeletedResponse(id=document_id, storage_deleted=storage_deleted)


@router.get(
    "/{document_id}/download",
    response_class=FileResponse,
    responses={
        status.HTTP_200_OK: {"content": {PDF_MIME_TYPE: {}}, "description": "The PDF as an attachment"},
        **_NOT_FOUND,
        **_UNAUTHENTICATED,
    },
)
async def download_document(
    current_user: CurrentUser, db: DbSession, storage: Storage, document_id: uuid.UUID
) -> Response:
    """The PDF as a download. Requires the bearer token and ownership."""
    return await _pdf_response(current_user.id, db, storage, document_id, disposition="attachment")


@router.get(
    "/{document_id}/preview",
    response_class=FileResponse,
    responses={
        status.HTTP_200_OK: {"content": {PDF_MIME_TYPE: {}}, "description": "The PDF for inline display"},
        **_NOT_FOUND,
        **_UNAUTHENTICATED,
    },
)
async def preview_document(
    current_user: CurrentUser, db: DbSession, storage: Storage, document_id: uuid.UUID
) -> Response:
    """The PDF for inline display in a viewer.

    Same bytes and same checks as the download; only the ``Content-Disposition`` differs.
    There is no public or permanent URL: this path requires the ``Authorization`` header on
    every request, so it cannot be pasted into another tab or shared as a link.
    """
    return await _pdf_response(current_user.id, db, storage, document_id, disposition="inline")


async def _pdf_response(
    user_id: uuid.UUID,
    db: DbSession,
    storage: DocumentStorage,
    document_id: uuid.UUID,
    *,
    disposition: str,
) -> Response:
    """Shared body for download and preview."""
    try:
        content = await anyio.to_thread.run_sync(
            lambda: document_service.open_document(db, storage, user_id=user_id, document_id=document_id)
        )
    except DocumentNotFoundError:
        raise _not_found() from None
    except DocumentStorageMissingError:
        # The row exists but the bytes do not. 404 with a message that distinguishes it
        # from "no such document", because the user may want to re-upload.
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="This document's file is no longer available. Please upload it again.",
        ) from None
    except StorageError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The file could not be read. Please try again.",
        ) from None

    headers = {
        **_PDF_SECURITY_HEADERS,
        "Content-Disposition": _content_disposition(disposition, content.document),
    }

    if content.path is not None:
        # Lets the server use sendfile instead of copying the file through Python.
        return FileResponse(
            content.path,
            media_type=PDF_MIME_TYPE,
            headers=headers,
            # FileResponse would otherwise build its own Content-Disposition.
            content_disposition_type=disposition,
        )
    # Object-storage backends (and anything without a local path) stream instead.
    return StreamingResponse(
        content.stream,
        media_type=PDF_MIME_TYPE,
        headers={**headers, "Content-Length": str(content.document.file_size)},
    )


def _content_disposition(disposition: str, document: Document) -> str:
    """A safe ``Content-Disposition`` for a user-controlled filename.

    The name comes from the document's **title**, not its ``original_filename``: the title
    is what the user sees and can rename, while the filename is fixed at upload. A client
    saving straight from this header therefore gets the same name as one going through the
    frontend's download button, which derives its name from the title too (see
    ``frontend/src/documents/download.ts``).

    The raw title can contain quotes, semicolons, newlines or non-ASCII characters, any of
    which would let a client inject or truncate a header. So:

    - ``filename`` carries an ASCII-only, punctuation-stripped fallback for old clients.
    - ``filename*`` carries the real name, percent-encoded per RFC 5987/6266, which is what
      modern browsers use.
    """
    name = download_filename(document.title)
    # `str.isalnum()` is true for "Ω" and "പ" too, so testing it alone let non-ASCII
    # characters through into the quoted `filename` parameter. Starlette encodes headers as
    # latin-1, so such a name raised UnicodeEncodeError and the whole download 500ed. The
    # real name still travels intact in `filename*` below; this parameter only has to be
    # ASCII and plausible.
    ascii_fallback = "".join(
        character if character.isascii() and (character.isalnum() or character in "-_. ") else "_"
        for character in name
    ).strip() or DEFAULT_DOWNLOAD_FILENAME
    # A name that sanitised down to nothing but separators would be a poor suggestion.
    if not ascii_fallback.strip("_. "):
        ascii_fallback = DEFAULT_DOWNLOAD_FILENAME
    quoted = quote(name, safe="")
    return f"{disposition}; filename=\"{ascii_fallback}\"; filename*=UTF-8''{quoted}"
