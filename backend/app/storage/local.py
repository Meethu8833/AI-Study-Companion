"""Local filesystem document storage.

Layout under the configured root::

    <root>/<aa>/<bb>/<uuid4-hex>.pdf

``aa``/``bb`` are the first two byte-pairs of the UUID. The fan-out keeps any one
directory from growing to millions of entries, which some filesystems handle badly.

Safety rules enforced here, not by the caller:

- Keys are generated from ``uuid4`` only. A user-supplied filename never reaches the
  filesystem, so there is nothing to sanitize and no encoding trick to get wrong.
- Every key is validated against a strict pattern *and* the resolved absolute path is
  re-checked to be inside the resolved root. The pattern alone would be enough, but the
  second check also catches a root that is itself a symlink into an unexpected place and
  any future change that loosens the pattern.
- Writes go to a temporary file in the same directory and are then ``os.replace``d into
  place, which is atomic on POSIX. A crash leaves either nothing or the complete file,
  never a half-written one that would fail its checksum later.
- ``O_NOFOLLOW`` on reads refuses to traverse a symlink at the final path component, so a
  planted symlink inside the storage root cannot be used to read an arbitrary file.
"""

import os
import re
import shutil
import tempfile
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import BinaryIO

from app.storage.base import DocumentStorage, FileNotFoundInStorageError, StorageError

# Exactly what generate_key() produces: two 2-hex-character directories, a 32-hex-character
# name and an optional lower-case extension. No dots, slashes or separators can appear
# anywhere else, so "..", absolute paths and NUL bytes are all rejected by construction.
_KEY_PATTERN = re.compile(r"^[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{32}(\.[a-z0-9]{1,16})?$")

_DEFAULT_CHUNK_SIZE = 64 * 1024


class InvalidStorageKeyError(StorageError):
    """The key is not one this backend could have generated."""


class LocalDocumentStorage(DocumentStorage):
    """Stores objects as files under one root directory.

    The root is created on first use with owner-only permissions. It must never be mounted
    as static files by the application (see ``app/main.py``: nothing mounts it), so the
    only way to read a stored file is through an authenticated, ownership-checked endpoint.
    """

    def __init__(self, root: Path) -> None:
        self._configured_root = Path(root)
        self._root: Path | None = None

    @property
    def root(self) -> Path:
        """The resolved storage root, created if missing.

        Resolved once and cached: every path check compares against this value, so it must
        not change underneath us mid-process.
        """
        if self._root is None:
            self._configured_root.mkdir(mode=0o700, parents=True, exist_ok=True)
            self._root = self._configured_root.resolve(strict=True)
        return self._root

    def generate_key(self, *, owner_id: str, suffix: str = "") -> str:
        """A fresh key. ``owner_id`` is accepted for interface symmetry but deliberately
        not encoded into the path: the key must not reveal who owns the file, and ownership
        is already enforced in the database.
        """
        name = uuid.uuid4().hex
        extension = ""
        if suffix:
            cleaned = suffix.lower().lstrip(".")
            if not re.fullmatch(r"[a-z0-9]{1,16}", cleaned):
                raise InvalidStorageKeyError(f"Unsupported storage suffix: {suffix!r}")
            extension = f".{cleaned}"
        return f"{name[:2]}/{name[2:4]}/{name}{extension}"

    def _path_for(self, key: str) -> Path:
        """Validate ``key`` and map it to an absolute path inside the root."""
        if not _KEY_PATTERN.fullmatch(key):
            raise InvalidStorageKeyError(f"Malformed storage key: {key!r}")

        root = self.root
        candidate = (root / key).resolve()
        # Defence in depth: the pattern already forbids traversal, but a symlinked parent
        # directory inside the root could still redirect the path outside it.
        if candidate != root and root not in candidate.parents:
            raise InvalidStorageKeyError(f"Storage key escapes the storage root: {key!r}")
        return candidate

    def save(self, key: str, source: BinaryIO) -> int:
        """Write ``source`` to ``key`` atomically. Returns the number of bytes written."""
        destination = self._path_for(key)
        if destination.exists():
            # Keys come from uuid4, so this means a genuine collision or a reused key;
            # either way, silently overwriting another document's bytes is unacceptable.
            raise StorageError(f"Refusing to overwrite an existing object: {key!r}")
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)

        # Same directory as the destination, so os.replace() stays within one filesystem
        # and is therefore atomic.
        descriptor, temporary_name = tempfile.mkstemp(dir=destination.parent, prefix=".upload-", suffix=".part")
        temporary_path = Path(temporary_name)
        written = 0
        try:
            with os.fdopen(descriptor, "wb") as target:
                # copyfileobj streams in fixed-size chunks, so a 50 MiB upload is never
                # held in memory in one piece. It returns None, hence tell() for the count.
                shutil.copyfileobj(source, target)
                written = target.tell()
                target.flush()
                os.fsync(target.fileno())
            os.chmod(temporary_path, 0o600)
            os.replace(temporary_path, destination)
        except Exception:
            # Never leave a .part file behind, on any failure path.
            temporary_path.unlink(missing_ok=True)
            raise
        return written

    def open_stream(self, key: str, *, chunk_size: int = _DEFAULT_CHUNK_SIZE) -> Iterator[bytes]:
        path = self._path_for(key)
        try:
            # O_NOFOLLOW: refuse to follow a symlink planted at this exact path.
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            raise FileNotFoundInStorageError(f"No stored object for key {key!r}") from None
        except OSError as error:
            raise StorageError(f"Could not open stored object {key!r}: {error.strerror}") from None

        def chunks() -> Iterator[bytes]:
            with os.fdopen(descriptor, "rb") as handle:
                while True:
                    chunk = handle.read(chunk_size)
                    if not chunk:
                        return
                    yield chunk

        return chunks()

    def delete(self, key: str) -> bool:
        path = self._path_for(key)
        try:
            path.unlink()
        except FileNotFoundError:
            return False
        except OSError as error:
            raise StorageError(f"Could not delete stored object {key!r}: {error.strerror}") from None
        # Empty fan-out directories are tidied up opportunistically; failure is harmless.
        for parent in (path.parent, path.parent.parent):
            try:
                if parent != self.root:
                    parent.rmdir()
            except OSError:
                break
        return True

    def exists(self, key: str) -> bool:
        path = self._path_for(key)
        # is_file() follows symlinks; combined with O_NOFOLLOW on read this only means a
        # symlinked key reports True and then fails to open, which is the safe direction.
        return path.is_file()

    def size(self, key: str) -> int:
        path = self._path_for(key)
        try:
            return path.stat().st_size
        except FileNotFoundError:
            raise FileNotFoundInStorageError(f"No stored object for key {key!r}") from None

    def resolve_for_response(self, key: str) -> Path | None:
        """The local path, when the object really is a plain regular file inside the root.

        Returns None — never a path and never an exception — in every other case: a missing
        key, a directory, a device node, or a symlink. The caller then falls back to
        ``open_stream``, which applies ``O_NOFOLLOW`` and the proper not-found handling.

        A symlinked key makes ``_path_for`` raise, because ``Path.resolve()`` follows the
        link to a target outside the root and trips the escape check. That is the escape
        check working, but this method's contract is "a path or None", so it is caught here
        rather than propagated: handing the decision to ``open_stream`` is both safe and
        what the caller expects.
        """
        try:
            path = self._path_for(key)
        except InvalidStorageKeyError:
            return None
        # is_symlink() is checked before is_file(), since is_file() follows the link.
        if path.is_symlink() or not path.is_file():
            return None
        return path
