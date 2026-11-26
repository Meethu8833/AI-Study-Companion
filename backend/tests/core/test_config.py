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
