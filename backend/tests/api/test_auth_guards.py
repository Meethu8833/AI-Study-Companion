"""Auth checks that reject a request before it reaches the database (no PostgreSQL needed)."""

import uuid
from datetime import datetime, timedelta, timezone

import jwt
import pytest
from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.core.security import create_access_token
from tests.conftest import TEST_FRONTEND_ORIGIN

ME = "/api/v1/auth/me"


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class TestMeRejectsBadAccessTokens:
    def test_missing_header(self, client: TestClient) -> None:
        response = client.get(ME)

        assert response.status_code == 401
        assert response.headers["www-authenticate"] == "Bearer"

    @pytest.mark.parametrize(
        "header",
        ["Bearer", "Bearer not-a-jwt", "Basic dXNlcjpwYXNz", "Token abc", "bearer.a.b"],
    )
    def test_malformed_header(self, client: TestClient, header: str) -> None:
        assert client.get(ME, headers={"Authorization": header}).status_code == 401

    def test_expired_token(self, client: TestClient) -> None:
        token = create_access_token(uuid.uuid4(), expires_delta=timedelta(seconds=-1)).token

        assert client.get(ME, headers=_bearer(token)).status_code == 401

    def test_token_signed_with_another_key(self, client: TestClient) -> None:
        now = datetime.now(timezone.utc)
        claims = {
            "sub": str(uuid.uuid4()),
            "type": "access",
            "iss": get_settings().JWT_ISSUER,
            "iat": now,
            "exp": now + timedelta(minutes=5),
            "jti": "x",
        }
        token = jwt.encode(claims, "attacker-chosen-key-of-at-least-32-chars", algorithm="HS256")

        assert client.get(ME, headers=_bearer(token)).status_code == 401

    def test_token_with_wrong_type(self, client: TestClient) -> None:
        settings = get_settings()
        now = datetime.now(timezone.utc)
        claims = {
            "sub": str(uuid.uuid4()),
            "type": "refresh",
            "iss": settings.JWT_ISSUER,
            "iat": now,
            "exp": now + timedelta(minutes=5),
            "jti": "x",
        }
        token = jwt.encode(claims, settings.JWT_SECRET_KEY.get_secret_value(), algorithm=settings.JWT_ALGORITHM)

        assert client.get(ME, headers=_bearer(token)).status_code == 401


class TestOriginCheck:
    @pytest.mark.parametrize("path", ["/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/logout"])
    def test_missing_origin_is_forbidden(self, client: TestClient, path: str) -> None:
        response = client.post(path, json={"email": "a@example.com", "password": "x"})

        assert response.status_code == 403

    @pytest.mark.parametrize("origin", ["https://evil.example", "null", "http://localhost:5173.evil.example"])
    @pytest.mark.parametrize("path", ["/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/logout"])
    def test_foreign_origin_is_forbidden(self, client: TestClient, path: str, origin: str) -> None:
        response = client.post(path, json={"email": "a@example.com", "password": "x"}, headers={"Origin": origin})

        assert response.status_code == 403

    def test_forbidden_logout_does_not_clear_the_cookie(self, client: TestClient) -> None:
        response = client.post("/api/v1/auth/logout", headers={"Origin": "https://evil.example"})

        assert "set-cookie" not in response.headers

    def test_refresh_without_cookie_is_unauthorized(self, client: TestClient) -> None:
        response = client.post("/api/v1/auth/refresh", headers={"Origin": TEST_FRONTEND_ORIGIN})

        assert response.status_code == 401


class TestCors:
    def test_preflight_from_frontend_origin_allows_credentials(self, client: TestClient) -> None:
        response = client.options(
            "/api/v1/auth/login",
            headers={"Origin": TEST_FRONTEND_ORIGIN, "Access-Control-Request-Method": "POST"},
        )

        assert response.status_code == 200
        assert response.headers["access-control-allow-origin"] == TEST_FRONTEND_ORIGIN
        assert response.headers["access-control-allow-credentials"] == "true"

    def test_content_disposition_is_exposed_to_the_browser(self, client: TestClient) -> None:
        """Without this, a cross-origin caller can read the body but not the filename.

        The frontend's download button does not depend on it — it names the file from the
        document title — but a header no client can read is one nothing can rely on.
        """
        # Starlette puts `expose_headers` on the actual response, not on the preflight, so
        # this is a real GET. It 401s without a token, which is fine: the CORS headers are
        # added by the middleware regardless of the status.
        response = client.get(
            "/api/v1/documents/00000000-0000-0000-0000-000000000000/download",
            headers={"Origin": TEST_FRONTEND_ORIGIN},
        )

        assert "Content-Disposition" in response.headers["access-control-expose-headers"]

    def test_other_origins_get_no_cors_grant(self, client: TestClient) -> None:
        response = client.options(
            "/api/v1/auth/login",
            headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
        )

        assert "access-control-allow-origin" not in response.headers
