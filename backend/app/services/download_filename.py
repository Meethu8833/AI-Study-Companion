"""The filename a document is downloaded under.

Kept out of the endpoint module (AGENTS.md rule 6) and out of ``document.py``, because it
is pure string handling with no session and no storage: that makes it unit-testable with no
database, which is where its tests live (``tests/core/test_download_filename.py``).

This mirrors ``frontend/src/documents/download.ts``. The frontend's download button is
what users actually click — it has to fetch the bytes with an ``Authorization`` header and
hand them over as an object URL, so the browser never sees this header on that path. This
function exists for the clients that *do* see it: ``curl``, a scripted API consumer, or any
future direct-link download. The two are deliberately kept equivalent so a file does not
change name depending on how it was fetched; the duplication is the price of the frontend
not being able to read the header it would otherwise reuse.
"""

import re
import unicodedata

#: Every document in the library is a PDF, so a download always gets this extension.
PDF_EXTENSION = ".pdf"

#: Used when a title yields nothing usable. Never empty: an empty ``filename`` parameter
#: makes a browser invent its own name.
DEFAULT_DOWNLOAD_FILENAME = "document.pdf"

_FALLBACK_STEM = "document"

#: Conservative on purpose, to stay portable across filesystems: ``/`` and ``\`` are path
#: separators, ``<>:"|?*`` are illegal on Windows, and the C0/C1 control characters include
#: the CR and LF that would otherwise let a title inject or truncate this header.
_UNSAFE_CHARACTERS = re.compile(r"[/\\<>:\"|?*\x00-\x1f\x7f-\x9f]")

#: Reserved device names on Windows: a file called ``CON`` or ``NUL.pdf`` cannot be created.
_WINDOWS_RESERVED_NAMES = re.compile(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE)

#: Filesystems cap a *filename* at 255 bytes, and most count bytes rather than characters,
#: so a CJK or emoji title costs more than its length suggests.
_MAX_FILENAME_BYTES = 255


def download_filename(title: str) -> str:
    """The filename to offer for a document with this title.

    Always ends in exactly one ``.pdf``: a title the user typed as ``"Notes.pdf"`` comes
    back as ``Notes.pdf``, not ``Notes.pdf.pdf``.

    Unicode is preserved rather than transliterated — the ``filename*`` parameter is
    percent-encoded UTF-8, so a title in Malayalam or Greek survives intact. Only genuinely
    unsafe characters are replaced.
    """
    return f"{_safe_stem(title)}{PDF_EXTENSION}"


def _safe_stem(title: str) -> str:
    """The filename without its extension: sanitised, length-bounded and never empty."""
    # NFC first, so a title whose characters arrived decomposed is measured and truncated
    # as the same string the user sees.
    normalised = unicodedata.normalize("NFC", title)

    # Only one extension is stripped, so "Report.v2.pdf" keeps its ".v2".
    without_extension = re.sub(r"\.pdf$", "", normalised, flags=re.IGNORECASE)

    # Replace with a space rather than deleting: "a/b" should read "a b", not "ab".
    sanitised = _UNSAFE_CHARACTERS.sub(" ", without_extension)
    # Collapses the runs the substitution above may have created, and any the title had.
    sanitised = " ".join(sanitised.split())
    # A trailing dot or space is silently stripped by Windows on write, which would turn
    # "Chapter 1." into a name nobody asked for.
    sanitised = sanitised.rstrip(". ")

    if not sanitised:
        return _FALLBACK_STEM
    if _WINDOWS_RESERVED_NAMES.match(sanitised):
        return f"{sanitised}-{_FALLBACK_STEM}"
    return _truncate_to_bytes(sanitised, _MAX_FILENAME_BYTES - len(PDF_EXTENSION))


def _truncate_to_bytes(value: str, limit: int) -> str:
    """Cut ``value`` to at most ``limit`` UTF-8 bytes without splitting a character."""
    encoded = value.encode("utf-8")
    if len(encoded) <= limit:
        return value
    # errors="ignore" drops the partial character the cut may have left at the end.
    truncated = encoded[:limit].decode("utf-8", errors="ignore").rstrip(". ")
    return truncated or _FALLBACK_STEM
