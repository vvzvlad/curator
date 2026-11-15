"""``require_api_caller``: the per-caller ``/api/*`` auth model.

Two layers:

* unit tests over :func:`src.api.guards.require_api_caller` with a fake request, pinning
  the ORDER guarantees that are awkward to observe end-to-end — ADMIN-first (no DB
  touch), the ``status='active'`` filter, and DB-error → 503 (never a silent pass);
* integration tests over a real app pinning the acceptance rows: an instance secret opens
  ``/api/page_notes`` (acc 6), and a revoked or unknown secret does not.
"""

import sqlite3
from types import SimpleNamespace

import pytest
from conftest import (
    ADMIN_TOKEN,
    admin_headers,
    approve_instance,
    instance_headers,
    make_settings,
    secret_for,
)
from starlette.exceptions import HTTPException
from starlette.testclient import TestClient

from src.api.guards import Caller, require_api_caller
from src.app import create_app


# --- unit: a fake request just rich enough for require_api_caller --------------
def _fake_request(token, *, db_read, admin_token=ADMIN_TOKEN):
    """A stand-in Request: an Authorization header, ``app.state.settings.admin_token``
    and an async ``app.state.db.read`` (``db_read`` is the sync fn(conn) result or an
    exception factory the fake read applies)."""

    async def _read(fn):
        return db_read(fn)

    return SimpleNamespace(
        headers={"authorization": f"Bearer {token}"} if token is not None else {},
        state=SimpleNamespace(),
        app=SimpleNamespace(
            state=SimpleNamespace(
                settings=SimpleNamespace(admin_token=admin_token),
                db=SimpleNamespace(read=_read),
            )
        ),
    )


@pytest.mark.asyncio
async def test_admin_token_resolves_admin_without_touching_the_db():
    """ADMIN first (§4): a token equal to ADMIN_TOKEN is the admin caller BEFORE any DB
    read — proven by a db.read that raises: it must never be called."""

    def _boom(fn):
        raise AssertionError("db.read must NOT run for an admin token")

    req = _fake_request(ADMIN_TOKEN, db_read=_boom)
    caller = await require_api_caller(req)
    assert caller == Caller(kind="admin", instance_id=None)
    assert req.state.caller == caller


@pytest.mark.asyncio
async def test_admin_wins_even_if_the_token_also_hashes_to_an_instance():
    """Admin-first is unconditional: even if the same bytes ALSO resolve to an active
    instance, the admin branch returns first (it never reaches the DB)."""

    def _would_match(fn):
        raise AssertionError("admin must win before the instance lookup")

    caller = await require_api_caller(_fake_request(ADMIN_TOKEN, db_read=_would_match))
    assert caller.kind == "admin"


@pytest.mark.asyncio
async def test_active_instance_secret_resolves_instance():
    caller = await require_api_caller(
        _fake_request("some-secret-hash", db_read=lambda fn: ("i1", "active"))
    )
    assert caller == Caller(kind="instance", instance_id="i1")


@pytest.mark.asyncio
@pytest.mark.parametrize("resolved", [None, ("i1", "revoked"), ("i1", "pending")])
async def test_unknown_or_inactive_secret_is_401(resolved):
    """No admin match and no ACTIVE instance (unknown / revoked / pending) → 401."""
    with pytest.raises(HTTPException) as ei:
        await require_api_caller(
            _fake_request("nope", db_read=lambda fn: resolved)
        )
    assert ei.value.status_code == 401


@pytest.mark.asyncio
async def test_missing_or_non_bearer_header_is_401():
    with pytest.raises(HTTPException) as ei:
        await require_api_caller(_fake_request(None, db_read=lambda fn: None))
    assert ei.value.status_code == 401


@pytest.mark.asyncio
async def test_oversized_bearer_is_401_without_touching_the_db():
    """A hostile multi-KB Authorization token is rejected on length BEFORE the DB read, so
    the server never hashes a huge string. db_read raises if called → the 401 (not 503)
    proves the length check short-circuits it. Reddens if the cap is removed (the read
    runs, raising → 503)."""
    def _boom(_fn):
        raise AssertionError("db.read must not run for an oversized token")

    with pytest.raises(HTTPException) as ei:
        await require_api_caller(_fake_request("x" * 5000, db_read=_boom))
    assert ei.value.status_code == 401


@pytest.mark.asyncio
async def test_db_error_during_resolution_is_503_never_a_pass():
    """A DB failure in the revocation lookup is 503 — it must NOT fall through to an
    anonymous or admin pass (revocation we cannot check fails CLOSED)."""

    def _raise(fn):
        raise sqlite3.OperationalError("database is locked")

    with pytest.raises(HTTPException) as ei:
        await require_api_caller(_fake_request("some-secret", db_read=_raise))
    assert ei.value.status_code == 503


# --- integration: real app ----------------------------------------------------
NOTE = {"url": "https://app.test/x", "title": "X", "md": "# Notes", "count": 1}


def test_instance_secret_opens_api_and_admin_authenticates(tmp_path):
    """Acc 6: an ACTIVE instance's RAW secret opens ``POST /api/page_notes`` (201). The
    secret is the SAME credential the client sends on /ext hello; the server hashes it and
    matches the stored sha256. ADMIN_TOKEN authenticates too — the endpoint then refuses it
    (403, no instance to file a note under), never 401."""
    app = create_app(make_settings(tmp_path))
    db_path = str(tmp_path / "curator.db")
    with TestClient(app) as client:
        approve_instance(db_path, "i1")  # active row storing sha256(secret_for('i1'))
        assert client.post(
            "/api/page_notes", json=NOTE, headers=instance_headers(secret_for("i1"))
        ).status_code == 201
        assert client.post(
            "/api/page_notes", json=NOTE, headers=admin_headers()
        ).status_code == 403


def test_revoked_and_unknown_secret_rejected_on_api(tmp_path):
    """A revoked instance's secret and a wholly unknown token are both 401 on ``/api/*``
    (revocation acts instantly — no caching)."""
    app = create_app(make_settings(tmp_path))
    db_path = str(tmp_path / "curator.db")
    with TestClient(app) as client:
        approve_instance(db_path, "gone", status="revoked")
        assert client.post(
            "/api/page_notes", json=NOTE, headers=instance_headers(secret_for("gone"))
        ).status_code == 401
        assert client.post(
            "/api/page_notes", json=NOTE, headers=instance_headers("deadbeef-never-seen")
        ).status_code == 401


def test_db_error_makes_api_503_not_401(tmp_path):
    """A DB-read failure inside ``require_api_caller`` surfaces as 503 through the real
    endpoint — never 401 (which would leak "unknown") nor a silent pass."""
    app = create_app(make_settings(tmp_path))
    with TestClient(app) as client:
        def _raise(_fn):
            raise sqlite3.OperationalError("simulated DB outage")

        # Patch the live async db.read to fail; a non-admin token reaches it.
        async def _read(fn):
            _raise(fn)

        client.app.state.db.read = _read
        resp = client.post(
            "/api/page_notes", json=NOTE, headers=instance_headers("any-non-admin-token")
        )
        assert resp.status_code == 503
