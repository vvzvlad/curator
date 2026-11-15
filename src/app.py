"""Starlette application factory for the curator service.

The lifespan opens the :class:`~src.db.access.Database` (which runs migrations), records
degraded state and — when healthy — starts the ``js_audit`` retention loop. A migration
failure must NOT crash startup: the app still serves so /healthz keeps liveness green
(§12) while every other surface refuses.
"""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

from loguru import logger
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import RedirectResponse
from starlette.responses import JSONResponse, PlainTextResponse, Response
from starlette.routing import Route, WebSocketRoute

from src.api.admin import (
    close_enroll_window_endpoint,
    get_enroll_window,
    list_instances as admin_list_instances,
    open_enroll_window,
    revoke as admin_revoke,
)
from src.api.admin_page import (
    AdminSecurityHeadersMiddleware,
    admin_page,
    app_css,
    app_js,
    login_js,
    login_page,
    login_submit,
    logout_submit,
)
from src.api.guards import require_operational
from src.api.page_notes import create_page_note, transcribe
from src.db.access import Database
from src.db.retention import retention_loop
from src.ext.channel import ext_channel
from src.ext.registry import Registry
from src.mcpiface.server import build_mcp, mcp_route

# Re-exported so callers (and tests) keep importing it from src.app; the
# implementation lives in src.api.guards to avoid an app<->endpoint import cycle.
__all__ = ["create_app", "healthz", "require_operational"]


async def healthz(request: Request) -> JSONResponse:
    """``GET /healthz`` — liveness, plus the identity of the running build.

    Liveness ONLY — never reflect migration health here (§12): the status stays ``ok`` and
    the code stays 200 in degraded mode, or an orchestrator would stop routing to a
    container that is merely unhappy.

    ``revision`` is NOT a health signal and does not change that contract. It is the image
    build identity (``BUILD_REVISION``, baked by the Dockerfile — see src/settings.py), a
    constant string read from settings, so the status code, the body's shape for a
    ``curl -f`` probe and the cost of the call stay those of a liveness probe. It lives
    HERE, on the one route that is public and already polled, because the question it
    answers — "is the code broken, or is the container still running yesterday's code?" —
    is asked precisely when credentials are one obstacle too many, and /admin
    (ADMIN_TOKEN) charges one. Nothing but the build id is disclosed.
    """
    return JSONResponse(
        {"status": "ok", "revision": request.app.state.settings.build_revision}
    )


async def _http_exception(request: Request, exc: HTTPException) -> Response:
    """HTTPException renderer: a DICT ``detail`` becomes a JSON body, everything else
    keeps Starlette's plain-text default. ``/api/transcribe`` raises a 502 with
    ``{"ok", "error", "message"}`` — a structured body the extension reads — while
    string-detail 4xx/5xx responses render unchanged."""
    if exc.status_code in {204, 304}:
        return Response(status_code=exc.status_code, headers=exc.headers)
    if isinstance(exc.detail, dict):
        return JSONResponse(exc.detail, status_code=exc.status_code, headers=exc.headers)
    return PlainTextResponse(
        exc.detail, status_code=exc.status_code, headers=exc.headers
    )


