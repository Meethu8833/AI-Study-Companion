"""Reusable FastAPI dependencies for authentication and request-origin checks."""

from typing import Annotated

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.security import InvalidTokenError, decode_access_token
from app.db.session import get_db
from app.models import User
from app.services import auth as auth_service
from app.storage import DocumentStorage, get_document_storage

DbSession = Annotated[Session, Depends(get_db)]

#: The configured document storage backend, as a dependency.
#:
#: A dependency rather than a direct ``get_document_storage()`` call in the endpoints, so
#: tests can point it at a throwaway directory with ``app.dependency_overrides`` — the same
#: way they redirect the database — instead of reaching into an ``lru_cache``.
Storage = Annotated[DocumentStorage, Depends(get_document_storage)]

_bearer_scheme = HTTPBearer(auto_error=False, description="Access token from /auth/login or /auth/refresh")


def get_current_user(
    db: DbSession,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer_scheme)],
) -> User:
    """Authenticate the request from its `Authorization: Bearer <access token>` header.

    The user ID comes only from the verified token, never from anything else the client sends.
    """
    unauthorized = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Not authenticated.",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if credentials is None:
        raise unauthorized
    try:
        user_id = decode_access_token(credentials.credentials)
    except InvalidTokenError:
        raise unauthorized from None

    user = auth_service.get_active_user(db, user_id)
    if user is None:
        raise unauthorized
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]


def require_trusted_origin(request: Request) -> None:
    """CSRF defence for endpoints that act on (or set) the refresh cookie.

    Browsers always send `Origin` on cross-origin and same-origin POST requests and a page
    cannot forge it, so requiring it to be one of our configured frontend origins blocks
    cross-site requests even though the browser would attach the cookie.
    """
    origin = request.headers.get("origin")
    if origin is None or origin.rstrip("/") not in get_settings().CORS_ORIGINS:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Request origin not allowed.")
