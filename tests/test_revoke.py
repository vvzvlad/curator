"""Revocation machinery (§5/§6).

Unit-level coverage for the pieces the /admin handler builds on: the ``revoke_instance``
transaction (fields cleared) and the ``send_command`` safety net.
"""

from __future__ import annotations

import asyncio

import pytest

from src.db.access import Database
from src.db.queries import instance_status, revoke_instance
from src.ext import protocol
from src.ext.commands import CommandError, send_command
from src.ext.registry import ConnState, Registry


async def _make_db(tmp_path):
    db = Database(str(tmp_path / "curator.db"))
    await db.open()
    assert not db.degraded
    return db


def _seed_instance(conn, iid, *, status="active", session_id="s", connected=1,
                   snapshot_at=None):
    conn.execute(
        "INSERT INTO instances (id, status, session_id, connected, snapshot_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (iid, status, session_id, connected, snapshot_at),
    )


async def _rows(db, sql, params=()):
    return await db.read(lambda c: c.execute(sql, params).fetchall())


class _FakeWS:
    def __init__(self):
        self.sent = []

    async def send_json(self, msg):
        self.sent.append(msg)


async def _until(pred, timeout=2.0):
    loop = asyncio.get_event_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if pred():
            return True
        await asyncio.sleep(0.005)
    return pred()


# --- the transaction: fields cleared (acc 8 head) ---------------------------
async def test_revoke_instance_clears_session_stamps_status_and_revoked_at(tmp_path):
    """A revoke sets status='revoked', revoked_at=now, and — the REQUIRED bit —
    session_id=NULL. Dropping the ``session_id = NULL`` clause reddens the session
    assertion."""
    db = await _make_db(tmp_path)
    try:
        await db.write(lambda c: _seed_instance(c, "gone", session_id="live-sess"))
        res = await db.write(
            lambda c: revoke_instance(c, "gone", now=5000)
        )
        assert res.revoked is True and res.instance_id == "gone"
        row = await _rows(
            db, "SELECT status, session_id, revoked_at FROM instances WHERE id='gone'"
        )
        assert row == [("revoked", None, 5000)]
        # A revoke of an id with no row reports revoked=False (the handler maps it to 404), no crash.
        res2 = await db.write(
            lambda c: revoke_instance(c, "ghost", now=6000)
        )
        assert res2.revoked is False
    finally:
        await db.close()


async def test_revoke_clears_a_stuck_connected_flag_with_no_live_socket(tmp_path):
    """Revoking an OFFLINE instance must clear ``connected``, because nothing else will.

    The revoke handler's socket close is best-effort AND registry-driven: with no entry it
    returns immediately (``admin._close_live_socket``). ``mark_disconnected`` only ever runs
    from a socket's own finalizer and is epoch-guarded, so there is no other writer either.
    A row left ``connected=1`` by a process kill would otherwise stay that way forever
    after a revoke. Fails if the ``connected = 0`` clause leaves ``_REVOKE_UPDATE``.
    """
    db = await _make_db(tmp_path)
    try:
        # connected=1 with NO registry entry anywhere: an instance whose process died.
        await db.write(lambda c: _seed_instance(c, "stuck", connected=1))
        await db.write(
            lambda c: c.execute("UPDATE instances SET focused_window_id = 7 WHERE id='stuck'")
        )
        await db.write(
            lambda c: revoke_instance(c, "stuck", now=9000)
        )
        assert await _rows(
            db, "SELECT status, connected, focused_window_id FROM instances WHERE id='stuck'"
        ) == [("revoked", 0, None)]
    finally:
        await db.close()


# --- send_command safety net (§5) ---------------------------------------------
async def test_send_command_to_revoked_instance_fails_like_no_connection(tmp_path):
    """A command to a revoked instance (whose live socket lost the close race) fails with
    ERR_NO_CONNECTION and puts NO frame on the wire. The control arm — flipping the row
    back to 'active' and seeing the frame sent — proves the refusal is status-driven, not
    a blanket block (non-vacuous)."""
    db = await _make_db(tmp_path)
    try:
        reg = Registry()
        cs = ConnState(ws=_FakeWS(), conn_epoch=1, install_uuid="u", session_id="s")
        reg.put("gone", cs)
        await db.write(lambda c: _seed_instance(c, "gone", status="revoked"))

        with pytest.raises(CommandError) as ei:
            await send_command(reg, db, "gone", protocol.CMD_GET_TAB, {"tabId": 1},
                               cmd_timeout_ms=1000)
        assert ei.value.code == protocol.ERR_NO_CONNECTION
        assert cs.ws.sent == []          # nothing reached the socket

        # Control: an ACTIVE row IS dispatched (the guard is specific to non-active).
        await db.write(lambda c: c.execute(
            "UPDATE instances SET status='active' WHERE id='gone'"))
        task = asyncio.create_task(
            send_command(reg, db, "gone", protocol.CMD_GET_TAB, {"tabId": 1},
                         cmd_timeout_ms=1000))
        assert await _until(lambda: cs.ws.sent), "an active target must be dispatched"
        # Resolve so the task ends cleanly.
        from src.ext.commands import resolve_response
        resolve_response(cs, {"type": protocol.TYPE_RESPONSE,
                              "id": cs.ws.sent[-1]["id"], "ok": True, "result": {}})
        await task

        # Sanity: instance_status reads the raw status.
        assert await db.read(lambda c: instance_status(c, "gone")) == "active"
    finally:
        await db.close()
