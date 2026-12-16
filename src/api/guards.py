"""Request guards shared by every ``/api/*`` endpoint.

* :func:`require_api_caller` — the per-caller ``/api/*`` Bearer check (§4).
  ADMIN_TOKEN authenticates the human/agent (``Caller("admin")``); any other Bearer is
  the RAW instance secret — the SAME credential the client sends on ``/ext`` hello —
  hashed server-side and resolved to an ACTIVE instance, yielding
  ``Caller("instance", id)``. Anything else is a flat 401; a DB failure during the
  instance lookup is a 503, never a silent pass (revocation must act instantly, so the
  resolution is NOT cached).
* :func:`require_operational` — 503 while the DB is in degraded mode (a migration
  failure means the schema cannot be trusted for authoritative writes). ``/healthz``
  deliberately does NOT call it: liveness must stay green so an orchestrator keeps
  routing to the container (§12).
* :func:`read_json_body` — the optional-JSON-object body reader.

Kept in their own module (no import of ``src.app``) so both the app factory and
the endpoint modules can import them without a cycle.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlsplit

from starlette.exceptions import HTTPException
from starlette.requests import Request

# Upper bound on a raw instance secret presented as an /api Bearer (mirrors the /ext
# _MAX_SECRET): a real secret is 64 hex chars, so 128 is generous; an oversized token is
# rejected before it can make the server hash a multi-MB string.
_MAX_INSTANCE_SECRET = 128

# Verbs that mutate state. A COOKIE-authenticated request using one of these must clear the
# same-origin CSRF gate (acc 3); GET/HEAD reads and Bearer-authenticated requests
# do not (see :func:`require_same_origin`).
_MUTATING_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})


def _bearer_ok(request: Request, expected: str) -> bool:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    # Constant-time compare so a wrong token cannot be probed byte-by-byte. Compare
    # as BYTES: compare_digest raises TypeError on a non-ASCII str (Starlette decodes
    # the header latin-1), which would turn a malformed header into a 500 instead of
    # a flat 401 — cheap DoS/log-noise, and it breaks a legit non-ASCII token.
    return scheme.lower() == "bearer" and secrets.compare_digest(
        token.encode("utf-8", "ignore"), expected.encode("utf-8")
    )


def _bearer_token(request: Request) -> str | None:
    """Return the raw Bearer token, or ``None`` when the header is missing/not Bearer."""
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token:
        return None
    return token


@dataclass(frozen=True)
class Caller:
    """Who authenticated an ``/api/*`` request (§4).

    ``kind='admin'`` is the human at the console OR the MCP agent, both bearing
    ADMIN_TOKEN; ``instance_id`` is None. ``kind='instance'`` is a browser instance
    authenticating with its own RAW secret (the /ext hello credential), which
    the server hashes and matches; ``instance_id`` is the server-assigned id that secret
    resolved to.
    """

    kind: Literal["instance", "admin"]
    instance_id: str | None = None


async def resolve_instance_id(app, raw_secret: str) -> str | None:
    """The id of the ACTIVE instance a RAW secret belongs to, else ``None`` (unknown,
    revoked, pending, or longer than any real secret). Leaf import (no cycle):
    src.db.queries never imports the api package. The length is capped first so a hostile
    Authorization header cannot make the server hash a multi-MB string (symmetric with the
    /ext hello + enroll caps). A DB failure propagates: the caller decides how to refuse.
    """
    if len(raw_secret) > _MAX_INSTANCE_SECRET:
        return None
    from src.db.queries import resolve_secret

    resolved = await app.state.db.read(lambda c: resolve_secret(c, raw_secret))
    if resolved is not None and resolved[1] == "active":
        return resolved[0]
    return None


async def require_api_caller(request: Request) -> Caller:
    """Authenticate an ``/api/*`` request and return (and store) its :class:`Caller`.

    Order matters (§4):

    1. A missing / non-Bearer header is a flat 401.
    2. **ADMIN first, no DB, constant-time**: a token equal to ADMIN_TOKEN is the
       admin caller — resolved before any DB touch so admin wins even against a token
       that might also happen to hash to an instance secret, and so admin auth never
       depends on the DB being reachable.
    3. Otherwise the token is the RAW instance secret (the same credential the client
       sent on /ext hello over TLS); the server hashes it and resolves it to an
       **active** instances row. Only the sha256 is stored, so a DB-only leak yields no
       usable credential. A match is the instance caller.
    4. A DB failure during that lookup is a **503, never a silent pass** — a revocation
       we cannot check must not fall through to admin/anon. No caching: revocation is
       instant, so the secret is resolved on every request.

    The result is stored on ``request.state.caller`` AND returned (callers may use
    either); the callers read ``.kind`` off it.
    """
    token = _bearer_token(request)
    if token is None:
        raise HTTPException(status_code=401, detail="missing or invalid bearer token")

    # (2) ADMIN first — constant-time compare, no DB.
    if _bearer_ok(request, request.app.state.settings.admin_token):
        caller = Caller(kind="admin")
        request.state.caller = caller
        return caller

    # (3) Resolve the token as a RAW instance secret (server hashes it).
    try:
        instance_id = await resolve_instance_id(request.app, token)
    except Exception:
        # (4) The revocation check itself failed. Fail CLOSED with 503 — never let a
        # DB outage degrade into an anonymous or admin pass.
        raise HTTPException(status_code=503, detail="auth backend unavailable")

    if instance_id is not None:
        caller = Caller(kind="instance", instance_id=instance_id)
        request.state.caller = caller
        return caller

    # No admin match and no active instance (unknown / revoked / pending secret) → 401.
    raise HTTPException(status_code=401, detail="missing or invalid bearer token")


def require_same_origin(request: Request) -> None:
    """CSRF gate for COOKIE-authenticated MUTATING ``/admin`` requests (acc 3).

    ``SameSite=Strict`` alone is NOT sufficient here: the service sits behind a SHARED
    Traefik on ``Host(curator.example.com)``, and any neighbor service on the same
    registrable domain (``neighbor.example.com``) is SAME-SITE to the browser — so its
    forged ``POST`` would still carry our cookie. We therefore demand a same-ORIGIN signal:

    * Prefer ``Sec-Fetch-Site`` — a browser-SET (thus unforgeable by page script) fetch
      metadata header. Only ``same-origin`` passes; ``same-site`` / ``cross-site`` /
      ``none`` are refused (``same-site`` is precisely the shared-Traefik neighbor threat).
    * Absent that header (an older client), fall back to matching the ``Origin`` header's
      host against the request ``Host``. Only an exact host match passes.

    A mutating cookie request with NEITHER a usable ``Sec-Fetch-Site`` nor a matching
    ``Origin`` is refused with **403**. Only the caller (``require_admin``) knows the auth
    was by cookie and the method mutates, so it invokes this; a GET or a Bearer request
    never reaches here.
    """
    if request.method.upper() not in _MUTATING_METHODS:
        return
    sec_fetch = request.headers.get("sec-fetch-site")
    if sec_fetch is not None:
        # Trust the browser's own classification when present. Exactly one value is same
        # origin; everything else (including the same-site neighbor) is refused.
        if sec_fetch == "same-origin":
            return
        raise HTTPException(status_code=403, detail="cross-origin request refused")
    origin = request.headers.get("origin")
    host = request.headers.get("host")
    if origin and host and urlsplit(origin).netloc == host:
        return
    raise HTTPException(status_code=403, detail="cross-origin request refused")


def require_operational(request: Request) -> None:
    """Raise 503 when the service is in degraded mode (see module docstring)."""
    if getattr(request.app.state, "degraded", False):
        raise HTTPException(status_code=503, detail="service degraded")


# Ceiling on a request body this service will BUFFER before any credential has been
# checked. 4 KiB is two orders of magnitude more than the only such body we accept (an
# ADMIN_TOKEN in a JSON object or a form field) and small enough that N concurrent
# unauthenticated posters cannot make the process the cheapest thing to attack: neither
# the app nor uvicorn imposes any limit of its own, so ``await request.json()`` on
# ``POST /admin/login`` would happily buffer a gigabyte from an anonymous peer.
MAX_UNAUTHENTICATED_BODY_BYTES = 4096


async def read_bounded_body(request: Request, limit: int) -> bytes:
    """Buffer at most ``limit`` bytes of the request body; **413** past that.

    Both halves matter. ``Content-Length`` is checked first so an honest oversized POST is
    refused without reading a byte, and the stream is then accumulated with a running
    check so a CHUNKED body (no ``Content-Length`` at all — the trivial way around a
    header check) is cut off at the same ceiling rather than buffered whole.

    The bytes are stashed in Starlette's own ``_body`` cache, which is exactly what
    ``Request.body()`` does, so a later ``request.json()`` / ``request.form()`` parses THIS
    bounded buffer instead of re-reading the (already consumed) stream. That cache is a
    PRIVATE attribute and there is no public equivalent in Starlette (``Request.body()``
    reads and writes the same ``self._body``, with no setter and no "already read this"
    hook), so the coupling is deliberate — and it is pinned by a test that reddens loudly
    if a Starlette upgrade stops honouring it, rather than letting the ceiling quietly
    stop applying.

    A refusal on a branch that leaves the WIRE readable is made sticky by pinning the cache
    to ``b""``, so no later reader can go back and buffer the body this call just refused.
    That is the declared-``Content-Length`` branch, which returns before reading a byte:
    without the pin a subsequent ``await request.body()`` read the whole oversized body and
    the ceiling bounded nothing. Nothing does that today (the 413 propagates out of the
    only caller), but "no caller happens to do it" is not a bound.

    The pin is deliberately NOT applied on the already-buffered branch. There the cache
    holds a body a previous reader legitimately read; wiping it destroys valid data to make
    a refusal stick that is already stuck — the stream is drained, so nothing can re-read
    the wire anyway. Sticky is a property of the two branches the wire can still be reached
    from, not of the 413.
    """
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            oversized = int(declared) > limit
        except ValueError:
            raise HTTPException(status_code=400, detail="malformed Content-Length")
        if oversized:
            # Nothing has been read yet: pin the cache empty so the refusal survives a
            # later reader (see the docstring).
            request._body = b""
            raise _too_large()
    if hasattr(request, "_body"):
        # Already buffered by an earlier reader; re-check rather than trust it. No pin
        # here — that buffer is somebody else's valid body, and there is no wire left to
        # re-read even if the caller swallows the 413.
        if len(request._body) > limit:
            raise _too_large()
        return request._body
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            # Cut off mid-stream: the remainder is unread and the consumed part is
            # unrecoverable, so pin the cache empty rather than leave a later reader to
            # either resume buffering the oversized body or trip over a consumed stream.
            request._body = b""
            raise _too_large()
        chunks.append(chunk)
    body = b"".join(chunks)
    request._body = body
    return body


def _too_large() -> HTTPException:
    """The 413 itself. Making a refusal STICK is the caller's job — only two of the three
    branches have a wire left to protect (see :func:`read_bounded_body`)."""
    return HTTPException(status_code=413, detail="request body too large")


async def read_json_body(request: Request) -> dict:
    """Parse an OPTIONAL JSON-object request body; ``{}`` when there is none.

    A present-but-malformed / non-object body is a flat 400.
    """
    if not await request.body():
        return {}
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="request body must be JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="request body must be a JSON object")
    return data
