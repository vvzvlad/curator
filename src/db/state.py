"""Read the tabs/windows/instances mirror for the MCP reads (§11).

Pure synchronous ``fn(conn)`` bodies runnable from ``Database.read`` — this module never
does I/O or awaits.
"""

from __future__ import annotations

import sqlite3

# Column lists kept next to their SELECTs so the JSON shape and the SQL never drift.
_INSTANCE_COLUMNS = (
    "id",
    "connected",
    "snapshot_at",
    "last_seen_at",
    "reject_reason",
    "reject_at",
    "focused_window_id",
)
_TAB_COLUMNS = (
    "instance_id",
    "tab_id",
    "window_id",
    "url",
    "title",
    "pinned",
    "active",
    "audible",
    "last_active_at",
    "age_unknown",
)


# The fleet is the ACTIVE fleet (§6). A revoked instance's socket is closed and its
# mirror never refreshes, so it would read "offline" forever. Retired instances are
# listed in ``/admin/instances``, which shows every status.
_ACTIVE_ONLY = "WHERE status = 'active'"


def _read_instances(conn: sqlite3.Connection) -> list[dict]:
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT " + ", ".join(_INSTANCE_COLUMNS) + " FROM instances "
        f"{_ACTIVE_ONLY} ORDER BY id"
    ).fetchall()
    return [
        {
            "id": r["id"],
            "connected": bool(r["connected"]),
            "snapshot_at": r["snapshot_at"],
            "last_seen_at": r["last_seen_at"],
            "reject_reason": r["reject_reason"],
            "reject_at": r["reject_at"],
            "focused_window_id": r["focused_window_id"],
        }
        for r in rows
    ]


def _read_tabs(
    conn: sqlite3.Connection,
    *,
    instance: str | None = None,
    window_id: int | None = None,
    url_contains: str | None = None,
) -> list[dict]:
    """Read the tabs mirror, optionally narrowed by the MCP filters.

    The three filter params are ALL optional (default ``None``). When given they
    intersect (AND):

    * ``instance``      — exact ``instance_id`` match.
    * ``window_id``     — exact ``window_id`` match. The tabs/windows key is
      ``(instance_id, window_id)``, so a bare window number is ambiguous across
      instances; pass ``instance`` alongside it to name one window unambiguously.
    * ``url_contains``  — case-INsensitive substring of ``url`` (via ``instr`` over
      lowercased operands, so ``%``/``_`` in the needle are literal, not LIKE wildcards).
    """
    conn.row_factory = sqlite3.Row
    # Tabs follow their instance through the SAME filter. Nothing ever deletes a revoked
    # instance's tabs (``apply_snapshot`` needs a live socket), so leaving them in would
    # list tabs that no verb can reach.
    clauses = ["instance_id IN (SELECT id FROM instances WHERE status = 'active')"]
    args: list = []
    if instance is not None:
        clauses.append("instance_id = ?")
        args.append(instance)
    if window_id is not None:
        clauses.append("window_id = ?")
        args.append(window_id)
    if url_contains is not None:
        # instr(lower(url), lower(needle)) > 0 — case-insensitive substring; NULL url
        # yields NULL (falsy), so it is excluded rather than matched.
        clauses.append("instr(lower(url), lower(?)) > 0")
        args.append(url_contains)
    rows = conn.execute(
        "SELECT " + ", ".join(_TAB_COLUMNS) + " FROM tabs "
        "WHERE " + " AND ".join(clauses) + " "
        "ORDER BY instance_id, tab_id",
        args,
    ).fetchall()
    return [
        {
            "instance_id": r["instance_id"],
            "tab_id": r["tab_id"],
            "window_id": r["window_id"],
            "url": r["url"],
            "title": r["title"],
            "pinned": bool(r["pinned"]),
            "active": bool(r["active"]),
            "audible": bool(r["audible"]),
            "last_active_at": r["last_active_at"],
            "age_unknown": bool(r["age_unknown"]),
        }
        for r in rows
    ]


def _read_windows(conn: sqlite3.Connection) -> list[dict]:
    """One summary record per window (``list_windows``): ``instance_id``,
    ``window_id``, ``type``, ``state``, ``tab_count`` and a ``focused`` flag.

    Sources are exactly the three the tool advertises: the ``windows`` table, a COUNT
    over ``tabs`` (LEFT JOIN so a window with zero tabs still reports 0), and
    ``instances.focused_window_id`` (the ``focused`` flag). Active fleet only, the same
    status filter the rest of this module applies. A per-window summary — a few hundred
    bytes for a typical fleet — not the per-tab list ``list_tabs`` returns.
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT w.instance_id AS instance_id, w.window_id AS window_id, "
        "w.type AS type, w.state AS state, "
        "COUNT(t.tab_id) AS tab_count, "
        "(w.window_id = i.focused_window_id) AS focused "
        "FROM windows w "
        "JOIN instances i ON i.id = w.instance_id "
        "LEFT JOIN tabs t "
        "  ON t.instance_id = w.instance_id AND t.window_id = w.window_id "
        "WHERE i.status = 'active' "
        "GROUP BY w.instance_id, w.window_id, w.type, w.state, i.focused_window_id "
        "ORDER BY w.instance_id, w.window_id"
    ).fetchall()
    return [
        {
            "instance_id": r["instance_id"],
            "window_id": r["window_id"],
            "type": r["type"],
            "state": r["state"],
            "tab_count": r["tab_count"],
            # focused_window_id NULL => the comparison is NULL => not focused.
            "focused": bool(r["focused"]),
        }
        for r in rows
    ]


def _read_active_sessions(conn: sqlite3.Connection) -> dict[str, str | None]:
    """``{instance_id: session_id}`` for every ACTIVE instance ("session epoch").

    The MCP freshness envelope stamps ``session_id`` next to each instance so an agent
    can echo it back as ``expected_session``. ``session_id`` may be NULL for an instance
    that never sent a usable hello.
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        f"SELECT id, session_id FROM instances {_ACTIVE_ONLY}"
    ).fetchall()
    return {r["id"]: r["session_id"] for r in rows}


def _read_capabilities(conn: sqlite3.Connection) -> dict[str, dict]:
    """``{instance_id: {allow_execute_js, ext_version}}`` per ACTIVE instance.

    The §11 capability report: what a copy will ALLOW, as that copy itself declared it in
    its last ``hello``. An agent reads this BEFORE it calls, instead of discovering
    ``js_disabled`` — or a verb an older bundle has never heard of — halfway through a task.
    ``allow_execute_js`` is the SINGLE JS & Debugger gate (it gates execute_js AND the
    chrome.debugger path).

    ``ext_version`` may be NULL for an instance that has not said hello since the column
    landed — genuinely "it has not told us", which is not the same as a version.
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT id, allow_execute_js, ext_version FROM instances "
        f"{_ACTIVE_ONLY}"
    ).fetchall()
    return {
        r["id"]: {
            "allow_execute_js": bool(r["allow_execute_js"]),
            "ext_version": r["ext_version"],
        }
        for r in rows
    }
