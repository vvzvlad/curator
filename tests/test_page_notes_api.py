"""POST and DELETE /api/page_notes (§16 item 26): only an instance secret calls them, a
note is filed under that instance and only that instance deletes it, a malformed body is
400."""

import sqlite3

import pytest
from conftest import (
    admin_headers,
    approve_instance,
    instance_headers,
    make_settings,
    secret_for,
)
from starlette.testclient import TestClient

from src.app import create_app

HEADERS = instance_headers(secret_for("main"))
NOTE = {"url": "https://app.test/x", "title": "X", "md": "# Notes\n- fix it", "count": 1}


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(make_settings(tmp_path))) as c:
        approve_instance(tmp_path / "curator.db", "main")
        yield c


def _rows(tmp_path):
    conn = sqlite3.connect(tmp_path / "curator.db")
    try:
        return conn.execute(
            "SELECT id, instance_id, url, title, md, count, created_at, done_at "
            "FROM page_notes ORDER BY id"
        ).fetchall()
    finally:
        conn.close()


def test_only_an_instance_secret_posts_a_note(client):
    assert client.post("/api/page_notes", json=NOTE).status_code == 401
    # ADMIN_TOKEN authenticates but has no instance to file a note under.
    assert client.post("/api/page_notes", json=NOTE, headers=admin_headers()).status_code == 403


def test_page_note_is_stored_under_the_sending_instance(client, tmp_path):
    first = client.post("/api/page_notes", json=NOTE, headers=HEADERS)
    second = client.post("/api/page_notes", json={**NOTE, "count": 3}, headers=HEADERS)
    assert first.status_code == second.status_code == 201
    assert second.json()["id"] == first.json()["id"] + 1
    (row_id, instance_id, url, title, md, count, created_at, done_at), _ = _rows(tmp_path)
    assert (row_id, instance_id, url, title, md, count, done_at) == (
        first.json()["id"], "main", NOTE["url"], "X", NOTE["md"], 1, None)
    assert created_at > 0


def test_page_note_obeys_the_degraded_gate(client, tmp_path):
    client.app.state.degraded = True
    assert client.post("/api/page_notes", json=NOTE, headers=HEADERS).status_code == 503
    assert _rows(tmp_path) == []


@pytest.mark.parametrize("body", [
    "not json",
    [],
    {},
    {**NOTE, "url": ""},
    {**NOTE, "title": 5},
    {**NOTE, "md": None},
    {**NOTE, "count": True},
    {**NOTE, "count": -1},
])
def test_malformed_body_is_400(client, tmp_path, body):
    if isinstance(body, str):
        r = client.post("/api/page_notes", content=body, headers=HEADERS)
    else:
        r = client.post("/api/page_notes", json=body, headers=HEADERS)
    assert r.status_code == 400, r.text
    assert _rows(tmp_path) == []


def _post_note(client, **over):
    return client.post("/api/page_notes", json={**NOTE, **over}, headers=HEADERS).json()["id"]


def test_instance_deletes_its_own_note_open_or_done(client, tmp_path):
    open_id, done_id = _post_note(client), _post_note(client)
    conn = sqlite3.connect(tmp_path / "curator.db")
    conn.execute("UPDATE page_notes SET done_at = 1 WHERE id = ?", (done_id,))
    conn.commit()
    conn.close()
    for note_id in (open_id, done_id):
        r = client.delete(f"/api/page_notes/{note_id}", headers=HEADERS)
        assert r.status_code == 200 and r.json() == {"deleted": True}
    assert _rows(tmp_path) == []
    assert client.delete(f"/api/page_notes/{open_id}", headers=HEADERS).status_code == 404


def test_another_instances_note_is_a_404_and_stays(client, tmp_path):
    approve_instance(tmp_path / "curator.db", "other")
    note_id = _post_note(client)
    r = client.delete(f"/api/page_notes/{note_id}", headers=instance_headers(secret_for("other")))
    assert r.status_code == 404
    assert len(_rows(tmp_path)) == 1


def test_delete_needs_an_instance_secret_and_obeys_the_degraded_gate(client, tmp_path):
    note_id = _post_note(client)
    url = f"/api/page_notes/{note_id}"
    assert client.delete(url).status_code == 401
    assert client.delete(url, headers=admin_headers()).status_code == 403
    client.app.state.degraded = True
    assert client.delete(url, headers=HEADERS).status_code == 503
    assert len(_rows(tmp_path)) == 1
