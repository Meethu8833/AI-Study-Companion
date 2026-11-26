"""Authentication business logic: registration, login, refresh-token rotation and logout.

Framework-free on purpose (no FastAPI imports). Functions take a SQLAlchemy session and
commit their own unit of work.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, cast

from sqlalchemy import CursorResult, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.security import (
    AccessToken,
    burn_password_check,
    create_access_token,
    generate_refresh_token,
    hash_password,
    hash_refresh_token,
    password_needs_rehash,
    refresh_token_matches,
    verify_password,
)
from app.models import RefreshSession, User

EMAIL_UNIQUE_CONSTRAINT = "uq_users_email"


class EmailAlreadyRegisteredError(Exception):
    """A user with this (normalized) email already exists."""


class InvalidCredentialsError(Exception):
    """Unknown email, wrong password or inactive account. Deliberately indistinguishable."""


class InvalidRefreshTokenError(Exception):
    """The refresh token is unknown, expired, revoked or already rotated."""


@dataclass(frozen=True)
class IssuedTokens:
    access_token: AccessToken
    refresh_token: str
    refresh_expires_at: datetime


def normalize_email(email: str) -> str:
    return email.strip().lower()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def register_user(db: Session, *, name: str, email: str, password: str) -> User:
    email = normalize_email(email)
    if db.scalar(select(User.id).where(User.email == email)) is not None:
        raise EmailAlreadyRegisteredError

    user = User(name=name.strip(), email=email, password_hash=hash_password(password))
    db.add(user)
    try:
        db.commit()
    except IntegrityError as exc:
        # A concurrent registration with the same email won the race to the unique constraint.
        db.rollback()
        if getattr(getattr(exc.orig, "diag", None), "constraint_name", None) == EMAIL_UNIQUE_CONSTRAINT:
            raise EmailAlreadyRegisteredError from None
        raise
    db.refresh(user)
    return user


def authenticate_user(db: Session, *, email: str, password: str) -> User:
    user = db.scalar(select(User).where(User.email == normalize_email(email)))
    if user is None:
        burn_password_check(password)
        raise InvalidCredentialsError
    if not verify_password(user.password_hash, password) or not user.is_active:
        raise InvalidCredentialsError

    if password_needs_rehash(user.password_hash):
        user.password_hash = hash_password(password)
        db.commit()
    return user


def login(db: Session, *, email: str, password: str) -> IssuedTokens:
    """Verify credentials and start a new refresh-session family."""
    user = authenticate_user(db, email=email, password=password)
    tokens = _issue_tokens(db, user_id=user.id, family_id=uuid.uuid4())
    db.commit()
    return tokens


def refresh(db: Session, *, refresh_token: str) -> IssuedTokens:
    """Rotate a refresh token: revoke its session and issue a new one in the same family.

    The revocation is a conditional UPDATE (``revoked_at IS NULL``), so when two requests
    present the same token concurrently, PostgreSQL lets exactly one of them claim it.
    Presenting an already-revoked token is treated as reuse and revokes the whole family.
    """
    token_hash = hash_refresh_token(refresh_token)
    session_row = db.scalar(select(RefreshSession).where(RefreshSession.token_hash == token_hash))
    if session_row is None or not refresh_token_matches(refresh_token, session_row.token_hash):
        raise InvalidRefreshTokenError

    now = _now()
    if session_row.revoked_at is not None:
        _revoke_family(db, session_row.family_id, now)
        raise InvalidRefreshTokenError
    if session_row.expires_at <= now:
        raise InvalidRefreshTokenError

    claim = (
        update(RefreshSession)
        .where(
            RefreshSession.id == session_row.id,
            RefreshSession.revoked_at.is_(None),
            RefreshSession.expires_at > now,
        )
        .values(revoked_at=now)
    )
    claimed = cast(CursorResult[Any], db.execute(claim))
    if claimed.rowcount != 1:
        # Another request rotated this token between our SELECT and UPDATE.
        _revoke_family(db, session_row.family_id, now)
        raise InvalidRefreshTokenError

    user = db.get(User, session_row.user_id)
    if user is None or not user.is_active:
        db.commit()  # keep the session revoked
        raise InvalidRefreshTokenError

    tokens = _issue_tokens(db, user_id=user.id, family_id=session_row.family_id)
    db.commit()
    return tokens


def logout(db: Session, *, refresh_token: str) -> None:
    """Revoke the session for this refresh token, if it is still active. Idempotent."""
    db.execute(
        update(RefreshSession)
        .where(
            RefreshSession.token_hash == hash_refresh_token(refresh_token),
            RefreshSession.revoked_at.is_(None),
        )
        .values(revoked_at=_now())
    )
    db.commit()


def get_active_user(db: Session, user_id: uuid.UUID) -> User | None:
    user = db.get(User, user_id)
    if user is None or not user.is_active:
        return None
    return user


def _issue_tokens(db: Session, *, user_id: uuid.UUID, family_id: uuid.UUID) -> IssuedTokens:
    """Add a new refresh session to ``db`` (caller commits) and create a matching access token."""
    refresh_token = generate_refresh_token()
    expires_at = _now() + timedelta(days=get_settings().REFRESH_TOKEN_EXPIRE_DAYS)
    db.add(
        RefreshSession(
            user_id=user_id,
            family_id=family_id,
            token_hash=hash_refresh_token(refresh_token),
            expires_at=expires_at,
        )
    )
    return IssuedTokens(
        access_token=create_access_token(user_id),
        refresh_token=refresh_token,
        refresh_expires_at=expires_at,
    )


def _revoke_family(db: Session, family_id: uuid.UUID, now: datetime) -> None:
    db.execute(
        update(RefreshSession)
        .where(RefreshSession.family_id == family_id, RefreshSession.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    db.commit()