def create_app(settings) -> Starlette:
    # Build the MCP server ONCE, before the lifespan (§11 trap #1: streamable_http_app()
    # creates the session_manager lazily and must be called before it is accessed).
    # The tools read `app_ref.app.state` at call time; `app_ref.app` is filled in below
    # once the Starlette app exists (by then the lifespan has populated app.state).
    app_ref = SimpleNamespace(app=None)
    mcp = build_mcp(app_ref)

    @asynccontextmanager
    async def lifespan(app: Starlette):
        db = Database(settings.db_path)
        result = await db.open()
        app.state.db = db
        app.state.settings = settings
        app.state.degraded = result.degraded
        app.state.migration_reason = result.reason
        # Per-process /ext state: the live-connection registry.
        app.state.ext_registry = Registry()
        # /ext admission counters (§2), initialized here so every reader sees a number
        # from the first request rather than relying on a getattr default: sockets holding
        # a pre-auth slot, and the subset of those that have not yet sent a first frame
        # (which governs the first-frame deadline — see src.ext.channel).
        app.state.ext_preauth_count = 0
        app.state.ext_silent_count = 0

        background_tasks: list[asyncio.Task] = []
        if not result.degraded:
            # Prune old js_audit rows (§12) once a day.
            background_tasks.append(
                asyncio.create_task(retention_loop(db, settings.js_audit_retention_days))
            )
        else:
            logger.warning("degraded mode: retention loop not started")

        try:
            # Enter the MCP session manager's task group for the serving window (§11
            # trap #2: a mounted sub-app's lifespan is NOT run by Starlette, so the
            # HOST lifespan must initialize it or the first /mcp request raises
            # "Task group is not initialized").
            async with mcp.session_manager.run():
                yield
        finally:
            for task in background_tasks:
                task.cancel()
            for task in background_tasks:
                try:
                    await task
                except asyncio.CancelledError:
                    pass
            await db.close()

    routes = [
        # `/` exists ONLY so the bare service address opens something: /admin, which
        # forwards an unauthenticated browser to the login form (src/api/admin_page.py).
        # 307, not 301: a permanent redirect would stick in every browser.
        Route("/", lambda _r: RedirectResponse("/admin", status_code=307), methods=["GET"]),
        Route("/healthz", healthz, methods=["GET"]),
        # Page notes left with Tack (§16 item 26): the extension's "Send to agent" stores
        # an export, and a voice note is turned into text through Groq Whisper.
        Route("/api/page_notes", create_page_note, methods=["POST"]),
        Route("/api/transcribe", transcribe, methods=["POST"]),
        # Enrollment JSON API (§13). ADMIN-only (ADMIN_TOKEN / MCP): the operator opens /
        # reads / closes the enrollment window and lists/revokes instances. There is no
        # approve/reject pair and no pending list — an enroll_request with a valid code
        # into an open window enrols itself over /ext (§6). JSON only — the HTML console
        # renders this API. Reads are allowed in degraded mode; the mutating verbs
        # (revoke / window arm+close) answer 503 while degraded.
        # /admin HTML console (§13) — the presentation layer over the JSON API
        # above. Serving is by EXPLICIT handlers (never StaticFiles) so every HTML/asset
        # response can carry the CSP header. GET /admin is auth-gated (cookie OR Bearer)
        # and, being the only surface here reached from the address bar, answers a
        # no-credential hit with a 303 to the login form instead of a bare 401 — the JSON
        # routes below keep the 401. The login form + .js/.css assets are public and hold
        # no secrets. Login mints a signed cookie session; logout drops it.
        Route("/admin", admin_page, methods=["GET"]),
        Route("/admin/login", login_page, methods=["GET"]),
        Route("/admin/login", login_submit, methods=["POST"]),
        Route("/admin/logout", logout_submit, methods=["POST"]),
        Route("/admin/app.js", app_js, methods=["GET"]),
        Route("/admin/app.css", app_css, methods=["GET"]),
        Route("/admin/login.js", login_js, methods=["GET"]),
        Route("/admin/enroll/window", open_enroll_window, methods=["POST"]),
        Route("/admin/enroll/window", get_enroll_window, methods=["GET"]),
        Route("/admin/enroll/window", close_enroll_window_endpoint, methods=["DELETE"]),
        Route("/admin/instances", admin_list_instances, methods=["GET"]),
        Route(
            "/admin/instances/{instance_id}/revoke",
            admin_revoke,
            methods=["POST"],
        ),
        # MCP over streamable HTTP (§11): an exact Route at /mcp (NOT a Mount under
        # /mcp, which would double the path to /mcp/mcp and add a 307). Auth is the
        # ADMIN_TOKEN Bearer (the agent equals the human, §35), enforced inside the ASGI handler.
        mcp_route(mcp),
        WebSocketRoute("/ext", ext_channel),
    ]
    middleware = [
        # Stamp X-Content-Type-Options: nosniff on every /admin response (HTML/asset AND
        # the JSON API). Header-only, so it never alters a JSON body/status (§13).
        Middleware(AdminSecurityHeadersMiddleware),
    ]
    app = Starlette(
        routes=routes,
        lifespan=lifespan,
        middleware=middleware,
        exception_handlers={HTTPException: _http_exception},
    )
    # Let the MCP tools reach app.state (db / ext_registry / settings) at call time.
    app_ref.app = app
    app.state.mcp = mcp
    return app
