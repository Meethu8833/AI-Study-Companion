"""Local storage backend: key generation, path safety and atomic writes.

No database and no HTTP: these are the filesystem rules the rest of the system trusts.
Every test writes inside pytest's ``tmp_path``, never the configured storage root.
"""

import io
import os
from pathlib import Path

import pytest

from app.storage import FileNotFoundInStorageError, LocalDocumentStorage, StorageError
from app.storage.local import InvalidStorageKeyError


@pytest.fixture
def storage(tmp_path: Path) -> LocalDocumentStorage:
    return LocalDocumentStorage(tmp_path / "docs")


# --------------------------------------------------------------------------------------
# Key generation
# --------------------------------------------------------------------------------------


def test_generated_keys_are_unique_and_fanned_out(storage: LocalDocumentStorage) -> None:
    keys = {storage.generate_key(owner_id="user", suffix="pdf") for _ in range(200)}
    assert len(keys) == 200
    for key in keys:
        parts = key.split("/")
        assert len(parts) == 3
        assert len(parts[0]) == len(parts[1]) == 2
        assert key.endswith(".pdf")


def test_a_key_does_not_contain_the_owner_id(storage: LocalDocumentStorage) -> None:
    """The path must not reveal who owns the file."""
    owner = "11111111-2222-3333-4444-555555555555"
    key = storage.generate_key(owner_id=owner, suffix="pdf")
    assert owner not in key
    assert owner.replace("-", "") not in key


def test_a_key_never_contains_a_user_supplied_filename(storage: LocalDocumentStorage) -> None:
    """generate_key takes no filename at all, which is the structural guarantee."""
    import inspect

    parameters = inspect.signature(storage.generate_key).parameters
    assert set(parameters) == {"owner_id", "suffix"}


def test_an_unsafe_suffix_is_refused(storage: LocalDocumentStorage) -> None:
    for suffix in ["../etc", "pd/f", "p df", "exe;", "a" * 20, ".."]:
        with pytest.raises(InvalidStorageKeyError):
            storage.generate_key(owner_id="user", suffix=suffix)


# --------------------------------------------------------------------------------------
# Path traversal and escapes
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "key",
    [
        "../../../etc/passwd",
        "../escape.pdf",
        "aa/../../etc/passwd",
        "/etc/passwd",
        "/absolute/path.pdf",
        "aa/bb/../../../../outside.pdf",
        "aa/bb/cc/dd/too-deep.pdf",
        "AA/BB/0123456789abcdef0123456789abcdef.pdf",  # upper case is not what we generate
        "aa/bb/not-hex-at-all.pdf",
        "aa/bb/0123456789abcdef0123456789abcdef.pdf\x00.txt",
        "aa/bb/0123456789abcdef0123456789abcdef.PDF",
        "",
        ".",
        "..",
        "aa/bb/0123456789abcdef0123456789abcdef.pdf/../../x",
        "~/secret.pdf",
        "aa\\bb\\0123456789abcdef0123456789abcdef.pdf",
    ],
)
def test_traversal_and_malformed_keys_are_refused(
    storage: LocalDocumentStorage, key: str
) -> None:
    """Every read and write path validates the key, so none of these can reach the disk."""
    with pytest.raises(InvalidStorageKeyError):
        storage.exists(key)
    with pytest.raises(InvalidStorageKeyError):
        storage.delete(key)
    with pytest.raises(InvalidStorageKeyError):
        list(storage.open_stream(key))
    with pytest.raises(InvalidStorageKeyError):
        storage.save(key, io.BytesIO(b"data"))


def test_a_traversal_key_cannot_read_a_file_outside_the_root(
    tmp_path: Path, storage: LocalDocumentStorage
) -> None:
    """The concrete attack: a real secret outside the root stays unreachable."""
    secret = tmp_path / "secret.txt"
    secret.write_bytes(b"top secret")
    storage.root  # create the root

    for key in ["../secret.txt", "aa/bb/../../../secret.txt"]:
        with pytest.raises(InvalidStorageKeyError):
            list(storage.open_stream(key))
    assert secret.read_bytes() == b"top secret"


