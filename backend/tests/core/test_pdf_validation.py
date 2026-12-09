"""PDF validation: filenames, content types, size limits, signatures and structure.

No database and no HTTP. These are the checks that decide whether a user's bytes are
accepted at all, so each rejection reason is pinned separately: a test that only asserted
"rejected" would not notice an encrypted PDF being reported as corrupt.
"""

import hashlib
import io
import tempfile
from typing import BinaryIO

import pytest

from app.services import pdf_validation as validation
from tests.support.pdfs import CORRUPT_PDF, NOT_A_PDF, make_pdf, truncated_pdf


def _write(content: bytes, *, max_bytes: int = 10_000_000) -> tuple[BinaryIO, int, str]:
    """Stream ``content`` into a temporary file the way the endpoint does."""
    scratch = tempfile.SpooledTemporaryFile(max_size=1024)
    size, checksum = validation.stream_to_temp_file(io.BytesIO(content), scratch, max_bytes=max_bytes)
    return scratch, size, checksum


# --------------------------------------------------------------------------------------
# Filenames
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        ("notes.pdf", "notes.pdf"),
        ("Notes.PDF", "Notes.PDF"),
        ("  spaced.pdf  ", "spaced.pdf"),
        ("../../etc/passwd.pdf", "passwd.pdf"),
        ("/absolute/path/report.pdf", "report.pdf"),
        (r"C:\Users\ada\thesis.pdf", "thesis.pdf"),
        ("deep/nested/dir/file.pdf", "file.pdf"),
        ("..\\..\\windows\\system.pdf", "system.pdf"),
        ("ünïcodé notes.pdf", "ünïcodé notes.pdf"),
    ],
)
def test_filenames_are_reduced_to_a_safe_basename(given: str, expected: str) -> None:
    """Directory components are stripped, so nothing resembling a path survives."""
    assert validation.validate_filename(given) == expected


@pytest.mark.parametrize(
    "given",
    [
        None,
        "",
        "   ",
        ".",
        "..",
        "notes.txt",
        "notes",
        "notes.pdf.exe",
        "archive.pdf.zip",
        "with\x00null.pdf",
        "with\nnewline.pdf",
        "with\rcarriage.pdf",
        "x" * 300 + ".pdf",
        "../..",
        "/",
    ],
)
def test_bad_filenames_are_refused(given: str | None) -> None:
    with pytest.raises(validation.UnsupportedFileTypeError):
        validation.validate_filename(given)


# --------------------------------------------------------------------------------------
# Content types
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "content_type",
    [
        "application/pdf",
        "application/x-pdf",
        "application/octet-stream",
        "binary/octet-stream",
        "application/pdf; charset=binary",
        "APPLICATION/PDF",
        "",
        None,
    ],
)
def test_plausible_content_types_are_accepted(content_type: str | None) -> None:
    """Accepted because the signature and structure checks are what actually decide.

    octet-stream in particular is what several real clients send for a PDF.
    """
    validation.validate_content_type(content_type)


@pytest.mark.parametrize("content_type", ["image/png", "text/html", "text/plain", "application/zip"])
def test_clearly_wrong_content_types_are_refused(content_type: str) -> None:
    with pytest.raises(validation.UnsupportedFileTypeError):
        validation.validate_content_type(content_type)


def test_a_correct_content_type_does_not_excuse_bad_content() -> None:
    """The header grants nothing: content validation still runs and still rejects."""
    validation.validate_content_type("application/pdf")  # passes
    scratch, size, checksum = _write(NOT_A_PDF)
    with pytest.raises(validation.CorruptPdfError):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)


# --------------------------------------------------------------------------------------
# Streaming, hashing and the size limit
# --------------------------------------------------------------------------------------


def test_streaming_computes_the_size_and_checksum() -> None:
    content = make_pdf(2, marker="hash")
    scratch, size, checksum = _write(content)
    assert size == len(content)
    assert checksum == hashlib.sha256(content).hexdigest()
    scratch.seek(0)
    assert scratch.read() == content


