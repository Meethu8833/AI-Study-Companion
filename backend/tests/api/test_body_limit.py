"""The request body limit, which is what keeps an oversized upload off the disk.

Starlette's multipart parser spools an uploaded part to a temporary file with no size cap
(``MultiPartParser.max_file_size`` is ``None``), and that spooling happens *before* any
endpoint code runs. Endpoint-level validation therefore cannot prevent temporary-disk
exhaustion; only middleware that bounds the body as it is received can.

These tests need no database: the limit is applied before authentication, which is itself
one of the things asserted here.
"""

from collections.abc import AsyncIterator, Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import Message, Scope

from app.api.body_limit import BodySizeLimitMiddleware

LIMIT = 2048
DOCUMENTS_URL = "/api/v1/documents"


@pytest.fixture
def limited_app() -> Iterator[TestClient]:
    """A minimal app behind the limit, so the test is about the middleware alone."""
    app = FastAPI()
    app.add_middleware(BodySizeLimitMiddleware, max_body_size=LIMIT, overhead_allowance=0)

    @app.post("/echo")
    async def echo(request: Request) -> JSONResponse:
        form = await request.form()
        uploaded = form["file"]
        body = await uploaded.read()  # type: ignore[union-attr]
        return JSONResponse({"size": len(body)})

    @app.post("/json")
    async def json_endpoint(request: Request) -> JSONResponse:
        return JSONResponse({"size": len(await request.body())})

    @app.get("/plain")
    def plain() -> JSONResponse:
        return JSONResponse({"ok": True})

    with TestClient(app) as client:
        yield client


def test_a_small_upload_passes_through(limited_app: TestClient) -> None:
    response = limited_app.post("/echo", files={"file": ("a.pdf", b"x" * 100, "application/pdf")})
    assert response.status_code == 200
    assert response.json()["size"] == 100


def test_an_oversized_upload_is_refused_with_413(limited_app: TestClient) -> None:
    response = limited_app.post("/echo", files={"file": ("a.pdf", b"x" * 50_000, "application/pdf")})
    assert response.status_code == 413
    assert "too large" in response.json()["detail"].lower()


def test_an_oversized_json_body_is_also_refused(limited_app: TestClient) -> None:
    """The limit guards every endpoint, not only the ones we remembered to list."""
    response = limited_app.post("/json", json={"padding": "x" * 50_000})
    assert response.status_code == 413


def test_a_request_with_no_body_is_unaffected(limited_app: TestClient) -> None:
    assert limited_app.get("/plain").status_code == 200


