"""Document API tests: upload, validation, listing, rename, delete, download, preview.

Every test runs against the real PostgreSQL test database and a throwaway storage
directory (see ``conftest.py``). Nothing here writes to development data.
"""

import hashlib
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Document
from app.storage import LocalDocumentStorage
from tests.integration.conftest import Account
from tests.support.pdfs import (
    CORRUPT_PDF,
    NOT_A_PDF,
    make_pdf,
    make_pdf_of_at_least,
    truncated_pdf,
)

pytestmark = pytest.mark.integration

DOCUMENTS_URL = "/api/v1/documents"


# --------------------------------------------------------------------------------------
# Upload: the happy path and what gets persisted
# --------------------------------------------------------------------------------------


def test_upload_valid_pdf_returns_201_with_metadata(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    content = make_pdf(3)
    response = upload_pdf(account, content, filename="Chapter One.pdf")

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["page_count"] == 3
    assert body["file_size"] == len(content)
    assert body["checksum"] == hashlib.sha256(content).hexdigest()
    assert body["mime_type"] == "application/pdf"
    assert body["original_filename"] == "Chapter One.pdf"
    # The title defaults to the filename without its extension.
    assert body["title"] == "Chapter One"
    assert body["status"] == "uploaded"
    uuid.UUID(body["id"])  # a real UUID, not an integer or a path


def test_upload_persists_the_row_and_the_file(
    upload_pdf: Callable[..., Any], account: Account, db: Session, storage_root: Path
) -> None:
    """Both halves of the write actually happened, and the bytes on disk are the bytes sent."""
    content = make_pdf(2)
    response = upload_pdf(account, content)
    assert response.status_code == 201

    document = db.scalar(select(Document).where(Document.id == uuid.UUID(response.json()["id"])))
    assert document is not None
    assert document.user_id == account.user.id
    assert document.file_size == len(content)

    stored = storage_root / document.storage_key
    assert stored.is_file()
    assert stored.read_bytes() == content


def test_upload_accepts_an_explicit_title(upload_pdf: Callable[..., Any], account: Account) -> None:
    response = upload_pdf(account, make_pdf(1), filename="raw-name.pdf", title="  My Study Notes  ")
    assert response.status_code == 201
    assert response.json()["title"] == "My Study Notes"  # trimmed


def test_upload_never_exposes_the_storage_key_or_a_path(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    """A client must not learn where (or how) the file is stored."""
    response = upload_pdf(account, make_pdf(1))
    body = response.json()
    assert "storage_key" not in body
    assert "path" not in body
    # The published fields are exactly these: a new one has to be added deliberately,
    # rather than appearing because a model gained a column.
    assert set(body) == {
        "id",
        "title",
        "original_filename",
        "mime_type",
        "file_size",
        "page_count",
        "checksum",
        "status",
        "created_at",
        "updated_at",
    }
    # No value looks like a filesystem path. mime_type contains the only legitimate slash.
    path_like = {
        key: value
        for key, value in body.items()
        if isinstance(value, str) and "/" in value and key != "mime_type"
    }
    assert path_like == {}


def test_storage_key_is_not_derived_from_the_filename(
    upload_pdf: Callable[..., Any], account: Account, db: Session
) -> None:
    """A user-supplied name must never become part of a filesystem path."""
    response = upload_pdf(account, make_pdf(1), filename="../../etc/passwd.pdf")
    assert response.status_code == 201
    document = db.scalar(select(Document).where(Document.id == uuid.UUID(response.json()["id"])))
    assert document is not None
    assert "passwd" not in document.storage_key
    assert ".." not in document.storage_key
    # The display name keeps only the basename.
    assert document.original_filename == "passwd.pdf"


# --------------------------------------------------------------------------------------
# Upload: rejection
# --------------------------------------------------------------------------------------


def test_empty_file_is_rejected(upload_pdf: Callable[..., Any], account: Account) -> None:
    response = upload_pdf(account, b"")
    assert response.status_code == 400
    assert "empty" in response.json()["detail"].lower()


def test_non_pdf_extension_is_rejected(upload_pdf: Callable[..., Any], account: Account) -> None:
    response = upload_pdf(account, make_pdf(1), filename="notes.txt", content_type="text/plain")
    assert response.status_code == 400
    assert "PDF" in response.json()["detail"]


def test_wrong_declared_content_type_is_rejected(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    response = upload_pdf(account, make_pdf(1), content_type="image/png")
    assert response.status_code == 400


def test_pdf_filename_with_non_pdf_content_is_rejected(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path
) -> None:
    """A misleading filename and content type cannot get a non-PDF accepted.

    This is the test that proves validation looks at the bytes: the name says .pdf and the
    header says application/pdf, and it is still refused.
    """
    response = upload_pdf(account, NOT_A_PDF, filename="definitely-a.pdf")
    assert response.status_code == 400
    assert "not a valid PDF" in response.json()["detail"]
    # And nothing was stored on the way to rejecting it.
    assert not list(storage_root.rglob("*.pdf"))


def test_corrupt_pdf_is_rejected(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path
) -> None:
    """Right magic bytes, unparseable body: the structural check has to catch this."""
    response = upload_pdf(account, CORRUPT_PDF)
    assert response.status_code == 400
    assert not list(storage_root.rglob("*.pdf"))


def test_truncated_pdf_is_rejected(upload_pdf: Callable[..., Any], account: Account) -> None:
    response = upload_pdf(account, truncated_pdf(5))
    assert response.status_code == 400


def test_password_protected_pdf_is_rejected(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path
) -> None:
    response = upload_pdf(account, make_pdf(2, password="secret"))
    assert response.status_code == 400
    assert "password" in response.json()["detail"].lower()
    assert not list(storage_root.rglob("*.pdf"))


def test_octet_stream_content_type_is_accepted(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    """Several real clients send application/octet-stream for a PDF.

    It is accepted because the signature and structure checks are what actually decide,
    and they ran and passed.
    """
    response = upload_pdf(account, make_pdf(2), content_type="application/octet-stream")
    assert response.status_code == 201
    assert response.json()["page_count"] == 2


def test_missing_filename_is_rejected(client: TestClient, account: Account) -> None:
    response = client.post(
        DOCUMENTS_URL,
        headers=account.headers,
        files={"file": ("", make_pdf(1), "application/pdf")},
    )
    assert response.status_code in {400, 422}


# --------------------------------------------------------------------------------------
# Upload: the size limit
# --------------------------------------------------------------------------------------


def test_oversized_upload_is_rejected_with_413(
    client: TestClient, account: Account, monkeypatch: pytest.MonkeyPatch, storage_root: Path
) -> None:
    """The limit is configuration, so it is tested by lowering it, not by building 50 MiB.

    The file is a genuinely valid PDF, padded past the limit, which is what makes this a
    test of the size check rather than of the parser.
    """
    from app.core.config import get_settings

    settings = get_settings()
    monkeypatch.setattr(settings, "MAX_UPLOAD_SIZE_BYTES", 4096, raising=True)

    response = client.post(
        DOCUMENTS_URL,
        headers=account.headers,
        files={"file": ("big.pdf", make_pdf_of_at_least(20_000), "application/pdf")},
    )
    assert response.status_code == 413, response.text
    assert not list(storage_root.rglob("*.pdf"))


def test_a_file_within_the_lowered_limit_still_succeeds(
    client: TestClient, account: Account, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The limit rejects what is over it and nothing else (guards against an off-by-one)."""
    from app.core.config import get_settings

    monkeypatch.setattr(get_settings(), "MAX_UPLOAD_SIZE_BYTES", 2_000_000, raising=True)
    response = client.post(
        DOCUMENTS_URL,
        headers=account.headers,
        files={"file": ("ok.pdf", make_pdf(2), "application/pdf")},
    )
    assert response.status_code == 201


def test_the_padded_test_pdf_is_really_a_valid_pdf(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    """Supports the size-limit test above.

    If padding broke the PDF, that test would pass for the wrong reason (the parser
    rejecting it rather than the size check). This proves the padded file is accepted when
    the limit allows it.
    """
    response = upload_pdf(account, make_pdf_of_at_least(20_000))
    assert response.status_code == 201
    assert response.json()["file_size"] >= 20_000


# --------------------------------------------------------------------------------------
# Duplicate detection
# --------------------------------------------------------------------------------------


def test_duplicate_upload_by_the_same_user_is_rejected_with_409(
    upload_pdf: Callable[..., Any], account: Account
) -> None:
    content = make_pdf(2, marker="same")
    first = upload_pdf(account, content)
    assert first.status_code == 201

    second = upload_pdf(account, content, filename="a-different-name.pdf")
    assert second.status_code == 409
    # The message names the user's own existing document, which is theirs to know about.
    assert first.json()["title"] in second.json()["detail"]


def test_duplicate_rejection_does_not_store_a_second_file(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path
) -> None:
    content = make_pdf(2, marker="once")
    upload_pdf(account, content)
    before = sorted(path.name for path in storage_root.rglob("*.pdf"))

    upload_pdf(account, content)
    after = sorted(path.name for path in storage_root.rglob("*.pdf"))
    assert after == before, "the rejected duplicate left a file behind"


def test_two_users_may_upload_identical_files(
    upload_pdf: Callable[..., Any], account: Account, other_account: Account, db: Session
) -> None:
    """Duplicate detection is per user: a shared textbook is not a conflict."""
    content = make_pdf(2, marker="shared")

    mine = upload_pdf(account, content)
    theirs = upload_pdf(other_account, content)

    assert mine.status_code == 201
    assert theirs.status_code == 201
    assert mine.json()["checksum"] == theirs.json()["checksum"]
    assert mine.json()["id"] != theirs.json()["id"]
    # Two independent rows and two independent stored files.
    rows = list(db.scalars(select(Document).where(Document.checksum == mine.json()["checksum"])))
    assert len({row.storage_key for row in rows}) == 2


def test_duplicate_detection_does_not_reveal_another_users_document(
    upload_pdf: Callable[..., Any], account: Account, other_account: Account
) -> None:
    """Uploading a file someone else already has must look completely ordinary."""
    content = make_pdf(2, marker="not-yours")
    upload_pdf(other_account, content, title="Their Private Title")

    response = upload_pdf(account, content)
    assert response.status_code == 201
    assert "Their Private Title" not in response.text


# --------------------------------------------------------------------------------------
# Listing, search, sorting, pagination
# --------------------------------------------------------------------------------------


def test_listing_returns_only_the_callers_documents(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account, other_account: Account
) -> None:
    upload_pdf(account, make_pdf(1, marker="mine"), title="Mine")
    upload_pdf(other_account, make_pdf(1, marker="theirs"), title="Theirs")

    response = client.get(DOCUMENTS_URL, headers=account.headers)
    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 1
    assert [item["title"] for item in body["items"]] == ["Mine"]
    assert "Theirs" not in response.text


def test_listing_defaults_to_newest_first(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    for index in range(3):
        upload_pdf(account, make_pdf(1, marker=f"doc{index}"), title=f"Document {index}")

    body = client.get(DOCUMENTS_URL, headers=account.headers).json()
    assert body["sort"] == "-created_at"
    assert [item["title"] for item in body["items"]] == ["Document 2", "Document 1", "Document 0"]


def test_listing_paginates(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    for index in range(5):
        upload_pdf(account, make_pdf(1, marker=f"p{index}"), title=f"Doc {index}")

    first = client.get(DOCUMENTS_URL, headers=account.headers, params={"page": 1, "page_size": 2}).json()
    assert first["total"] == 5
    assert first["pages"] == 3
    assert first["page"] == 1
    assert len(first["items"]) == 2

    last = client.get(DOCUMENTS_URL, headers=account.headers, params={"page": 3, "page_size": 2}).json()
    assert len(last["items"]) == 1

    # Pages must not overlap, which is what the ordering tiebreaker guarantees.
    second = client.get(DOCUMENTS_URL, headers=account.headers, params={"page": 2, "page_size": 2}).json()
    ids = [item["id"] for page in (first, second, last) for item in page["items"]]
    assert len(ids) == len(set(ids)) == 5


def test_pagination_is_deterministic_for_identical_sort_keys(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    """Six documents with the same title: without a unique tiebreaker, paging repeats rows."""
    for index in range(6):
        upload_pdf(account, make_pdf(1, marker=f"tie{index}"), title="Same Title")

    collected: list[str] = []
    for page in (1, 2, 3):
        body = client.get(
            DOCUMENTS_URL, headers=account.headers, params={"page": page, "page_size": 2, "sort": "title"}
        ).json()
        collected.extend(item["id"] for item in body["items"])
    assert len(collected) == len(set(collected)) == 6


def test_page_size_is_capped(upload_pdf: Callable[..., Any], client: TestClient, account: Account) -> None:
    response = client.get(DOCUMENTS_URL, headers=account.headers, params={"page_size": 5000})
    assert response.status_code == 422  # rejected by the Query bound, not silently clamped


def test_search_matches_titles_case_insensitively(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    upload_pdf(account, make_pdf(1, marker="bio"), title="Biology Revision")
    upload_pdf(account, make_pdf(1, marker="chem"), title="Chemistry Notes")

    body = client.get(DOCUMENTS_URL, headers=account.headers, params={"search": "bIoLoGy"}).json()
    assert [item["title"] for item in body["items"]] == ["Biology Revision"]
    assert body["total"] == 1
    assert body["search"] == "bIoLoGy"


def test_search_treats_like_wildcards_literally(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    """A '%' in the search box must not match everything."""
    upload_pdf(account, make_pdf(1, marker="a"), title="Plain Title")
    upload_pdf(account, make_pdf(1, marker="b"), title="100% Complete")

    body = client.get(DOCUMENTS_URL, headers=account.headers, params={"search": "%"}).json()
    assert [item["title"] for item in body["items"]] == ["100% Complete"]


def test_search_scopes_to_the_caller(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account, other_account: Account
) -> None:
    upload_pdf(other_account, make_pdf(1, marker="secret"), title="Secret Plans")
    body = client.get(DOCUMENTS_URL, headers=account.headers, params={"search": "Secret"}).json()
    assert body["total"] == 0
    assert body["items"] == []


@pytest.mark.parametrize(
    ("sort", "expected"),
    [
        ("title", ["Alpha", "Beta", "Gamma"]),
        ("-title", ["Gamma", "Beta", "Alpha"]),
        ("created_at", ["Gamma", "Beta", "Alpha"]),
        ("-created_at", ["Alpha", "Beta", "Gamma"]),
    ],
)
def test_sorting_allow_list(
    upload_pdf: Callable[..., Any],
    client: TestClient,
    account: Account,
    sort: str,
    expected: list[str],
) -> None:
    # Uploaded newest-last, so creation order is Gamma, Beta, Alpha.
    for title in ("Gamma", "Beta", "Alpha"):
        upload_pdf(account, make_pdf(1, marker=title), title=title)

    body = client.get(DOCUMENTS_URL, headers=account.headers, params={"sort": sort}).json()
    assert [item["title"] for item in body["items"]] == expected


def test_sorting_by_size(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    upload_pdf(account, make_pdf(1, marker="small"), title="Small")
    upload_pdf(account, make_pdf_of_at_least(9_000), title="Large")

    body = client.get(DOCUMENTS_URL, headers=account.headers, params={"sort": "-file_size"}).json()
    assert [item["title"] for item in body["items"]] == ["Large", "Small"]


def test_an_unknown_sort_value_is_rejected(client: TestClient, account: Account) -> None:
    """Sorting is an allow-list, so an arbitrary column name cannot reach the ORDER BY."""
    response = client.get(DOCUMENTS_URL, headers=account.headers, params={"sort": "password_hash"})
    assert response.status_code == 422


def test_empty_listing(client: TestClient, account: Account) -> None:
    body = client.get(DOCUMENTS_URL, headers=account.headers).json()
    assert body == {
        "items": [],
        "total": 0,
        "page": 1,
        "page_size": 20,
        "pages": 0,
        "sort": "-created_at",
        "search": None,
    }


# --------------------------------------------------------------------------------------
# Single document, rename
# --------------------------------------------------------------------------------------


def test_get_single_document(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers)
    assert response.status_code == 200
    assert response.json()["id"] == created["id"]
    assert "storage_key" not in response.json()


def test_rename_updates_the_title_only(
    client: TestClient,
    account: Account,
    stored_document: Callable[..., dict[str, Any]],
    db: Session,
    storage_root: Path,
) -> None:
    created = stored_document()
    before = db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"])))
    assert before is not None
    original_key = before.storage_key
    stored_path = storage_root / original_key

    response = client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers, json={"title": "Renamed Title"}
    )
    assert response.status_code == 200
    assert response.json()["title"] == "Renamed Title"
    # The file is neither renamed nor moved.
    db.expire_all()
    after = db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"])))
    assert after is not None
    assert after.storage_key == original_key
    assert stored_path.is_file()
    assert after.original_filename == created["original_filename"]


@pytest.mark.parametrize("title", ["", "   ", "\t\n"])
def test_rename_rejects_a_blank_title(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]], title: str
) -> None:
    created = stored_document()
    response = client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers, json={"title": title}
    )
    assert response.status_code == 422


def test_rename_rejects_an_overlong_title(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    response = client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers, json={"title": "x" * 256}
    )
    assert response.status_code == 422


def test_rename_trims_whitespace(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    response = client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers, json={"title": "  Trimmed  "}
    )
    assert response.json()["title"] == "Trimmed"


# --------------------------------------------------------------------------------------
# Download and preview
# --------------------------------------------------------------------------------------


def test_download_returns_the_exact_bytes_as_an_attachment(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    content = make_pdf(3, marker="download")
    created = upload_pdf(account, content, filename="My Notes.pdf").json()

    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    assert response.status_code == 200
    assert response.content == content
    assert response.headers["content-type"] == "application/pdf"
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("attachment;")
    assert "My Notes.pdf" in disposition or "My%20Notes.pdf" in disposition


def test_preview_returns_the_bytes_inline_with_safe_headers(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    content = make_pdf(2, marker="preview")
    created = upload_pdf(account, content).json()

    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/preview", headers=account.headers)
    assert response.status_code == 200
    assert response.content == content
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["content-disposition"].startswith("inline;")
    # MIME sniffing off, and nothing cached to disk or to a shared cache.
    assert response.headers["x-content-type-options"] == "nosniff"
    cache_control = response.headers["cache-control"]
    assert "no-store" in cache_control
    assert "private" in cache_control


def test_pdf_responses_do_not_leak_a_filesystem_path(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    for suffix in ("download", "preview"):
        response = client.get(f"{DOCUMENTS_URL}/{created['id']}/{suffix}", headers=account.headers)
        joined_headers = " ".join(f"{key}: {value}" for key, value in response.headers.items())
        assert "/tmp" not in joined_headers
        assert "storage" not in joined_headers.lower()


def test_content_disposition_is_safe_for_a_hostile_filename(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """A filename with quotes and newlines must not be able to inject a header."""
    created = upload_pdf(account, make_pdf(1), filename='ev"il\ttab.pdf').json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    assert response.status_code == 200
    disposition = response.headers["content-disposition"]
    assert "\n" not in disposition and "\r" not in disposition
    # The raw quote never appears unescaped inside the quoted ASCII fallback.
    assert disposition.count('"') == 2


def test_content_disposition_is_named_after_the_title(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """The header carries the title, so curl saves the same name the UI would."""
    created = upload_pdf(account, make_pdf(1), filename="raw-upload-name.pdf", title="Chapter One").json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    disposition = response.headers["content-disposition"]
    assert "Chapter One.pdf" in disposition
    assert "raw-upload-name" not in disposition


def test_content_disposition_follows_a_rename(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """The regression: original_filename never changes, so the header must not use it."""
    created = upload_pdf(account, make_pdf(1), filename="original.pdf", title="Before").json()
    renamed = client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", json={"title": "After The Rename"}, headers=account.headers
    )
    assert renamed.status_code == 200

    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    disposition = response.headers["content-disposition"]
    assert "After The Rename.pdf" in disposition
    assert "Before" not in disposition
    assert "original.pdf" not in disposition


def test_content_disposition_has_exactly_one_pdf_extension(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """A title the user typed with ".pdf" must not download as ".pdf.pdf"."""
    created = upload_pdf(account, make_pdf(1), filename="x.pdf", title="Notes.pdf").json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    disposition = response.headers["content-disposition"]
    assert "Notes.pdf" in disposition
    assert ".pdf.pdf" not in disposition


def test_content_disposition_percent_encodes_a_unicode_title(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """``filename*`` carries the real name; ``filename`` stays ASCII for old clients."""
    created = upload_pdf(account, make_pdf(1), filename="x.pdf", title="Ωμέγα").json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    disposition = response.headers["content-disposition"]
    # RFC 5987: percent-encoded UTF-8 after filename*=UTF-8''
    assert "filename*=UTF-8''" in disposition
    assert quote("Ωμέγα.pdf", safe="") in disposition
    # The header itself must stay ASCII-safe, so it can never break the response.
    disposition.encode("ascii")


@pytest.mark.parametrize("title", ["Ωμέγα", "പഠന കുറിപ്പുകൾ", "日本語", "Notes 🙂", "Résumé"])
def test_download_succeeds_for_any_unicode_title(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any], title: str
) -> None:
    """Regression: a non-ASCII title used to 500.

    Starlette encodes response headers as latin-1, and the ASCII fallback was built with
    ``str.isalnum()``, which is true for "Ω" and "പ". Such a character therefore reached
    the header and raised UnicodeEncodeError, failing the whole download.
    """
    created = upload_pdf(account, make_pdf(1), filename="x.pdf", title=title).json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)

    assert response.status_code == 200
    assert response.content.startswith(b"%PDF-")
    # The quoted `filename` parameter must be pure ASCII; `filename*` carries the real name.
    response.headers["content-disposition"].encode("ascii")


def test_content_disposition_strips_path_separators_from_a_title(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """A title is user-controlled text and must never arrive looking like a path."""
    created = upload_pdf(account, make_pdf(1), filename="x.pdf", title="../../etc/passwd").json()
    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    disposition = response.headers["content-disposition"]
    assert "../" not in disposition
    assert "%2F" not in disposition.upper().replace("UTF-8''", "")


def test_download_bytes_are_unchanged_by_the_filename_handling(
    client: TestClient, account: Account, upload_pdf: Callable[..., Any]
) -> None:
    """Renaming changes the suggested name only: the stored bytes are byte-identical."""
    content = make_pdf(2)
    created = upload_pdf(account, content, filename="x.pdf", title="Original").json()
    client.patch(
        f"{DOCUMENTS_URL}/{created['id']}", json={"title": "Renamed"}, headers=account.headers
    )

    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    assert response.status_code == 200
    assert response.content == content


def test_download_404s_when_the_stored_file_is_missing(
    client: TestClient,
    account: Account,
    stored_document: Callable[..., dict[str, Any]],
    db: Session,
    storage_root: Path,
) -> None:
    """A row without its bytes: reported as not found, not as a 500."""
    created = stored_document()
    document = db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"])))
    assert document is not None
    (storage_root / document.storage_key).unlink()

    response = client.get(f"{DOCUMENTS_URL}/{created['id']}/download", headers=account.headers)
    assert response.status_code == 404
    assert "upload it again" in response.json()["detail"]


# --------------------------------------------------------------------------------------
# Deletion
# --------------------------------------------------------------------------------------


def test_delete_removes_the_row_and_the_file(
    client: TestClient,
    account: Account,
    stored_document: Callable[..., dict[str, Any]],
    db: Session,
    storage_root: Path,
) -> None:
    created = stored_document()
    document = db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"])))
    assert document is not None
    stored_path = storage_root / document.storage_key
    assert stored_path.is_file()

    response = client.delete(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers)
    assert response.status_code == 200
    assert response.json() == {"id": created["id"], "deleted": True, "storage_deleted": True}

    db.expire_all()
    assert db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"]))) is None
    assert not stored_path.exists()


def test_delete_succeeds_when_the_file_is_already_gone(
    client: TestClient,
    account: Account,
    stored_document: Callable[..., dict[str, Any]],
    db: Session,
    storage_root: Path,
) -> None:
    """A missing file is a consistent end state, so deletion reports success.

    ``storage_deleted`` is False, which is how the caller can tell the difference.
    """
    created = stored_document()
    document = db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"])))
    assert document is not None
    (storage_root / document.storage_key).unlink()

    response = client.delete(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers)
    assert response.status_code == 200
    assert response.json()["deleted"] is True
    assert response.json()["storage_deleted"] is False
    db.expire_all()
    assert db.scalar(select(Document).where(Document.id == uuid.UUID(created["id"]))) is None


def test_deleting_twice_404s_the_second_time(
    client: TestClient, account: Account, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    assert client.delete(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers).status_code == 200
    assert client.delete(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers).status_code == 404


def test_delete_frees_the_checksum_for_reupload(
    upload_pdf: Callable[..., Any], client: TestClient, account: Account
) -> None:
    content = make_pdf(2, marker="reupload")
    created = upload_pdf(account, content).json()
    client.delete(f"{DOCUMENTS_URL}/{created['id']}", headers=account.headers)

    again = upload_pdf(account, content)
    assert again.status_code == 201


# --------------------------------------------------------------------------------------
# Authentication and cross-user isolation
# --------------------------------------------------------------------------------------


def _endpoints(document_id: str) -> list[tuple[str, str]]:
    """Every document endpoint, as (method, url)."""
    return [
        ("POST", DOCUMENTS_URL),
        ("GET", DOCUMENTS_URL),
        ("GET", f"{DOCUMENTS_URL}/{document_id}"),
        ("PATCH", f"{DOCUMENTS_URL}/{document_id}"),
        ("DELETE", f"{DOCUMENTS_URL}/{document_id}"),
        ("GET", f"{DOCUMENTS_URL}/{document_id}/download"),
        ("GET", f"{DOCUMENTS_URL}/{document_id}/preview"),
    ]


def test_every_endpoint_requires_authentication(
    client: TestClient, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    for method, url in _endpoints(created["id"]):
        response = client.request(method, url, json={"title": "x"} if method == "PATCH" else None)
        assert response.status_code == 401, f"{method} {url} returned {response.status_code}"


def test_an_invalid_token_is_rejected_everywhere(
    client: TestClient, stored_document: Callable[..., dict[str, Any]]
) -> None:
    created = stored_document()
    headers = {"Authorization": "Bearer not-a-real-token"}
    for method, url in _endpoints(created["id"]):
        response = client.request(
            method, url, headers=headers, json={"title": "x"} if method == "PATCH" else None
        )
        assert response.status_code == 401, f"{method} {url} returned {response.status_code}"


def test_another_users_document_is_404_on_every_endpoint(
    client: TestClient,
    account: Account,
    other_account: Account,
    upload_pdf: Callable[..., Any],
) -> None:
    """The core isolation guarantee: someone else's document does not exist to me.

    404 rather than 403, so the response cannot be used to discover which IDs are real.
    """
    theirs = upload_pdf(other_account, make_pdf(2, marker="private"), title="Private").json()

    for method, url in _endpoints(theirs["id"]):
        if url == DOCUMENTS_URL:
            continue  # collection endpoints are covered by the listing tests
        response = client.request(
            method, url, headers=account.headers, json={"title": "hijacked"} if method == "PATCH" else None
        )
        assert response.status_code == 404, f"{method} {url} returned {response.status_code}"


def test_a_missing_document_and_someone_elses_are_indistinguishable(
    client: TestClient, account: Account, other_account: Account, upload_pdf: Callable[..., Any]
) -> None:
    theirs = upload_pdf(other_account, make_pdf(1, marker="x")).json()
    nonexistent = uuid.uuid4()

    theirs_response = client.get(f"{DOCUMENTS_URL}/{theirs['id']}", headers=account.headers)
    missing_response = client.get(f"{DOCUMENTS_URL}/{nonexistent}", headers=account.headers)

    assert theirs_response.status_code == missing_response.status_code == 404
    assert theirs_response.json() == missing_response.json()


def test_a_rename_cannot_touch_another_users_document(
    client: TestClient,
    account: Account,
    other_account: Account,
    upload_pdf: Callable[..., Any],
    db: Session,
) -> None:
    theirs = upload_pdf(other_account, make_pdf(1, marker="keep"), title="Keep This").json()
    client.patch(
        f"{DOCUMENTS_URL}/{theirs['id']}", headers=account.headers, json={"title": "Hijacked"}
    )
    db.expire_all()
    row = db.scalar(select(Document).where(Document.id == uuid.UUID(theirs["id"])))
    assert row is not None
    assert row.title == "Keep This"


def test_a_delete_cannot_remove_another_users_file(
    client: TestClient,
    account: Account,
    other_account: Account,
    upload_pdf: Callable[..., Any],
    db: Session,
    storage_root: Path,
) -> None:
    """Never delete another user's file: the row and the bytes both survive."""
    theirs = upload_pdf(other_account, make_pdf(1, marker="safe")).json()
    row = db.scalar(select(Document).where(Document.id == uuid.UUID(theirs["id"])))
    assert row is not None
    stored_path = storage_root / row.storage_key

    response = client.delete(f"{DOCUMENTS_URL}/{theirs['id']}", headers=account.headers)
    assert response.status_code == 404
    db.expire_all()
    assert db.scalar(select(Document).where(Document.id == uuid.UUID(theirs["id"]))) is not None
    assert stored_path.is_file()


def test_a_user_id_in_the_request_body_is_ignored(
    client: TestClient, account: Account, other_account: Account
) -> None:
    """Ownership comes from the token, never from the request."""
    response = client.post(
        DOCUMENTS_URL,
        headers=account.headers,
        files={"file": ("notes.pdf", make_pdf(1), "application/pdf")},
        data={"user_id": str(other_account.user.id), "title": "Mine"},
    )
    assert response.status_code == 201
    listing = client.get(DOCUMENTS_URL, headers=other_account.headers).json()
    assert listing["total"] == 0, "the document was assigned to the wrong user"


def test_a_malformed_document_id_is_a_validation_error(
    client: TestClient, account: Account
) -> None:
    response = client.get(f"{DOCUMENTS_URL}/not-a-uuid", headers=account.headers)
    assert response.status_code == 422


# --------------------------------------------------------------------------------------
# Temporary file cleanup
# --------------------------------------------------------------------------------------


def test_no_temporary_artifacts_remain_after_uploads(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path
) -> None:
    """Neither a success nor a failure may leave a .part file in the storage root."""
    upload_pdf(account, make_pdf(2, marker="ok"))
    upload_pdf(account, CORRUPT_PDF)
    upload_pdf(account, b"")
    upload_pdf(account, make_pdf(1, password="pw"))

    leftovers = [path.name for path in storage_root.rglob("*") if path.is_file() and ".part" in path.name]
    assert leftovers == []
    hidden = [path.name for path in storage_root.rglob(".*") if path.is_file()]
    assert hidden == []


def test_storage_root_contains_only_successful_uploads(
    upload_pdf: Callable[..., Any], account: Account, storage_root: Path, db: Session
) -> None:
    """Every file on disk is referenced by a row, and every row has its file."""
    upload_pdf(account, make_pdf(1, marker="a"))
    upload_pdf(account, make_pdf(2, marker="b"))
    upload_pdf(account, CORRUPT_PDF)  # rejected

    keys_on_disk = {
        str(path.relative_to(storage_root)) for path in storage_root.rglob("*") if path.is_file()
    }
    keys_in_db = set(db.scalars(select(Document.storage_key)))
    assert keys_on_disk == keys_in_db
    assert len(keys_in_db) == 2