def test_an_empty_upload_is_refused() -> None:
    with pytest.raises(validation.EmptyFileError):
        _write(b"")


def test_the_size_limit_is_enforced_while_streaming() -> None:
    with pytest.raises(validation.FileTooLargeError):
        _write(b"x" * 5000, max_bytes=1000)


def test_a_file_exactly_at_the_limit_is_accepted() -> None:
    """Guards against an off-by-one that would reject a file of exactly the maximum size."""
    _, size, _ = _write(b"x" * 1000, max_bytes=1000)
    assert size == 1000


def test_one_byte_over_the_limit_is_refused() -> None:
    with pytest.raises(validation.FileTooLargeError):
        _write(b"x" * 1001, max_bytes=1000)


def test_streaming_stops_early_on_an_oversized_file() -> None:
    """The limit must cut the transfer off, not merely report afterwards.

    If it kept reading, an attacker could make the server write an unbounded amount to
    disk before being told the file was too large.
    """
    payload = b"x" * 1_000_000
    source = io.BytesIO(payload)
    scratch = tempfile.SpooledTemporaryFile(max_size=1024)
    with pytest.raises(validation.FileTooLargeError):
        validation.stream_to_temp_file(source, scratch, max_bytes=2048, chunk_size=1024)
    # Far less than the whole payload was consumed.
    assert source.tell() < len(payload) / 2


def test_streaming_never_holds_the_whole_file_in_memory() -> None:
    """Reads are chunked, so memory use does not scale with the upload size."""

    class RecordingSource(io.BytesIO):
        def __init__(self, data: bytes) -> None:
            super().__init__(data)
            self.largest_read = 0

        def read(self, size: int | None = -1) -> bytes:  # type: ignore[override]
            if size is not None and size > 0:
                self.largest_read = max(self.largest_read, size)
            return super().read(size)

    payload = make_pdf(1) + b"\n%" + b"P" * (3 * 1024 * 1024)
    source = RecordingSource(payload)
    scratch = tempfile.SpooledTemporaryFile(max_size=1024)
    validation.stream_to_temp_file(source, scratch, max_bytes=10_000_000)
    assert source.largest_read <= 1024 * 1024
    assert source.largest_read < len(payload)


@pytest.mark.parametrize(
    ("limit", "expected"),
    [
        (52_428_800, "50 MB"),
        (10 * 1024 * 1024, "10 MB"),
        (1536 * 1024, "1.5 MB"),
        (1024, "1 KB"),
        (500, "500 bytes"),
    ],
)
def test_the_size_limit_is_described_readably(limit: int, expected: str) -> None:
    """A configured limit under 1 MiB must not render as "0 MB"."""
    assert validation.describe_size_limit(limit) == expected


# --------------------------------------------------------------------------------------
# Signature and structure
# --------------------------------------------------------------------------------------


def test_a_valid_pdf_passes_with_the_right_page_count() -> None:
    for pages in (1, 2, 7, 25):
        scratch, size, checksum = _write(make_pdf(pages, marker=f"p{pages}"))
        result = validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)
        assert result.page_count == pages
        assert result.size == size
        assert result.checksum == checksum


def test_content_that_is_not_a_pdf_is_refused() -> None:
    scratch, size, checksum = _write(NOT_A_PDF)
    with pytest.raises(validation.CorruptPdfError, match="not a valid PDF"):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)


def test_a_pdf_header_with_a_broken_body_is_refused() -> None:
    """Proves validation is structural, not just a magic-byte sniff."""
    scratch, size, checksum = _write(CORRUPT_PDF)
    validation.check_pdf_signature(scratch)  # the header alone is fine
    with pytest.raises(validation.CorruptPdfError):
        validation.read_page_count(scratch, max_pages=5000)


def test_a_truncated_pdf_is_refused() -> None:
    scratch, size, checksum = _write(truncated_pdf(6))
    with pytest.raises(validation.CorruptPdfError):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)


