import os
from collections.abc import Generator

import pytest
from fastapi.testclient import TestClient

from app.core.config import ENV_FILE

# Unit tests must run without a backend/.env (e.g. on a fresh clone or in CI), so supply
# placeholder DB settings in that case only. Environment variables take priority over
# .env, so they must not be set when a real .env exists or integration tests would use them.
if not ENV_FILE.exists():
    os.environ.setdefault("POSTGRES_USER", "test")
    os.environ.setdefault("POSTGRES_PASSWORD", "test")
    os.environ.setdefault("POSTGRES_DB", "test")

# Auth settings are always forced for tests, so results never depend on a developer's .env
# and the real signing secret is never used. Cookies are tested with production flags.
TEST_FRONTEND_ORIGIN = "http://localhost:5173"
os.environ["JWT_SECRET_KEY"] = "test-only-signing-key-not-a-real-secret-0123456789"
os.environ["REFRESH_COOKIE_SECURE"] = "true"
os.environ["CORS_ORIGINS"] = TEST_FRONTEND_ORIGIN
os.environ["ACCESS_TOKEN_EXPIRE_MINUTES"] = "15"
os.environ["REFRESH_TOKEN_EXPIRE_DAYS"] = "7"

from app.main import create_app  # noqa: E402


@pytest.fixture
def client() -> Generator[TestClient, None, None]:
    with TestClient(create_app()) as test_client:
        yield test_client
