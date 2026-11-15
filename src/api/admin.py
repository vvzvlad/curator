"""``/admin/*`` — the JSON enrollment API an operator (or the MCP agent) drives (§13).

This is the JSON control surface of enrollment: list/revoke instances, and open/read/close
the enrollment window. The HTML console lives in :mod:`src.api.admin_page`; this module
serves JSON ONLY.

There is no approve/reject pair and no pending-request list. Enrolment is one step: an
``enroll_request`` carrying a valid code into an OPEN window creates the active instance in
:mod:`src.ext.channel`, under the id its operator typed; a name collision is refused at the
/ext frame.

Auth (§4). ``/admin`` is ADMIN-only: :func:`require_admin` runs the shared
``require_api_caller`` and then rejects an INSTANCE caller with 401 (acceptance 6). The
MCP agent bears ADMIN_TOKEN, so it is an admin caller too. Every endpoint gates on this
first. MUTATING endpoints additionally call ``require_operational`` (503 while the DB is
degraded — a migration failure means authoritative writes cannot be trusted); READ
endpoints do NOT, so the operator can still inspect the fleet in degraded mode.

All SQL lives in :mod:`src.db.queries` / :mod:`src.curator.enroll` — the handlers only
orchestrate reads/writes and map outcomes to HTTP.
"""

from __future__ import annotations

import json
import sqlite3
import time

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse

from src.api import admin_session
from src.api.guards import (
    Caller,
    _bearer_token,
    require_api_caller,
    require_operational,
    require_same_origin,
)
from src.curator.enroll import arm_enroll_window, close_enroll_window, read_enroll_window
from src.db import queries
from src.db.queries import revoke_instance


def _now_ms() -> int:
    return int(time.time() * 1000)


async def require_admin(request: Request) -> Caller:
    """Authenticate an ``/admin/*`` request as an ADMIN caller; 401 otherwise (§4, acc 6).

    Accepts EITHER credential:

    * **(a) ``Authorization: Bearer <ADMIN_TOKEN>``** — curl / MCP / the agent. Delegated to :func:`require_api_caller` (missing/invalid Bearer →
      401, an instance secret → an instance :class:`Caller` we reject with 401, a DB outage
      → 503) and narrowed to ``kind=='admin'``. A Bearer request carries NO ambient cookie,
      so browsers cannot auto-send it cross-site — it therefore SKIPS the CSRF gate (acc 7).
    * **(b) a valid session cookie** — the HTML console: an HMAC-signed expiry
      (:mod:`src.api.admin_session`) verified server-side; a rotated ADMIN_TOKEN changes
      the signing key and kills it (acc 4). Because the cookie is AMBIENT, a cookie-
      authenticated MUTATING verb (POST/PUT/DELETE) must additionally clear the same-origin
      CSRF gate (:func:`require_same_origin`, acc 3); reads (GET) skip it.

    A request with a Bearer header takes the Bearer path (so a stray cookie can never
    downgrade a curl call into the CSRF-gated branch). Neither credential → 401 (acc 1).

    The 401 is the answer for every JSON route under ``/admin/*`` and stays that way — a
    machine asking for data must get a status it can branch on, never a page. The ONE
    caller that presents this refusal differently is the HTML route ``GET /admin``
    (:func:`src.api.admin_page.admin_page`), which turns a no-credential 401 into a 303 to
    the public login form, because that is the only ``/admin`` surface a human reaches by
    typing an address. The gate is identical either way — no console body is ever served
    to an unauthenticated caller; only the shape of the refusal differs, and the choice
    lives in that route, not here.
    """
    # (a) Bearer wins when an Authorization header is present. No CSRF: no ambient cookie.
    if _bearer_token(request) is not None:
        caller = await require_api_caller(request)
        if caller.kind != "admin":
            # An active-instance secret authenticated, but /admin is ADMIN-only (§4). 401,
            # the same status an unknown token gets, so an instance cannot probe /admin.
            raise HTTPException(status_code=401, detail="admin token required")
        request.state.admin_auth = "bearer"
        return caller

    # (b) Session cookie. A valid cookie is an admin caller (the console operator).
    session_id = request.cookies.get(admin_session.COOKIE_NAME)
    if admin_session.validate(request.app, session_id):
        # CSRF gate: reject a cross-origin mutating cookie request (no-op on GET).
        require_same_origin(request)
        caller = Caller(kind="admin")
        request.state.caller = caller
        request.state.admin_auth = "cookie"
        return caller

    # Neither a Bearer nor a valid session cookie → 401 (acc 1). No body leak.
    raise HTTPException(status_code=401, detail="admin authentication required")