def test_an_encrypted_pdf_is_refused_as_encrypted_not_corrupt() -> None:
    """The distinction matters: the user can fix a password, not a corruption."""
    scratch, size, checksum = _write(make_pdf(3, password="letmein"))
    with pytest.raises(validation.EncryptedPdfError, match="password"):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)


def test_the_page_limit_is_enforced() -> None:
    scratch, size, checksum = _write(make_pdf(10, marker="many"))
    with pytest.raises(validation.CorruptPdfError, match="too many pages"):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5)


def test_a_pdf_within_the_page_limit_is_accepted() -> None:
    scratch, size, checksum = _write(make_pdf(5, marker="exactly"))
    assert validation.validate_pdf_file(
        scratch, size=size, checksum=checksum, max_pages=5
    ).page_count == 5


def test_check_pdf_signature_leaves_the_handle_rewound() -> None:
    """The parser reads from the start, so the signature check must not consume bytes."""
    scratch, _, _ = _write(make_pdf(1))
    scratch.seek(10)
    validation.check_pdf_signature(scratch)
    assert scratch.tell() == 0


@pytest.mark.parametrize(
    "content",
    [
        b"PDF-1.7 no percent",
        b"\x00\x00%PDF-1.7",
        b"%PD",
        b"<html><body>not a pdf</body></html>",
        b"PK\x03\x04 a zip file",
        b"\x89PNG\r\n\x1a\n a png",
    ],
)
def test_other_file_types_are_refused_by_the_signature_check(content: bytes) -> None:
    """A PDF extension on a zip, a PNG or an HTML page gets nowhere."""
    scratch, size, checksum = _write(content)
    with pytest.raises(validation.CorruptPdfError):
        validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)


def test_every_rejection_is_a_pdf_validation_error() -> None:
    """One base class, so the endpoint can map the whole family without missing a case."""
    for error_type in (
        validation.EmptyFileError,
        validation.FileTooLargeError,
        validation.UnsupportedFileTypeError,
        validation.EncryptedPdfError,
        validation.CorruptPdfError,
    ):
        assert issubclass(error_type, validation.PdfValidationError)


def test_rejection_messages_carry_no_internal_detail() -> None:
    """Messages are shown to users, so they must not leak paths or parser internals."""
    cases: list[tuple[type[Exception], bytes]] = [
        (validation.CorruptPdfError, NOT_A_PDF),
        (validation.CorruptPdfError, CORRUPT_PDF),
        (validation.EncryptedPdfError, make_pdf(1, password="pw")),
    ]
    for expected, content in cases:
        scratch, size, checksum = _write(content)
        with pytest.raises(expected) as caught:
            validation.validate_pdf_file(scratch, size=size, checksum=checksum, max_pages=5000)
        message = str(caught.value)
        assert "/" not in message.replace("PDF", "")
        assert "Traceback" not in message
        assert "pypdf" not in message.lower()


# --------------------------------------------------------------------------------------
# Default titles
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("filename", "expected"),
    [
        ("Biology Notes.pdf", "Biology Notes"),
        ("notes.PDF", "notes"),
        ("  padded  .pdf", "padded"),
        ("multiple   spaces.pdf", "multiple spaces"),
        ("no-extension", "no-extension"),
        (".pdf", "Untitled document"),
        ("...pdf", "Untitled document"),
        ("report.final.pdf", "report.final"),
    ],
)
def test_default_titles(filename: str, expected: str) -> None:
    assert validation.default_title_from_filename(filename, max_length=255) == expected


def test_a_long_filename_is_truncated_to_the_title_limit() -> None:
    title = validation.default_title_from_filename("x" * 400 + ".pdf", max_length=255)
    assert len(title) == 255


def test_a_default_title_is_never_blank() -> None:
    """A blank title would violate the database's not-blank constraint."""
    for filename in [".pdf", "   .pdf", "...pdf", ". .pdf"]:
        assert validation.default_title_from_filename(filename, max_length=255).strip()
