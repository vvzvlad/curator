"""``POST`` and ``DELETE /api/page_notes`` — the service half of the page notes left with
Tack (§16 item 26).

The extension injects the Tack toolbar into a page. Each note the owner saves is posted
alone to ``/api/page_notes`` right away, and Claude reads the stored rows through the MCP
``list_page_notes``. The owner can delete a note already sent with
``DELETE /api/page_notes/{id}``.

Both callers are the extension's service worker with its instance secret, so an
ADMIN_TOKEN caller gets 403: a note is filed under the instance that sent it
(``page_notes.instance_id`` is NOT NULL), and an admin caller has no instance. Both also
refuse a write against a degraded schema. An instance deletes only its own notes.
"""

from __future__ import annotations

import time

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse

from src.api.guards import (
    Caller,
    read_json_body,
    require_api_caller,
    require_operational,
)
from src.db import page_notes as notes_db

def _now_ms() -> int:
    return int(time.time() * 1000)


async def _instance_caller(request: Request) -> Caller:
    caller = await require_api_caller(request)
    if caller.kind != "instance":
        raise HTTPException(status_code=403, detail="instance secret required")
    return caller


def _bad(detail: str) -> HTTPException:
    return HTTPException(status_code=400, detail=detail)


# --- POST /api/page_notes ----------------------------------------------------
async def create_page_note(request: Request) -> JSONResponse:
    """Store one note ``{url, title, md, count}`` -> ``201 {id}``."""
    caller = await _instance_caller(request)
    require_operational(request)

    # read_json_body: malformed JSON or a non-object is 400, an absent body is {} and
    # fails the field checks below with the same status.
    body = await read_json_body(request)
    url, title, md, count = (body.get(k) for k in ("url", "title", "md", "count"))
    if not isinstance(url, str) or not url:
        raise _bad("url must be a non-empty string")
    if not isinstance(title, str):
        raise _bad("title must be a string")
    if not isinstance(md, str):
        raise _bad("md must be a string")
    # bool is an int subclass in Python; `true` is not a note count.
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        raise _bad("count must be a non-negative integer")

    now = _now_ms()
    note_id = await request.app.state.db.write(
        lambda c: notes_db.insert_page_note(
            c, caller.instance_id, url, title, md, count, now
        )
    )
    return JSONResponse({"id": note_id}, status_code=201)


# --- DELETE /api/page_notes/{id} ---------------------------------------------
async def delete_page_note(request: Request) -> JSONResponse:
    """Delete a note the caller's instance sent -> ``200 {deleted: true}``; ``404`` when
    this instance has no such note. Done or open makes no difference."""
    caller = await _instance_caller(request)
    require_operational(request)
    note_id = request.path_params["id"]
    deleted = await request.app.state.db.write(
        lambda c: notes_db.delete_page_note(c, caller.instance_id, note_id)
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="no such note")
    return JSONResponse({"deleted": True})
