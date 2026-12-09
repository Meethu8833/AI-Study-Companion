"""ASGI middleware that bounds the request body before any form parser reads it.

Why this exists
---------------

Starlette's ``MultiPartParser`` provides **no per-file size limit at all** — there is no
``max_file_size`` attribute or constructor argument in the version this project pins. Its
``max_part_size`` (1 MiB) bounds non-file *fields* only, and ``spool_max_size`` (1 MiB) is
just the point at which a file part stops being buffered in memory and starts being written
to a ``SpooledTemporaryFile`` on disk, with no upper bound on how much is written.

The parser runs when the endpoint awaits ``UploadFile``, which means endpoint-level
validation — however careful — happens only *after* an arbitrary amount has already landed
in the server's temporary directory. A client sending a 10 GB multipart body would fill the
disk before a single line of our validation code ran.

Checking ``Content-Length`` alone is not enough either: it is client-supplied, and a
chunked request has none at all. So the body is counted as it is consumed, and the request
is cut off the moment it exceeds the limit.

This is middleware rather than a dependency because it has to sit *outside* the parser, in
the ASGI layer, where it can intercept ``receive()``.

Note that this bounds the whole request body, which for a multipart upload is the file plus
the boundary and header overhead (a few hundred bytes). The precise per-file limit is
enforced separately while the file is streamed to its temporary copy, so the error the user
sees is about their file, not about framing.
"""

import sys
from collections.abc import MutableMapping
from typing import Any

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

if sys.version_info >= (3, 11):  # pragma: no cover - depends on the interpreter
    _BaseExceptionGroup = BaseExceptionGroup
else:  # pragma: no cover - Python 3.10, this project's floor
    # PEP 654 groups are built in from 3.11. On 3.10 the backport provides them, and it is
    # always present because anyio (a FastAPI dependency) requires it.
    from exceptiongroup import BaseExceptionGroup as _BaseExceptionGroup

Scope_ = MutableMapping[str, Any]


class _BodyTooLarge(Exception):
    """Raised inside ``receive()`` to abort a request whose body passed the limit."""


class BodySizeLimitMiddleware:
    """Reject a request whose body exceeds ``max_body_size`` bytes.

    Applied to every request, not just uploads: a JSON endpoint has no reason to accept a
    gigabyte either, and a limit that only guards the paths we remembered to list is a
    limit that will eventually be bypassed.
    """

    def __init__(self, app: ASGIApp, *, max_body_size: int, overhead_allowance: int = 8192) -> None:
        self.app = app
        #: Room for the multipart boundary, part headers and the trailing CRLFs, so a file
        #: exactly at the file-size limit is not rejected for its framing.
        self.max_body_size = max_body_size + overhead_allowance

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        # Fast path: an honest, oversized Content-Length is refused without reading a byte.
        declared = _declared_content_length(scope)
        if declared is not None and declared > self.max_body_size:
            return await self._reject(scope, receive, send)

        received = 0

        async def counted_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_body_size:
                    # Aborts whatever is consuming the stream (the multipart parser),
                    # so nothing further is spooled to disk.
                    raise _BodyTooLarge
            return message

        response_started = False

        async def tracking_send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, counted_receive, tracking_send)
        except BaseException as error:
            # Starlette runs a streaming response inside an anyio task group, which
            # re-raises whatever escaped wrapped in a BaseExceptionGroup (and can report
            # it once per task). A plain ``except _BodyTooLarge`` therefore misses it on
            # exactly the path that needs handling most, so the group is unwrapped.
            if not _contains_body_too_large(error):
                raise
            if response_started:
                # The application already began replying, so the status cannot be changed
                # and a second http.response.start would be a protocol violation. The
                # client sees a truncated body, which is the only remaining signal.
                return
            await self._reject(scope, receive, send)

    async def _reject(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = JSONResponse(
            {"detail": "The uploaded file is too large."},
            status_code=413,  # 413 Content Too Large
        )
        await response(scope, receive, send)


def _contains_body_too_large(error: BaseException) -> bool:
    """Whether ``error`` is ``_BodyTooLarge``, or a (possibly nested) group containing it.

    Starlette wraps an exception raised inside a streaming response's task group in a
    ``BaseExceptionGroup``, so the marker has to be looked for inside the group rather
    than matched directly.
    """
    if isinstance(error, _BodyTooLarge):
        return True
    if isinstance(error, _BaseExceptionGroup):
        return any(_contains_body_too_large(nested) for nested in error.exceptions)
    return False


def _declared_content_length(scope: Scope) -> int | None:
    for name, value in scope.get("headers", []):
        if name == b"content-length":
            try:
                return int(value)
            except ValueError:
                return None
    return None


__all__ = ["BodySizeLimitMiddleware"]
