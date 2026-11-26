"""Database-level guarantees of the auth tables (constraints, cascades)."""

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import RefreshSession, User

pytestmark = pytest.mark.integration


def _user(email: str = "ada@example.com", name: str = "Ada") -> User:
    return User(name=name, email=email, password_hash="$argon2id$placeholder")


def _session(user_id: uuid.UUID, token_hash: str = "a" * 64) -> RefreshSession:
    return RefreshSession(
        user_id=user_id,
        family_id=uuid.uuid4(),
        token_hash=token_hash,
        expires_at=datetime.now(timezone.utc) + timedelta(days=7),
    )


def _constraint_violated(db: Session, *objects: object) -> str:
    db.add_all(objects)
    with pytest.raises(IntegrityError) as exc_info:
        db.commit()
    db.rollback()
    return str(exc_info.value.orig.diag.constraint_name)  # type: ignore[union-attr]


def test_user_defaults(db: Session) -> None:
    user = _user()
    db.add(user)
    db.commit()
    db.refresh(user)

    assert isinstance(user.id, uuid.UUID)
    assert user.is_active is True
    assert user.created_at.tzinfo is not None
    assert user.updated_at.tzinfo is not None


def test_email_is_unique(db: Session) -> None:
    db.add(_user())
    db.commit()

    assert _constraint_violated(db, _user(name="Other")) == "uq_users_email"


@pytest.mark.parametrize("email", ["Ada@example.com", " ada@example.com"])
def test_email_must_be_stored_normalized(db: Session, email: str) -> None:
    assert _constraint_violated(db, _user(email=email)) == "ck_users_email_normalized"


def test_name_cannot_be_blank(db: Session) -> None:
    assert _constraint_violated(db, _user(name="  ")) == "ck_users_name_not_blank"


def test_refresh_session_requires_an_existing_user(db: Session) -> None:
    assert _constraint_violated(db, _session(uuid.uuid4())) == "fk_refresh_sessions_user_id_users"


def test_refresh_token_hash_is_unique(db: Session) -> None:
    user = _user()
    db.add(user)
    db.commit()
    db.add(_session(user.id))
    db.commit()

    assert _constraint_violated(db, _session(user.id)) == "uq_refresh_sessions_token_hash"


def test_deleting_a_user_deletes_their_sessions(db: Session) -> None:
    user = _user()
    db.add(user)
    db.commit()
    db.add(_session(user.id))
    db.commit()

    db.delete(user)
    db.commit()

    assert db.scalars(select(RefreshSession)).all() == []
