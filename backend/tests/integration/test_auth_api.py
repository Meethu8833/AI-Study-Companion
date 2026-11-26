"""End-to-end auth API tests against a real PostgreSQL test database."""

import threading
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from httpx2 import Response
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.security import create_access_token, hash_refresh_token
from app.models import RefreshSession, User
from tests.conftest import TEST_FRONTEND_ORIGIN

pytestmark = pytest.mark.integration

AUTH = "/api/v1/auth"
ORIGIN = {"Origin": TEST_FRONTEND_ORIGIN}
COOKIE = get_settings().REFRESH_COOKIE_NAME
PASSWORD = "a-long-test-password"


def register(
    client: TestClient, *, name: str = "Ada Lovelace", email: str = "ada@example.com", password: str = PASSWORD
) -> Response:
    return client.post(f"{AUTH}/register", json={"name": name, "email": email, "password": password})


def login(client: TestClient, *, email: str = "ada@example.com", password: str = PASSWORD) -> Response:
    return client.post(f"{AUTH}/login", json={"email": email, "password": password}, headers=ORIGIN)


def refresh(client: TestClient, token: str | None = None) -> Response:
    """Refresh with the client's cookie jar, or with an explicit (e.g. old) token."""
    if token is None:
        return client.post(f"{AUTH}/refresh", headers=ORIGIN)
    client.cookies.clear()
    return client.post(f"{AUTH}/refresh", headers={**ORIGIN, "Cookie": f"{COOKIE}={token}"})


def me(client: TestClient, access_token: str) -> Response:
    return client.get(f"{AUTH}/me", headers={"Authorization": f"Bearer {access_token}"})


def refresh_set_cookie(response: Response) -> str:
    headers = [h for h in response.headers.get_list("set-cookie") if h.startswith(f"{COOKIE}=")]
    assert len(headers) == 1
    return headers[0]


def registered_and_logged_in(client: TestClient) -> tuple[str, str]:
    """Return (access_token, refresh_token) for a fresh user."""
    assert register(client).status_code == 201
    response = login(client)
    assert response.status_code == 200
    return response.json()["access_token"], response.cookies[COOKIE]


# --- Registration ---------------------------------------------------------------------------


def test_register_creates_user_and_returns_public_fields_only(client: TestClient, db: Session) -> None:
    response = register(client)

    assert response.status_code == 201
    body = response.json()
    assert set(body) == {"id", "name", "email", "created_at"}
    assert body["name"] == "Ada Lovelace"
    assert body["email"] == "ada@example.com"
    assert "password" not in response.text
    assert PASSWORD not in response.text
    # Registration does not log the user in.
    assert COOKIE not in response.cookies
    assert db.scalar(select(User).where(User.id == uuid.UUID(body["id"]))) is not None


def test_register_stores_an_argon2_hash_not_the_password(client: TestClient, db: Session) -> None:
    register(client)

    user = db.scalars(select(User)).one()
    assert user.password_hash.startswith("$argon2id$")
    assert PASSWORD not in user.password_hash


def test_register_normalizes_email(client: TestClient) -> None:
    response = register(client, email="  Ada.Lovelace@Example.COM ")

    assert response.status_code == 201
    assert response.json()["email"] == "ada.lovelace@example.com"


@pytest.mark.parametrize("duplicate", ["ada@example.com", "ADA@example.com", " Ada@Example.com "])
def test_register_rejects_duplicate_email(client: TestClient, db: Session, duplicate: str) -> None:
    assert register(client).status_code == 201

    response = register(client, name="Someone Else", email=duplicate)

    assert response.status_code == 409
    assert response.json() == {"detail": "An account with this email already exists."}
    assert len(db.scalars(select(User)).all()) == 1


@pytest.mark.parametrize(
    "payload",
    [
        {"name": "Ada", "email": "not-an-email", "password": PASSWORD},
        {"name": "Ada", "email": "ada@example.com", "password": "short"},
        {"name": "Ada", "email": "ada@example.com", "password": "x" * 129},
        {"name": "   ", "email": "ada@example.com", "password": PASSWORD},
        {"name": "x" * 101, "email": "ada@example.com", "password": PASSWORD},
        {"email": "ada@example.com", "password": PASSWORD},
        {"name": "Ada", "password": PASSWORD},
        {"name": "Ada", "email": "ada@example.com"},
    ],
)
def test_register_rejects_invalid_input(client: TestClient, db: Session, payload: dict[str, str]) -> None:
    response = client.post(f"{AUTH}/register", json=payload)

    assert response.status_code == 422
    assert db.scalars(select(User)).all() == []


