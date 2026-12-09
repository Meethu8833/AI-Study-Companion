"""Generated PDF fixtures.

Every PDF used in the tests is built here with ``pypdf``, which the application already
depends on. No binary fixture file is committed, so there is nothing to review for safety,
nothing that can drift from the parser's expectations, and no large blob in git history.

Sizes are kept tiny. The size-limit tests lower ``MAX_UPLOAD_SIZE_BYTES`` instead of
building a 50 MiB file: the limit is a configured number, so testing it with a small
configured value exercises exactly the same code path in a fraction of the time.
"""

import io

from pypdf import PdfWriter

#: Smallest page size pypdf will accept; the content is irrelevant to every assertion.
_PAGE_WIDTH = 200
_PAGE_HEIGHT = 200


def make_pdf(pages: int = 1, *, password: str | None = None, marker: str | None = None) -> bytes:
    """A valid PDF with ``pages`` blank pages.

    ``marker`` adds a unique piece of metadata, which changes the bytes and therefore the
    SHA-256. Use it when a test needs two *different* documents; omit it when a test needs
    two *identical* ones (the duplicate-detection tests).

    ``password`` produces an encrypted PDF, for the password-protected rejection test.
    """
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=_PAGE_WIDTH, height=_PAGE_HEIGHT)
    if marker is not None:
        writer.add_metadata({"/Title": marker})
    if password is not None:
        writer.encrypt(password)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def make_pdf_of_at_least(target_bytes: int, *, pages: int = 1) -> bytes:
    """A valid, parseable PDF padded with a trailing comment to at least ``target_bytes``.

    Appending a ``%`` comment after the trailer leaves the document readable (verified in
    the tests), so this gives a file that is genuinely oversized *and* genuinely a PDF.
    That matters: it proves the size limit rejects it, rather than the PDF parser doing so
    for an unrelated reason.
    """
    base = make_pdf(pages)
    if len(base) >= target_bytes:
        return base
    padding = target_bytes - len(base)
    return base + b"\n%" + (b"P" * padding)


#: Not a PDF at all: the signature check must reject it whatever the filename claims.
NOT_A_PDF = b"This is a plain text file pretending to be a PDF.\n" * 4

#: A PDF header followed by rubbish: passes the magic-byte check, fails structural parsing.
#: This is what proves validation goes beyond sniffing the first five bytes.
CORRUPT_PDF = b"%PDF-1.7\n" + b"\x00\x01garbage objects that are not a pdf body\n" * 8


def truncated_pdf(pages: int = 5) -> bytes:
    """A real PDF cut in half: a plausible-looking file whose xref/trailer is gone."""
    full = make_pdf(pages)
    return full[: len(full) // 2]
