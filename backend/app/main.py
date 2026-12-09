from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.body_limit import BodySizeLimitMiddleware
from app.api.v1.router import api_router
from app.core.config import get_settings


def create_app() -> FastAPI:
    """Build the application.

    Returns the ``FastAPI`` instance itself (not a wrapper), so tests can still use
    ``app.dependency_overrides`` and ``TestClient(create_app())``.
    """
    settings = get_settings()
    app = FastAPI(title=settings.APP_NAME)

    # Middleware added via add_middleware runs outside the router but inside the FastAPI
    # object, which is what the body limit needs: it must see the request stream before
    # Starlette's multipart parser can spool an unbounded amount of it to the temporary
    # directory (see app/api/body_limit.py).
    app.add_middleware(BodySizeLimitMiddleware, max_body_size=settings.MAX_UPLOAD_SIZE_BYTES)

    # Credentialed CORS (the refresh cookie) for the explicitly configured frontend origins
    # only. Added after the body limit, so it ends up outermost and a 413 still carries the
    # CORS headers the browser needs in order to read it.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.CORS_ORIGINS,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
        # Without this, a cross-origin caller can read the body but not the headers, so
        # the download filename the API suggests is invisible to the frontend. It is only
        # a fallback — the download button names the file from the document title — but a
        # header the client cannot read is a header that cannot be relied on at all.
        expose_headers=["Content-Disposition"],
    )

    app.include_router(api_router, prefix=settings.API_V1_PREFIX)

    # Nothing mounts the document storage directory as static files: stored PDFs are only
    # reachable through the authenticated, ownership-checked document endpoints.
    return app


app = create_app()