# --- Login ------------------------------------------------------------------------------------


def test_login_returns_access_token_and_sets_refresh_cookie(client: TestClient) -> None:
    register(client)

    response = login(client, email="  ADA@example.com")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"access_token", "token_type", "expires_in"}
    assert body["token_type"] == "bearer"
    assert body["expires_in"] == 15 * 60
    assert response.headers["cache-control"] == "no-store"
    # The refresh token is only ever in the HttpOnly cookie, never in the body.
    assert response.cookies[COOKIE] not in response.text


def test_refresh_cookie_flags(client: TestClient) -> None:
    register(client)

    cookie = refresh_set_cookie(login(client)).lower()

    assert "httponly" in cookie
    assert "secure" in cookie
    assert "samesite=lax" in cookie
    assert "path=/api/v1/auth" in cookie
    assert f"max-age={7 * 24 * 3600}" in cookie or f"max-age={7 * 24 * 3600 - 1}" in cookie


@pytest.mark.parametrize(
    ("email", "password"),
    [("ada@example.com", "wrong-password"), ("nobody@example.com", PASSWORD), ("nobody@example.com", "x")],
)
def test_login_failures_are_generic(client: TestClient, email: str, password: str) -> None:
    register(client)

    response = login(client, email=email, password=password)

    assert response.status_code == 401
    assert response.json() == {"detail": "Incorrect email or password."}
    assert COOKIE not in response.cookies


def test_login_creates_a_session_that_stores_only_the_token_hash(client: TestClient, db: Session) -> None:
    _, refresh_token = registered_and_logged_in(client)

    session_row = db.scalars(select(RefreshSession)).one()
    assert session_row.token_hash == hash_refresh_token(refresh_token)
    assert refresh_token not in {session_row.token_hash, str(session_row.id), str(session_row.family_id)}
    assert session_row.revoked_at is None
    expected_expiry = datetime.now(timezone.utc) + timedelta(days=7)
    assert abs(session_row.expires_at - expected_expiry) < timedelta(minutes=1)


# --- /me and the current-user dependency -----------------------------------------------------


def test_me_returns_the_authenticated_user(client: TestClient) -> None:
    access_token, _ = registered_and_logged_in(client)

    response = me(client, access_token)

    assert response.status_code == 200
    assert response.json()["email"] == "ada@example.com"
    assert set(response.json()) == {"id", "name", "email", "created_at"}


def test_me_rejects_a_valid_token_for_a_deleted_user(client: TestClient) -> None:
    assert me(client, create_access_token(uuid.uuid4()).token).status_code == 401


def test_inactive_user_is_locked_out_everywhere(client: TestClient, db: Session) -> None:
    access_token, refresh_token = registered_and_logged_in(client)
    db.execute(update(User).values(is_active=False))
    db.commit()

    assert me(client, access_token).status_code == 401
    assert login(client).status_code == 401
    assert refresh(client, refresh_token).status_code == 401


# --- Refresh ----------------------------------------------------------------------------------


def test_refresh_rotates_the_token(client: TestClient, db: Session) -> None:
    _, old_refresh = registered_and_logged_in(client)

    response = refresh(client)

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    new_refresh = response.cookies[COOKIE]
    assert new_refresh != old_refresh
    assert "httponly" in refresh_set_cookie(response).lower()
    assert me(client, response.json()["access_token"]).status_code == 200

    rows = {row.token_hash: row for row in db.scalars(select(RefreshSession))}
    assert rows[hash_refresh_token(old_refresh)].revoked_at is not None
    assert rows[hash_refresh_token(new_refresh)].revoked_at is None
    assert rows[hash_refresh_token(old_refresh)].family_id == rows[hash_refresh_token(new_refresh)].family_id


def test_reusing_a_rotated_token_is_rejected_and_revokes_the_family(client: TestClient) -> None:
    _, old_refresh = registered_and_logged_in(client)
    new_refresh = refresh(client).cookies[COOKIE]

    assert refresh(client, old_refresh).status_code == 401
    # Reuse means the token may be stolen, so the legitimate successor is revoked too.
    assert refresh(client, new_refresh).status_code == 401


