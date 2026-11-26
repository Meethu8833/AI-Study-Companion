"""Password hashing and token primitives. No database or HTTP code lives here."""

import hashlib
import hmac
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from app.core.config import get_settings

ACCESS_TOKEN_TYPE = "access"

# argon2-cffi defaults follow the RFC 9106 recommended Argon2id parameters.
_password_hasher = PasswordHasher()


class InvalidTokenError(Exception):
    """The token is malformed, expired, wrongly signed or of the wrong type."""


def hash_password(password: str) -> str:
    return _password_hasher.hash(password)


def verify_password(password_hash: str, password: str) -> bool:
    """Constant-time check of a password against an Argon2 hash. Never raises on mismatch."""
    try:
        return _password_hasher.verify(password_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def password_needs_rehash(password_hash: str) -> bool:
    """True when the hash was made with weaker parameters than the current defaults."""
    return _password_hasher.check_needs_rehash(password_hash)


@lru_cache
def _dummy_password_hash() -> str:
    return _password_hasher.hash(secrets.token_urlsafe(16))


def burn_password_check(password: str) -> None:
    """Spend the same time as a real verification, so unknown emails can't be detected by timing."""
    verify_password(_dummy_password_hash(), password)


@dataclass(frozen=True)
class AccessToken:
    token: str
    expires_in: int  # seconds


def create_access_token(user_id: uuid.UUID, expires_delta: timedelta | None = None) -> AccessToken:
    settings = get_settings()
    lifetime = expires_delta if expires_delta is not None else timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    now = datetime.now(timezone.utc)
    claims = {
        "sub": str(user_id),
        "type": ACCESS_TOKEN_TYPE,
        "iss": settings.JWT_ISSUER,
        "iat": now,
        "exp": now + lifetime,
        "jti": uuid.uuid4().hex,
    }
    token = jwt.encode(claims, settings.JWT_SECRET_KEY.get_secret_value(), algorithm=settings.JWT_ALGORITHM)
    return AccessToken(token=token, expires_in=int(lifetime.total_seconds()))


def decode_access_token(token: str) -> uuid.UUID:
    """Validate an access token and return its user ID. Raises InvalidTokenError otherwise."""
    settings = get_settings()
    try:
        claims = jwt.decode(
            token,
            settings.JWT_SECRET_KEY.get_secret_value(),
            # A fixed allow-list: rejects "none" and algorithm-confusion tokens.
            algorithms=[settings.JWT_ALGORITHM],
            issuer=settings.JWT_ISSUER,
            options={"require": ["sub", "type", "iss", "iat", "exp", "jti"]},
        )
    except jwt.PyJWTError as exc:
        raise InvalidTokenError from exc

    if claims.get("type") != ACCESS_TOKEN_TYPE:
        raise InvalidTokenError
    try:
        return uuid.UUID(claims["sub"])
    except (ValueError, TypeError, AttributeError) as exc:
        raise InvalidTokenError from exc


def generate_refresh_token() -> str:
    """256 bits from the OS CSPRNG, URL-safe so it fits in a cookie as-is."""
    return secrets.token_urlsafe(32)


def hash_refresh_token(token: str) -> str:
    """SHA-256 is sufficient (and fast) here because the token itself is high-entropy random data."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def refresh_token_matches(token: str, token_hash: str) -> bool:
    return hmac.compare_digest(hash_refresh_token(token), token_hash)
