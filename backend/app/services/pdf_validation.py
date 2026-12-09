"""PDF validation: is this really a usable, unencrypted PDF, and how many pages has it?

Framework-free (no FastAPI import). Every function here is synchronous and blocking, so
callers run it in a worker thread — pypdf parsing is CPU- and IO-bound and would otherwise
stall the event loop for every other request.

What is deliberately *not* done:

- No PDF JavaScript, embedded file, launch action or annotation is executed, opened or
  followed. pypdf is a parser, not a renderer or an interpreter: it reads the object graph
  and never evaluates ``/JavaScript``, ``/OpenAction`` or ``/EmbeddedFile`` content. We
  only ask it for the page count.
- No text extraction, rendering or OCR. That is Phase 4.
"""

import hashlib
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from pypdf import PdfReader
from pypdf.errors import DependencyError, PyPdfError

#: Every PDF begins with this. Checked against the real bytes, because the filename and
#: the client's Content-Type are both attacker-controlled and prove nothing.
PDF_MAGIC = b"%PDF-"

#: Content types accepted for a .pdf upload. ``application/octet-stream`` is included
#: because several real clients (some Windows browsers, curl without --form-string type,
#: a few mobile pickers) send it for PDFs; it is accepted only because the signature and
#: structure checks below are what actually decide, and they run regardless.
ACCEPTED_CONTENT_TYPES = frozenset(
    {
        "application/pdf",
        "application/x-pdf",
        "application/octet-stream",
        "binary/octet-stream",
        "",
    }
)

ALLOWED_EXTENSIONS = frozenset({".pdf"})

_HASH_CHUNK_SIZE = 1024 * 1024


class PdfValidationError(Exception):
    """The upload is not a PDF this application will accept.

    Carries a message safe to show the user: it describes the problem with their file and
    never includes a path, a parser internal or anything about other users' data.
    """


class EmptyFileError(PdfValidationError):
    """The upload contained no bytes."""


class FileTooLargeError(PdfValidationError):
    """The upload exceeded the configured size limit."""


class UnsupportedFileTypeError(PdfValidationError):
    """The filename, extension or declared content type is not an accepted PDF."""


class EncryptedPdfError(PdfValidationError):
    """The PDF is password-protected or otherwise encrypted."""


class CorruptPdfError(PdfValidationError):
    """The bytes are not a parseable PDF."""


@dataclass(frozen=True)
class ValidatedPdf:
    """The facts about an upload that passed every check."""

    size: int
    checksum: str
    page_count: int


def validate_filename(filename: str | None) -> str:
    """Check the client's filename and return it stripped of any directory component.

    The result is used for display and for the download filename only — never as a path.
    A client may send ``../../etc/passwd`` or a Windows path; taking only the last
    component of both separators leaves a plain name.
    """
    if filename is None or not filename.strip():
        raise UnsupportedFileTypeError("The file must have a name.")

    # Strip both POSIX and Windows directory parts, whichever the client used.
    name = filename.replace("\\", "/").rsplit("/", 1)[-1].strip()
    # Reject control characters and NUL, which have no place in a display name.
    if not name or name in {".", ".."} or any(character < " " or character == "\x7f" for character in name):
        raise UnsupportedFileTypeError("The file name is not valid.")
    if len(name) > 255:
        raise UnsupportedFileTypeError("The file name is too long (255 characters maximum).")

    extension = Path(name).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS:
        raise UnsupportedFileTypeError("Only PDF files are supported.")
    return name


def validate_content_type(content_type: str | None) -> None:
    """Reject a clearly wrong declared content type.

    Advisory only: the header is untrusted, so a *correct-looking* one grants nothing and
    the signature/structure checks decide. Rejecting an obviously wrong one (``image/png``)
    just gives the user a better message than "corrupt PDF" would.
    """
    if content_type is None:
        return
    # Drop any ";charset=..." parameter before comparing.
    media_type = content_type.split(";", 1)[0].strip().lower()
    if media_type not in ACCEPTED_CONTENT_TYPES:
        raise UnsupportedFileTypeError("Only PDF files are supported.")


def describe_size_limit(max_bytes: int) -> str:
    """Human-readable form of a byte limit, for user-facing messages.

    Integer-dividing by 1 MiB would render any configured limit below a megabyte as
    "0 MB", which the tests exercise by lowering the limit rather than building huge files.
    """
    megabytes = max_bytes / (1024 * 1024)
    if megabytes >= 1:
        rendered = f"{megabytes:.0f}" if megabytes == int(megabytes) else f"{megabytes:.1f}"
        return f"{rendered} MB"
    kilobytes = max_bytes / 1024
    if kilobytes >= 1:
        return f"{kilobytes:.0f} KB"
    return f"{max_bytes} bytes"