def test_an_understated_content_length_does_not_get_through(limited_app: TestClient) -> None:
    """A client-supplied Content-Length is not trusted.

    The body is counted as it arrives, so a chunked or mislabelled request is still cut
    off at the limit.
    """

    def oversized_chunks() -> Iterator[bytes]:
        for _ in range(50):
            yield b"x" * 4096

    response = limited_app.post(
        "/json",
        content=oversized_chunks(),  # sent chunked: no Content-Length at all
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413


def test_an_honest_oversized_content_length_is_refused_without_reading_the_body(
    limited_app: TestClient,
) -> None:
    """The fast path: a declared size over the limit is refused immediately."""
    response = limited_app.post(
        "/json",
        content=b"x" * 50_000,
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413


# --------------------------------------------------------------------------------------
# Against the real application
# --------------------------------------------------------------------------------------


@pytest.fixture
def real_app_client() -> Iterator[TestClient]:
    from app.main import create_app

    with TestClient(create_app()) as client:
        yield client


def test_the_limit_runs_before_authentication(
    real_app_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unauthenticated client must not be able to make the server spool to disk.

    If the limit ran after the ``CurrentUser`` dependency, an attacker with no account
    could still force the parser to write the whole body first. A 413 (not a 401) proves
    the body was stopped first.
    """
    from app.core.config import get_settings

    monkeypatch.setattr(get_settings(), "MAX_UPLOAD_SIZE_BYTES", 2048, raising=True)
    # Rebuild so the middleware picks up the patched limit.
    from app.main import create_app

    with TestClient(create_app()) as client:
        response = client.post(
            DOCUMENTS_URL,
            files={"file": ("big.pdf", b"x" * 200_000, "application/pdf")},
        )
    assert response.status_code == 413


def test_a_small_unauthenticated_upload_still_gets_401(real_app_client: TestClient) -> None:
    """Below the limit, the normal authentication check applies."""
    response = real_app_client.post(
        DOCUMENTS_URL, files={"file": ("small.pdf", b"%PDF-1.7 tiny", "application/pdf")}
    )
    assert response.status_code == 401


def test_a_413_carries_the_cors_headers(real_app_client: TestClient) -> None:
    """A browser can only read the error if CORS applies to it.

    This is why the CORS middleware is added after (and so sits outside) the body limit.
    """
    from app.core.config import get_settings
    from app.main import create_app

    origin = get_settings().CORS_ORIGINS[0]
    with TestClient(create_app()) as client:
        response = client.post(
            DOCUMENTS_URL,
            headers={"Origin": origin},
            files={"file": ("big.pdf", b"x" * (60 * 1024 * 1024), "application/pdf")},
        )
    assert response.status_code == 413
    assert response.headers["access-control-allow-origin"] == origin


def test_the_configured_default_limit_is_50_mib() -> None:
    from app.core.config import get_settings

    assert get_settings().MAX_UPLOAD_SIZE_BYTES == 52_428_800


def test_starlette_still_has_no_parser_file_size_cap() -> None:
    """Pins the assumption this middleware exists for.

    ``MultiPartParser`` offers no file-size limit of any kind: there is no
    ``max_file_size`` attribute or constructor argument. ``max_part_size`` (1 MiB) bounds
    non-file *fields* only, and ``spool_max_size`` is merely the point at which a file part
    stops being held in memory and starts being written to an unbounded temporary file.

    If a future Starlette adds a real per-file cap, this test fails and the middleware can
    be reconsidered. Until then it is the only thing bounding an upload.
    """
    import inspect

    from starlette.formparsers import MultiPartParser

    assert not hasattr(MultiPartParser, "max_file_size")
    assert "max_file_size" not in inspect.signature(MultiPartParser.__init__).parameters
    # The rollover threshold, not a limit: past this, the part goes to disk uncapped.
    assert MultiPartParser.spool_max_size == 1024 * 1024


# --------------------------------------------------------------------------------------
# A handler that starts responding before it reads the body
# --------------------------------------------------------------------------------------


def test_the_limit_marker_never_escapes_as_a_server_error() -> None:
    """The abort must not leak out of the middleware, even from a streaming response.

    Starlette runs a streaming response inside an anyio task group, which re-raises
    whatever escaped wrapped in a ``BaseExceptionGroup``. A handler that begins streaming
    *before* consuming the body therefore trips the limit after ``http.response.start``
    has been sent, and the internal marker arrives at the middleware inside that group.

    Matching the marker directly would miss it there, and it would propagate to the ASGI
    server as an unhandled error. No endpoint streams before reading its body today, so
    this guards the middleware's contract rather than a live route.
    """
    import anyio
    from starlette.applications import Starlette
    from starlette.responses import StreamingResponse
    from starlette.routing import Route

    async def stream_before_reading(request: Request) -> StreamingResponse:
        async def body() -> AsyncIterator[bytes]:
            yield b"start"
            async for _ in request.stream():
                pass
            yield b"end"

        return StreamingResponse(body())

    app = Starlette(routes=[Route("/stream", stream_before_reading, methods=["POST"])])
    app.add_middleware(BodySizeLimitMiddleware, max_body_size=100, overhead_allowance=0)

    chunks = [b"x" * 60] * 3
    sent: list[Message] = []
    index = 0

    async def receive() -> Message:
        nonlocal index
        if index < len(chunks):
            chunk = chunks[index]
            index += 1
            return {"type": "http.request", "body": chunk, "more_body": index < len(chunks)}
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        sent.append(message)

    # No Content-Length, so the fast path cannot catch it and the body must be counted.
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "path": "/stream",
        "raw_path": b"/stream",
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"testserver")],
        "server": ("testserver", 80),
        "scheme": "http",
        "client": ("testclient", 123),
    }

    # The assertion: this returns rather than raising.
    anyio.run(lambda: app(scope, receive, send))

    # The response had already started, so its 200 stands and the body is cut short;
    # what matters is that no second http.response.start was emitted.
    starts = [message for message in sent if message["type"] == "http.response.start"]
    assert len(starts) == 1
    assert b"end" not in b"".join(
        message.get("body", b"") for message in sent if message["type"] == "http.response.body"
    ), "the body was fully streamed, so the limit did not stop it"
