from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from app.api.deps import CurrentUser, DbSession, require_trusted_origin
from app.core.config import get_settings
from app.schemas.auth import LoginRequest, RegisterRequest, TokenResponse
from app.schemas.user import UserPublic
from app.services import auth as auth_service
from app.services.auth import IssuedTokens

router = APIRouter(prefix="/auth", tags=["auth"])

_ORIGIN_REJECTED: dict[int | str, dict[str, Any]] = {
    status.HTTP_403_FORBIDDEN: {"description": "Origin header missing or not allowed"}
}


@router.post(
    "/register",
    response_model=UserPublic,
    status_code=status.HTTP_201_CREATED,
    responses={status.HTTP_409_CONFLICT: {"description": "Email already registered"}},
)
def register(payload: RegisterRequest, db: DbSession) -> UserPublic:
    """Create an account. Does not log the user in."""
    try:
        user = auth_service.register_user(db, name=payload.name, email=payload.email, password=payload.password)
    except auth_service.EmailAlreadyRegisteredError:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="An account with this email already exists."
        ) from None
    return UserPublic.model_validate(user)


@router.post(
    "/login",
    response_model=TokenResponse,
    dependencies=[Depends(require_trusted_origin)],
    responses={status.HTTP_401_UNAUTHORIZED: {"description": "Invalid credentials"}, **_ORIGIN_REJECTED},
)
def login(payload: LoginRequest, response: Response, db: DbSession) -> TokenResponse:
    """Return an access token and set the refresh token as an HttpOnly cookie."""
    try:
        tokens = auth_service.login(db, email=payload.email, password=payload.password)
    except auth_service.InvalidCredentialsError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Incorrect email or password."
        ) from None
    return _token_response(response, tokens)


@router.post(
    "/refresh",
    response_model=TokenResponse,
    dependencies=[Depends(require_trusted_origin)],
    responses={status.HTTP_401_UNAUTHORIZED: {"description": "Missing or invalid refresh token"}, **_ORIGIN_REJECTED},
)
def refresh(request: Request, response: Response, db: DbSession) -> TokenResponse:
    """Rotate the refresh-token cookie and return a new access token."""
    refresh_token = request.cookies.get(get_settings().REFRESH_COOKIE_NAME)
    invalid = HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session expired. Please log in again.")
    if not refresh_token:
        raise invalid
    try:
        tokens = auth_service.refresh(db, refresh_token=refresh_token)
    except auth_service.InvalidRefreshTokenError:
        # The cookie is left alone: if another tab just rotated it, clearing it here would
        # delete that tab's fresh cookie.
        raise invalid from None
    return _token_response(response, tokens)


@router.post(
    "/logout",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_trusted_origin)],
    responses=_ORIGIN_REJECTED,
)
def logout(request: Request, response: Response, db: DbSession) -> None:
    """Revoke the current refresh session (if any) and always clear the cookie."""
    refresh_token = request.cookies.get(get_settings().REFRESH_COOKIE_NAME)
    if refresh_token:
        auth_service.logout(db, refresh_token=refresh_token)
    _clear_refresh_cookie(response)


@router.get(
    "/me",
    response_model=UserPublic,
    responses={status.HTTP_401_UNAUTHORIZED: {"description": "Missing or invalid access token"}},
)
def me(current_user: CurrentUser) -> UserPublic:
    return UserPublic.model_validate(current_user)


def _token_response(response: Response, tokens: IssuedTokens) -> TokenResponse:
    settings = get_settings()
    max_age = int((tokens.refresh_expires_at - datetime.now(timezone.utc)).total_seconds())
    response.set_cookie(
        key=settings.REFRESH_COOKIE_NAME,
        value=tokens.refresh_token,
        max_age=max_age,
        expires=tokens.refresh_expires_at,
        path=settings.refresh_cookie_path,
        secure=settings.REFRESH_COOKIE_SECURE,
        httponly=True,
        samesite="lax",
    )
    # Token responses must never be cached (RFC 6749 section 5.1).
    response.headers["Cache-Control"] = "no-store"
    return TokenResponse(access_token=tokens.access_token.token, expires_in=tokens.access_token.expires_in)


def _clear_refresh_cookie(response: Response) -> None:
    settings = get_settings()
    response.delete_cookie(
        key=settings.REFRESH_COOKIE_NAME,
        path=settings.refresh_cookie_path,
        secure=settings.REFRESH_COOKIE_SECURE,
        httponly=True,
        samesite="lax",
    )