def stream_to_temp_file(
    source: BinaryIO,
    target: BinaryIO,
    *,
    max_bytes: int,
    chunk_size: int = _HASH_CHUNK_SIZE,
) -> tuple[int, str]:
    """Copy ``source`` into ``target`` in chunks, hashing as we go, stopping at the limit.

    Returns ``(size, sha256_hex)``.

    The limit is enforced on bytes actually read, not on ``Content-Length``, which a client
    can understate. Copying stops as soon as the limit is passed, so an oversized upload
    never finishes being written. One chunk is in memory at a time, so a 50 MiB file costs
    ~1 MiB of memory here rather than 50.
    """
    digest = hashlib.sha256()
    size = 0
    while True:
        chunk = source.read(chunk_size)
        if not chunk:
            break
        size += len(chunk)
        if size > max_bytes:
            raise FileTooLargeError(f"The file is larger than the {describe_size_limit(max_bytes)} limit.")
        digest.update(chunk)
        target.write(chunk)

    if size == 0:
        raise EmptyFileError("The file is empty.")
    target.flush()
    return size, digest.hexdigest()


def check_pdf_signature(handle: BinaryIO) -> None:
    """Confirm the real first bytes are a PDF header. Leaves the handle at position 0."""
    handle.seek(0)
    header = handle.read(len(PDF_MAGIC))
    handle.seek(0)
    if header != PDF_MAGIC:
        raise CorruptPdfError("This file is not a valid PDF.")


def read_page_count(handle: BinaryIO, *, max_pages: int) -> int:
    """Parse the PDF structurally and return its page count.

    Rejects encrypted documents (we cannot read a document we cannot decrypt, and Phase 4
    could not extract text from it either) and anything pypdf cannot parse.

    ``max_pages`` is a resource guard: the page count is read from the object graph without
    rendering, but an absurd value signals a crafted file, and later phases will iterate
    these pages.
    """
    handle.seek(0)
    try:
        reader = PdfReader(handle)
        # Checked before len(reader.pages), which raises FileNotDecryptedError on an
        # encrypted file and would otherwise be reported as corruption.
        if reader.is_encrypted:
            raise EncryptedPdfError(
                "This PDF is password-protected. Remove the password and upload it again."
            )
        page_count = len(reader.pages)
    except EncryptedPdfError:
        raise
    except DependencyError:
        # An encrypted PDF using a cipher pypdf needs an optional extra for. Still an
        # encrypted file as far as the user is concerned.
        raise EncryptedPdfError(
            "This PDF uses an encryption method that is not supported. Remove the password and upload it again."
        ) from None
    except (PyPdfError, ValueError, OSError, RecursionError, MemoryError) as error:
        # pypdf raises a wide range on malformed input, and a crafted object graph can
        # provoke recursion or large allocations. All of it means the same thing here.
        raise CorruptPdfError("This PDF could not be read. It may be damaged or incomplete.") from error

    if page_count <= 0:
        raise CorruptPdfError("This PDF has no pages.")
    if page_count > max_pages:
        raise CorruptPdfError(f"This PDF has too many pages ({max_pages} maximum).")
    return page_count


def validate_pdf_file(handle: BinaryIO, *, size: int, checksum: str, max_pages: int) -> ValidatedPdf:
    """Run the content checks against an already-written temporary file."""
    check_pdf_signature(handle)
    page_count = read_page_count(handle, max_pages=max_pages)
    return ValidatedPdf(size=size, checksum=checksum, page_count=page_count)


def default_title_from_filename(filename: str, *, max_length: int) -> str:
    """The title a document gets when the client does not supply one.

    The filename without its extension, whitespace-collapsed and truncated. Falls back to
    a generic name when the stem is empty (".pdf") so the not-blank constraint can't fail.
    """
    stem = Path(filename).stem.strip()
    # Path(".pdf").stem is ".pdf" (a dotfile, not an extension), so a name that is nothing
    # but an extension would otherwise become the title ".pdf".
    if stem.startswith(".") and not stem.lstrip("."):
        stem = ""
    elif stem.lower() in {".pdf"}:
        stem = ""
    collapsed = " ".join(stem.split())
    if not collapsed:
        return "Untitled document"
    return collapsed[:max_length].strip() or "Untitled document"
