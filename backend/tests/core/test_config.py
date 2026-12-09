from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from app.core.config import Settings

VALID_SECRET = "x" * 32


def _settings(**overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "POSTGRES_USER": "u",
        "POSTGRES_PASSWORD": "p",
        "POSTGRES_DB": "d",
        "JWT_SECRET_KEY": VALID_SECRET,
        "ENVIRONMENT": "development",
        "REFRESH_COOKIE_SECURE": True,
        "CORS_ORIGINS": "http://localhost:5173",
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[call-arg]


def test_short_jwt_secret_is_rejected() -> None:
    with pytest.raises(ValidationError, match="at least 32 characters"):
        _settings(JWT_SECRET_KEY="too-short")


def test_jwt_secret_is_not_exposed_in_repr() -> None:
    assert VALID_SECRET not in repr(_settings())


def test_cors_origins_are_split_and_trailing_slashes_removed() -> None:
    settings = _settings(CORS_ORIGINS="http://localhost:5173/, https://app.example.com")

    assert settings.CORS_ORIGINS == ["http://localhost:5173", "https://app.example.com"]


@pytest.mark.parametrize("origins", ["*", "http://localhost:5173,*", "https://*.example.com"])
def test_wildcard_cors_origins_are_rejected(origins: str) -> None:
    with pytest.raises(ValidationError, match="explicit origins"):
        _settings(CORS_ORIGINS=origins)


def test_insecure_cookie_is_allowed_in_development_only() -> None:
    assert _settings(REFRESH_COOKIE_SECURE=False).REFRESH_COOKIE_SECURE is False

    with pytest.raises(ValidationError, match="REFRESH_COOKIE_SECURE"):
        _settings(ENVIRONMENT="production", REFRESH_COOKIE_SECURE=False)


def test_refresh_cookie_is_scoped_to_the_auth_endpoints() -> None:
    assert _settings().refresh_cookie_path == "/api/v1/auth"


# --------------------------------------------------------------------------------------
# Document settings (Phase 3)
# --------------------------------------------------------------------------------------


def test_document_settings_have_safe_defaults() -> None:
    settings = _settings()
    assert settings.MAX_UPLOAD_SIZE_BYTES == 52_428_800  # 50 MiB
    assert settings.MAX_PDF_PAGES == 5_000
    assert settings.DOCUMENT_STORAGE_ROOT == "var/documents"


def test_the_upload_limit_must_be_positive() -> None:
    with pytest.raises(ValidationError):
        _settings(MAX_UPLOAD_SIZE_BYTES=0)
    with pytest.raises(ValidationError):
        _settings(MAX_UPLOAD_SIZE_BYTES=-1)


def test_the_page_limit_must_be_positive() -> None:
    with pytest.raises(ValidationError):
        _settings(MAX_PDF_PAGES=0)


def test_the_upload_limit_is_configurable() -> None:
    assert _settings(MAX_UPLOAD_SIZE_BYTES=1024).MAX_UPLOAD_SIZE_BYTES == 1024


def test_a_relative_storage_root_resolves_against_the_backend_directory() -> None:
    """So the storage location does not depend on the working directory uvicorn was started in."""
    path = _settings(DOCUMENT_STORAGE_ROOT="var/documents").document_storage_path
    assert path.is_absolute()
    assert path.name == "documents"
    assert path.parent.name == "var"
    assert path.parent.parent.name == "backend"


def test_an_absolute_storage_root_is_used_as_given(tmp_path: Path) -> None:
    """A deployment pointing at a mounted volume must not have its path rewritten."""
    assert _settings(DOCUMENT_STORAGE_ROOT=str(tmp_path)).document_storage_path == tmp_path.resolve()


def test_the_storage_root_is_never_a_served_directory() -> None:
    """The default must not be somewhere Vite would publish as a static asset."""
    path = str(_settings().document_storage_path)
    for served in ("frontend/public", "frontend/dist"):
        assert served not in path
