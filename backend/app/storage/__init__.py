"""Document storage backends.

``get_document_storage()`` is the single way the application obtains storage, so swapping
in an object-storage backend later is a change to this one function.
"""

from functools import lru_cache

from app.core.config import get_settings
from app.storage.base import (
    DocumentStorage,
    FileNotFoundInStorageError,
    StorageError,
)
from app.storage.local import InvalidStorageKeyError, LocalDocumentStorage

__all__ = [
    "DocumentStorage",
    "FileNotFoundInStorageError",
    "InvalidStorageKeyError",
    "LocalDocumentStorage",
    "StorageError",
    "get_document_storage",
]


@lru_cache
def get_document_storage() -> DocumentStorage:
    """The configured storage backend (cached, like get_settings/get_engine).

    Phase 3 has exactly one backend. When a second one is added this reads a setting such
    as ``DOCUMENT_STORAGE_BACKEND`` and returns the matching implementation; nothing
    outside this module needs to change, because callers depend on ``DocumentStorage``.
    """
    return LocalDocumentStorage(get_settings().document_storage_path)