# --- instances ---------------------------------------------------------------
async def list_instances(request: Request) -> JSONResponse:
    """``GET /admin/instances`` — every instance, all statuses (read-only, degraded-ok).

    Unlike the MCP's active-only reads, this shows revoked rows too so the operator can
    see a retired browser.
    """
    await require_admin(request)
    rows = await request.app.state.db.read(queries.list_instances)
    return JSONResponse({"instances": rows})


async def _close_live_socket(app, instance_id: str) -> None:
    """Best-effort close of a revoked instance's live socket AFTER commit (§5).

    Swallows every error: the status='revoked' write already blocks re-hello and commands
    (the §5 safety net), so the socket close is a courtesy, not a correctness dependency.
    """
    registry = app.state.ext_registry
    cs = registry.get(instance_id)
    if cs is None:
        return
    try:
        if cs.heartbeat_task is not None:
            cs.heartbeat_task.cancel()
        await cs.ws.close(code=1012)  # takeover/retire, matching the eviction path
        registry.remove_if_current(instance_id, cs)
    except Exception:  # noqa: BLE001 - best-effort; a dead socket / teardown slip must not
        # fail an already-committed revoke (the status='revoked' write is the real guard).
        pass


async def revoke(request: Request) -> JSONResponse:
    """``POST /admin/instances/{id}/revoke`` — revoke an instance (§5).

    Calls :func:`revoke_instance` in one write txn (which also audits on success), maps a
    no-such-row → 404, then — AFTER commit — best-effort closes the live socket. Returns
    ``{instance_id, status}``.
    """
    await require_admin(request)
    require_operational(request)

    instance_id = request.path_params["instance_id"]
    now = _now_ms()

    def _txn(c: sqlite3.Connection):
        result = revoke_instance(c, instance_id, now=now)
        # Audit ONLY a real revoke (a 404 no-op writes nothing).
        if result.revoked:
            queries.insert_admin_audit(
                c,
                now=now,
                action="revoke",
                initiator="admin",
                instance_id=instance_id,
            )
        return result

    result = await request.app.state.db.write(_txn)
    if not result.revoked:
        raise HTTPException(status_code=404, detail="no such instance")

    await _close_live_socket(request.app, instance_id)
    return JSONResponse({"instance_id": instance_id, "status": "revoked"})


# --- enrollment window -------------------------------------------------------
async def open_enroll_window(request: Request) -> JSONResponse:
    """``POST /admin/enroll/window`` — arm the window; return ``{code, until, seconds_remaining}``.

    The operator reads ``code`` to type into an extension during enrollment. Mints a FRESH
    code every open. Audited as ``window_open``.
    """
    await require_admin(request)
    require_operational(request)
    now = _now_ms()
    minutes = request.app.state.settings.enroll_window_min

    def _txn(c: sqlite3.Connection):
        state = arm_enroll_window(c, now=now, minutes=minutes)
        queries.insert_admin_audit(
            c, now=now, action="window_open", initiator="admin",
            detail=json.dumps({"until": state.until}),
        )
        return state

    state = await request.app.state.db.write(_txn)
    return JSONResponse(
        {"code": state.code, "until": state.until, "seconds_remaining": state.seconds_remaining}
    )


async def get_enroll_window(request: Request) -> JSONResponse:
    """``GET /admin/enroll/window`` — read-time window state (read-only, degraded-ok).

    Returns ``{open, seconds_remaining, window_minutes}`` plus ``code`` ONLY while open (a
    closed/expired window never surfaces a dead code).

    ``window_minutes`` is the CONFIGURED length (``ENROLL_WINDOW_MIN``), not a property of
    the current window — it is what the next open will arm. A CLOSED window carries no
    duration at all (``seconds_remaining`` is 0 and there is no deadline to subtract from),
    so without it the console's "Открыть регистрацию на N минут" button could only name a
    hard-coded 10 and would quietly lie on any deployment that set the variable.
    """
    await require_admin(request)
    now = _now_ms()
    state = await request.app.state.db.read(lambda c: read_enroll_window(c, now=now))
    body = {
        "open": state.open,
        "seconds_remaining": state.seconds_remaining,
        "window_minutes": request.app.state.settings.enroll_window_min,
    }
    if state.open:
        body["code"] = state.code
    return JSONResponse(body)


async def close_enroll_window_endpoint(request: Request) -> JSONResponse:
    """``DELETE /admin/enroll/window`` — close the window now. Audited as ``window_close``."""
    await require_admin(request)
    require_operational(request)
    now = _now_ms()

    def _txn(c: sqlite3.Connection) -> None:
        close_enroll_window(c)
        queries.insert_admin_audit(c, now=now, action="window_close", initiator="admin")

    await request.app.state.db.write(_txn)
    return JSONResponse({"open": False, "seconds_remaining": 0})
