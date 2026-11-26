import pytest
from argon2 import PasswordHasher
from sqlalchemy.orm import Session, sessionmaker

from app.core.security import refresh_token_matches as real_matches
from app.services import auth as auth_service
from app.services.auth import InvalidRefreshTokenError, IssuedTokens

pytestmark = pytest.mark.integration

PASSWORD = "a-long-test-password"


def test_refresh_that_loses_a_race_is_rejected(
    session_factory: sessionmaker[Session], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Force the interleaving: B reads the session, A rotates and commits, then B tries to claim it."""
    with session_factory() as db:
        auth_service.register_user(db, name="Ada", email="ada@example.com", password=PASSWORD)
        token = auth_service.login(db, email="ada@example.com", password=PASSWORD).refresh_token

    winner: list[IssuedTokens] = []

    def let_another_request_win(candidate: str, token_hash: str) -> bool:
        # Runs inside B's refresh, after its SELECT and before its conditional UPDATE.
        monkeypatch.setattr(auth_service, "refresh_token_matches", real_matches)
        with session_factory() as other_db:
            winner.append(auth_service.refresh(other_db, refresh_token=candidate))
        return real_matches(candidate, token_hash)

    monkeypatch.setattr(auth_service, "refresh_token_matches", let_another_request_win)

    with session_factory() as db, pytest.raises(InvalidRefreshTokenError):
        auth_service.refresh(db, refresh_token=token)

    assert len(winner) == 1
    # Losing the race counts as reuse, so the winner's family is revoked as well.
    with session_factory() as db, pytest.raises(InvalidRefreshTokenError):
        auth_service.refresh(db, refresh_token=winner[0].refresh_token)


def test_login_rehashes_passwords_made_with_outdated_parameters(session_factory: sessionmaker[Session]) -> None:
    weak_hash = PasswordHasher(time_cost=1, memory_cost=8 * 1024, parallelism=1).hash(PASSWORD)
    with session_factory() as db:
        user = auth_service.register_user(db, name="Ada", email="ada@example.com", password=PASSWORD)
        user.password_hash = weak_hash
        db.commit()

        auth_service.login(db, email="ada@example.com", password=PASSWORD)

        db.refresh(user)
        assert user.password_hash != weak_hash
        assert user.password_hash.startswith("$argon2id$")