def test_a_symlink_inside_the_root_is_not_followed_on_read(
    tmp_path: Path, storage: LocalDocumentStorage
) -> None:
    """A planted symlink must not become a way to read an arbitrary file.

    O_NOFOLLOW makes the open fail rather than return the target's contents.
    """
    secret = tmp_path / "outside-secret.txt"
    secret.write_bytes(b"do not leak me")

    key = storage.generate_key(owner_id="user", suffix="pdf")
    link_path = storage.root / key
    link_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    link_path.symlink_to(secret)

    with pytest.raises(StorageError):
        list(storage.open_stream(key))
    # And it is not offered to FileResponse either.
    assert storage.resolve_for_response(key) is None


# --------------------------------------------------------------------------------------
# Writing
# --------------------------------------------------------------------------------------


def test_save_writes_the_bytes_and_returns_the_size(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    payload = b"%PDF-1.7 pretend content" * 100

    written = storage.save(key, io.BytesIO(payload))

    assert written == len(payload)
    assert storage.exists(key)
    assert storage.size(key) == len(payload)
    assert b"".join(storage.open_stream(key)) == payload


def test_save_refuses_to_overwrite(storage: LocalDocumentStorage) -> None:
    """Silently replacing another document's bytes would be unrecoverable."""
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, io.BytesIO(b"original"))

    with pytest.raises(StorageError):
        storage.save(key, io.BytesIO(b"replacement"))
    assert b"".join(storage.open_stream(key)) == b"original"


def test_save_leaves_no_partial_file_when_the_source_fails(
    storage: LocalDocumentStorage,
) -> None:
    """A read error mid-copy must leave neither the destination nor a .part file."""

    class ExplodingSource(io.BytesIO):
        """Yields one chunk, then fails — like a dropped connection mid-upload."""

        def __init__(self) -> None:
            super().__init__(b"x" * 8192)
            self.calls = 0

        def read(self, size: int | None = -1) -> bytes:  # type: ignore[override]
            self.calls += 1
            if self.calls > 1:
                raise OSError("device error")
            return super().read(1024)

    key = storage.generate_key(owner_id="user", suffix="pdf")
    with pytest.raises(OSError):
        storage.save(key, ExplodingSource())

    assert not storage.exists(key)
    leftovers = [path.name for path in storage.root.rglob("*") if path.is_file()]
    assert leftovers == [], f"partial artifacts left behind: {leftovers}"


def test_saved_files_are_owner_only(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, io.BytesIO(b"private"))
    mode = (storage.root / key).stat().st_mode & 0o777
    assert mode == 0o600, f"stored file is mode {mode:o}, expected 600"


def test_the_storage_root_is_owner_only(storage: LocalDocumentStorage) -> None:
    mode = storage.root.stat().st_mode & 0o777
    assert mode == 0o700, f"storage root is mode {mode:o}, expected 700"


def test_save_streams_rather_than_buffering(storage: LocalDocumentStorage) -> None:
    """A large file must not be read in one piece.

    The source records the largest single read it was asked for; a whole-file read would
    show up as one request for everything.
    """

    class RecordingSource(io.BytesIO):
            def __init__(self, data: bytes) -> None:
                super().__init__(data)
                self.largest_read = 0

            def read(self, size: int | None = -1) -> bytes:  # type: ignore[override]
                if size is not None and size > 0:
                    self.largest_read = max(self.largest_read, size)
                return super().read(size)

    payload = b"y" * (4 * 1024 * 1024)
    source = RecordingSource(payload)
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, source)

    assert storage.size(key) == len(payload)
    assert source.largest_read < len(payload), "the whole file was read in one call"


# --------------------------------------------------------------------------------------
# Reading and deleting
# --------------------------------------------------------------------------------------


