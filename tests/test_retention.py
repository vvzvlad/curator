"""Retention (§12): ``js_audit`` rows past their horizon are dropped, newer ones kept.

Seed one row inside and one outside the horizon and assert only the old one goes —
off-by-a-horizon or a reversed comparison reddens it.
"""

from src.db.access import Database
from src.db.audit import insert_js_audit
from src.db.retention import cutoff_ms, delete_old_js_audit

_MS_PER_DAY = 86_400_000
JS_AUDIT_DAYS = 730


def test_cutoff_ms():
    now = 1_000 * _MS_PER_DAY
    assert cutoff_ms(now, 90) == now - 90 * _MS_PER_DAY


async def test_delete_old_js_audit_keeps_rows_inside_the_horizon(tmp_path):
    db = Database(str(tmp_path / "curator.db"))
    await db.open()
    assert not db.degraded
    try:
        now = 2_000 * _MS_PER_DAY  # a large, fixed "now" in ms

        def seed(c):
            insert_js_audit(c, instance_id="i1", code="x", initiator="user",
                            now=now - 100 * _MS_PER_DAY)   # kept
            insert_js_audit(c, instance_id="i1", code="y", initiator="user",
                            now=now - 800 * _MS_PER_DAY)   # dropped

        await db.write(seed)
        deleted = await db.write(
            lambda c: delete_old_js_audit(c, cutoff_ms(now, JS_AUDIT_DAYS))
        )
        assert deleted == 1

        js_left = await db.read(
            lambda c: [r[0] for r in c.execute("SELECT code FROM js_audit")]
        )
        assert js_left == ["x"]
    finally:
        await db.close()