def test_parallel_refreshes_with_the_same_token_succeed_at_most_once(client: TestClient) -> None:
    """Black-box check. The exact race interleaving is forced in test_auth_service.py."""
    _, refresh_token = registered_and_logged_in(client)
    barrier = threading.Barrier(2)
    statuses: list[int] = []

    def attempt() -> None:
        with TestClient(client.app, base_url="https://testserver") as other:
            barrier.wait()
            statuses.append(refresh(other, refresh_token).status_code)

    threads = [threading.Thread(target=attempt) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert sorted(statuses) == [200, 401]


def test_refresh_rejects_an_expired_session(client: TestClient, db: Session) -> None:
    _, refresh_token = registered_and_logged_in(client)
    db.execute(update(RefreshSession).values(expires_at=datetime.now(timezone.utc) - timedelta(seconds=1)))
    db.commit()

    assert refresh(client, refresh_token).status_code == 401


def test_refresh_rejects_a_revoked_session(client: TestClient, db: Session) -> None:
    _, refresh_token = registered_and_logged_in(client)
    db.execute(update(RefreshSession).values(revoked_at=datetime.now(timezone.utc)))
    db.commit()

    assert refresh(client, refresh_token).status_code == 401


@pytest.mark.parametrize("token", ["unknown-token", ""])
def test_refresh_rejects_unknown_or_empty_tokens(client: TestClient, token: str) -> None:
    registered_and_logged_in(client)

    assert refresh(client, token).status_code == 401


def test_refresh_without_cookie_is_rejected(client: TestClient) -> None:
    response = client.post(f"{AUTH}/refresh", headers=ORIGIN)

    assert response.status_code == 401
    assert response.json() == {"detail": "Session expired. Please log in again."}


def test_refresh_from_a_foreign_origin_is_forbidden_even_with_a_valid_cookie(client: TestClient) -> None:
    registered_and_logged_in(client)

    response = client.post(f"{AUTH}/refresh", headers={"Origin": "https://evil.example"})

    assert response.status_code == 403
    assert refresh(client).status_code == 200  # the session was not consumed


# --- Logout -----------------------------------------------------------------------------------


def test_logout_revokes_the_session_and_clears_the_cookie(client: TestClient, db: Session) -> None:
    _, refresh_token = registered_and_logged_in(client)

    response = client.post(f"{AUTH}/logout", headers=ORIGIN)

    assert response.status_code == 204
    cleared = refresh_set_cookie(response).lower()
    assert "max-age=0" in cleared
    assert "path=/api/v1/auth" in cleared
    assert db.scalars(select(RefreshSession)).one().revoked_at is not None
    assert refresh(client, refresh_token).status_code == 401


@pytest.mark.parametrize("cookie", [None, "unknown-token"])
def test_logout_succeeds_and_clears_cookie_without_a_valid_session(client: TestClient, cookie: str | None) -> None:
    headers = dict(ORIGIN) if cookie is None else {**ORIGIN, "Cookie": f"{COOKIE}={cookie}"}

    response = client.post(f"{AUTH}/logout", headers=headers)

    assert response.status_code == 204
    assert "max-age=0" in refresh_set_cookie(response).lower()


def test_logout_is_idempotent(client: TestClient) -> None:
    _, refresh_token = registered_and_logged_in(client)

    first = client.post(f"{AUTH}/logout", headers={**ORIGIN, "Cookie": f"{COOKIE}={refresh_token}"})
    second = client.post(f"{AUTH}/logout", headers={**ORIGIN, "Cookie": f"{COOKIE}={refresh_token}"})

    assert (first.status_code, second.status_code) == (204, 204)


def test_logout_only_revokes_the_current_session(client: TestClient) -> None:
    _, this_device_refresh = registered_and_logged_in(client)
    other_device_refresh = login(client).cookies[COOKIE]
    client.cookies.clear()

    client.post(f"{AUTH}/logout", headers={**ORIGIN, "Cookie": f"{COOKIE}={this_device_refresh}"})

    assert refresh(client, this_device_refresh).status_code == 401
    assert refresh(client, other_device_refresh).status_code == 200
