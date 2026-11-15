"""Periodic retention: drop old ``js_audit`` rows (§12).

``js_audit`` is the only trace of arbitrary code execution, so its horizon is long
(``JS_AUDIT_RETENTION_DAYS``, two years by default). The delete is a pure ``fn(conn)``
body so it is unit-tested against seeded old/new ``ts`` rows; the sleep loop is thin
and not unit-tested.

Every delete runs inside one ``Database.write`` transaction (no ``await``).
"""

from __future__ import annotations

import asyncio
import sqlite3
import time

from loguru import logger

_MS_PER_DAY = 86_400_000

# How often the retention task wakes. A day is plenty — retention is not
# time-critical, and a coarse period keeps it off the hot path.
_RETENTION_INTERVAL_S = 24 * 60 * 60


def cutoff_ms(now_ms: int, retention_days: int) -> int:
    """The ``ts`` boundary: rows strictly older than this are eligible."""
    return now_ms - retention_days * _MS_PER_DAY


def delete_old_js_audit(conn: sqlite3.Connection, cutoff: int) -> int:
    """Delete ``js_audit`` rows with ``ts < cutoff``; return the count deleted."""
    cur = conn.execute("DELETE FROM js_audit WHERE ts < ?", (cutoff,))
    return cur.rowcount


async def retention_loop(db, js_audit_retention_days: int) -> None:
    """Run retention once, then every day.

    A single failed run is logged and the schedule continues (a broken retention
    must not kill the process). The deletion logic under test is
    :func:`delete_old_js_audit`.
    """
    while True:
        try:
            cutoff = cutoff_ms(int(time.time() * 1000), js_audit_retention_days)
            deleted = await db.write(lambda c: delete_old_js_audit(c, cutoff))
            logger.info("retention: deleted {} js_audit rows", deleted)
        except Exception as exc:  # noqa: BLE001 - never let the schedule die
            logger.error("retention run failed: {}", exc)
        await asyncio.sleep(_RETENTION_INTERVAL_S)