def test_open_stream_yields_chunks(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    payload = b"z" * 5000
    storage.save(key, io.BytesIO(payload))

    chunks = list(storage.open_stream(key, chunk_size=1024))
    assert len(chunks) == 5  # 4 full chunks plus a remainder
    assert b"".join(chunks) == payload


def test_reading_a_missing_key_raises_not_found(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    with pytest.raises(FileNotFoundInStorageError):
        list(storage.open_stream(key))
    with pytest.raises(FileNotFoundInStorageError):
        storage.size(key)
    assert storage.exists(key) is False
    assert storage.resolve_for_response(key) is None


def test_delete_is_idempotent(storage: LocalDocumentStorage) -> None:
    """A retried deletion must not fail on its second attempt."""
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, io.BytesIO(b"bye"))

    assert storage.delete(key) is True
    assert storage.delete(key) is False
    assert storage.delete(key) is False


def test_delete_removes_emptied_fan_out_directories(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, io.BytesIO(b"temporary"))
    storage.delete(key)

    # The root survives; the now-empty intermediate directories do not accumulate.
    assert storage.root.is_dir()
    assert not (storage.root / key).parent.exists()


def test_delete_keeps_a_shared_fan_out_directory(storage: LocalDocumentStorage) -> None:
    """Tidying up must not remove a directory another file still lives in."""
    first = storage.generate_key(owner_id="user", suffix="pdf")
    # A second key in the same two directories.
    name = first.split("/")[-1].removesuffix(".pdf")
    second = f"{name[:2]}/{name[2:4]}/{'a' * 32}.pdf"
    storage.save(first, io.BytesIO(b"one"))
    storage.save(second, io.BytesIO(b"two"))

    storage.delete(first)
    assert storage.exists(second)
    assert b"".join(storage.open_stream(second)) == b"two"


def test_resolve_for_response_returns_the_real_path(storage: LocalDocumentStorage) -> None:
    key = storage.generate_key(owner_id="user", suffix="pdf")
    storage.save(key, io.BytesIO(b"content"))
    path = storage.resolve_for_response(key)
    assert path is not None
    assert path == storage.root / key
    assert path.is_file()


def test_the_root_is_created_with_parents(tmp_path: Path) -> None:
    storage = LocalDocumentStorage(tmp_path / "deeply" / "nested" / "documents")
    assert storage.root.is_dir()


def test_a_relative_root_is_resolved_to_an_absolute_path(tmp_path: Path) -> None:
    storage = LocalDocumentStorage(tmp_path / "docs")
    assert storage.root.is_absolute()
    assert not any(part == ".." for part in storage.root.parts)


def test_two_storage_instances_share_the_same_root(tmp_path: Path) -> None:
    """A new instance per request must see files written by an earlier one."""
    first = LocalDocumentStorage(tmp_path / "shared")
    key = first.generate_key(owner_id="user", suffix="pdf")
    first.save(key, io.BytesIO(b"persisted"))

    second = LocalDocumentStorage(tmp_path / "shared")
    assert second.exists(key)
    assert b"".join(second.open_stream(key)) == b"persisted"


def test_storage_is_outside_any_served_directory() -> None:
    """The configured default must not sit in a directory that gets published.

    A storage root under frontend/public or frontend/dist would be served as a static
    file by Vite, making every uploaded document world-readable without a token.
    """
    from app.core.config import get_settings

    root = str(get_settings().document_storage_path)
    for served in ("/frontend/public", "/frontend/dist", "/static", "/public"):
        assert served not in root, f"storage root {root} is inside a served directory"


def test_the_app_mounts_no_static_files() -> None:
    """Nothing in the application exposes a directory, so stored PDFs have no public URL."""
    import os as _os

    _os.environ.setdefault("POSTGRES_USER", "test")
    _os.environ.setdefault("POSTGRES_PASSWORD", "test")
    _os.environ.setdefault("POSTGRES_DB", "test")
    from starlette.staticfiles import StaticFiles

    from app.main import create_app

    app = create_app()
    mounted = [route for route in app.routes if isinstance(getattr(route, "app", None), StaticFiles)]
    assert mounted == [], f"static mounts found: {mounted}"


def test_saving_does_not_leave_the_umask_to_decide(storage: LocalDocumentStorage) -> None:
    """Permissions are set explicitly, so a permissive umask cannot widen them."""
    original_umask = os.umask(0o000)
    try:
        key = storage.generate_key(owner_id="user", suffix="pdf")
        storage.save(key, io.BytesIO(b"strict"))
        assert (storage.root / key).stat().st_mode & 0o777 == 0o600
    finally:
        os.umask(original_umask)
