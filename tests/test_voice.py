"""``/api/voice``: the microphone relayed to a speech recognizer and its words relayed back.
The recognizer is a local ``websockets`` server emitting the event shapes of the GigaAM
container (``services/asr-gigaam``); one mode per scenario."""

import asyncio
import base64
import json
import threading

import pytest
from conftest import (
    ADMIN_TOKEN,
    _recv,
    approve_instance,
    make_settings,
    secret_for,
)
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.asyncio.server import serve

from src.api import voice
from src.app import create_app

AUTH = {"type": "auth", "secret": secret_for("main"), "rate": 24000}
ITEM = "item_0123456789abcdef01234567"


class FakeRecognizer:
    """Speaks like GigaAM: ``session.created`` on connect, ``session.updated``, a delta per
    append, and on commit ``committed`` then the rest of the text and ``completed``.
    ``mode`` bends it: ``error_first``, ``mute`` (never speaks), ``hangs_on_commit``,
    ``closes_on_audio``."""

    def __init__(self, mode="gigaam"):
        self.mode = mode
        self.received: list = []
        self.connections = 0
        self.url = ""
        self._stop = None
        self._loop = None
        self._ready = threading.Event()

    async def _handle(self, ws):
        self.connections += 1
        if self.mode == "mute":
            await ws.wait_closed()
            return
        if self.mode == "error_first":
            await ws.send(json.dumps({"type": "error", "error": {"message": "model is loading"}}))
            return
        await ws.send(json.dumps({"type": "session.created", "session": {"id": "s"}}))
        async for raw in ws:
            event = json.loads(raw)
            self.received.append(event)
            kind = event["type"]
            if kind == "session.update":
                await ws.send(json.dumps({"type": "session.updated", "session": {}}))
            elif kind == "input_audio_buffer.append":
                if self.mode == "closes_on_audio":
                    return
                await ws.send(json.dumps({
                    "type": "conversation.item.input_audio_transcription.delta",
                    "item_id": ITEM, "content_index": 0, "delta": "при"}))
            elif kind == "input_audio_buffer.commit" and self.mode == "gigaam":
                await ws.send(json.dumps({
                    "type": "input_audio_buffer.committed", "item_id": ITEM,
                    "previous_item_id": None}))
                await ws.send(json.dumps({
                    "type": "conversation.item.input_audio_transcription.delta",
                    "item_id": ITEM, "content_index": 0, "delta": "вет"}))
                await ws.send(json.dumps({
                    "type": "conversation.item.input_audio_transcription.completed",
                    "item_id": ITEM, "content_index": 0, "transcript": "привет"}))

    async def _main(self):
        async with serve(self._handle, "127.0.0.1", 0) as server:
            self.url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            self._stop = asyncio.Event()
            self._loop = asyncio.get_running_loop()
            self._ready.set()
            await self._stop.wait()

    def start(self):
        threading.Thread(target=lambda: asyncio.run(self._main()), daemon=True).start()
        assert self._ready.wait(5)
        return self

    def stop(self):
        self._loop.call_soon_threadsafe(self._stop.set)


@pytest.fixture
def recognizer(request):
    fake = FakeRecognizer(getattr(request, "param", "gigaam")).start()
    yield fake
    fake.stop()


@pytest.fixture
def client_for(tmp_path):
    clients = []

    def make(asr_url):
        client = TestClient(create_app(make_settings(tmp_path, asr_url=asr_url)))
        client.__enter__()
        clients.append(client)
        approve_instance(tmp_path / "curator.db", "main")
        return client

    yield make
    for client in clients:
        client.__exit__(None, None, None)


def _until_done(ws):
    """Every message up to and including ``done``; the socket must close right after."""
    seen = []
    while not seen or seen[-1]["type"] != "done":
        seen.append(_recv(ws))
    with pytest.raises(WebSocketDisconnect):
        _recv(ws)
    return seen


def test_audio_goes_to_the_recognizer_and_its_words_come_back(recognizer, client_for):
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        ws.send_bytes(b"\x01\x02" * 8)
        assert _recv(ws) == {"type": "delta", "item": ITEM, "text": "при"}
        ws.send_bytes(b"\x03\x04")
        assert _recv(ws)["type"] == "delta"
        ws.send_json({"type": "stop"})
        assert _until_done(ws) == [
            {"type": "delta", "item": ITEM, "text": "вет"},
            {"type": "completed", "item": ITEM, "text": "привет"},
            {"type": "done"},
        ]
    update, first, second, commit = recognizer.received
    assert update == {"type": "session.update", "session": {"type": "transcription", "audio": {
        "input": {"format": {"type": "audio/pcm", "rate": 24000}, "turn_detection": None}}}}
    assert base64.b64decode(first["audio"]) == b"\x01\x02" * 8
    assert base64.b64decode(second["audio"]) == b"\x03\x04"
    assert (first["type"], commit) == ("input_audio_buffer.append", {"type": "input_audio_buffer.commit"})


@pytest.mark.parametrize("first_message", [
    {**AUTH, "secret": "not-an-instance"},
    {**AUTH, "secret": ADMIN_TOKEN},
    {**AUTH, "secret": "x" * 200},
    {**AUTH, "rate": 7999},
    {**AUTH, "rate": 48001},
    {**AUTH, "rate": True},
    {"type": "hello"},
])
def test_a_bad_auth_is_refused_before_the_recognizer_is_touched(
        recognizer, client_for, first_message):
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(first_message)
        error, done = _until_done(ws)
    assert error["type"] == "error" and done == {"type": "done"}
    assert recognizer.connections == 0


def test_a_silent_client_gets_the_no_audio_error(
        recognizer, client_for, monkeypatch):
    monkeypatch.setattr(voice, "CLIENT_IDLE_S", 0.3)
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        assert _until_done(ws)[0] == {"type": "error", "message": "звук не приходил слишком долго"}


def test_an_oversized_message_ends_the_dictation(recognizer, client_for):
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        ws.send_bytes(b"\0" * (voice.MAX_CLIENT_MESSAGE + 1))
        assert _until_done(ws)[0]["type"] == "error"


def test_an_unreachable_recognizer_is_reported(client_for):
    with client_for("ws://127.0.0.1:9").websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        assert _until_done(ws)[0] == {
            "type": "error", "message": "распознаватель речи недоступен"}


@pytest.mark.parametrize("recognizer", ["mute"], indirect=True)
def test_a_recognizer_that_never_speaks_is_reported(recognizer, client_for, monkeypatch):
    monkeypatch.setattr(voice, "CONNECT_TIMEOUT_S", 0.3)
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        assert _until_done(ws)[0] == {
            "type": "error", "message": "распознаватель речи не ответил"}


@pytest.mark.parametrize("recognizer", ["error_first"], indirect=True)
def test_an_error_event_first_is_passed_on(recognizer, client_for):
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        assert _until_done(ws)[0] == {"type": "error", "message": "model is loading"}


@pytest.mark.parametrize("recognizer", ["closes_on_audio"], indirect=True)
def test_a_recognizer_closing_before_stop_is_reported(recognizer, client_for):
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        ws.send_bytes(b"\x01\x02")
        assert _until_done(ws)[0] == {
            "type": "error", "message": "распознаватель речи закрыл соединение"}


@pytest.mark.parametrize("recognizer", ["hangs_on_commit"], indirect=True)
def test_a_recognizer_that_does_not_finish_after_stop_is_cut(
        recognizer, client_for, monkeypatch):
    monkeypatch.setattr(voice, "FINISH_S", 0.3)
    with client_for(recognizer.url).websocket_connect("/api/voice") as ws:
        ws.send_json(AUTH)
        ws.send_bytes(b"\x01\x02")
        assert _recv(ws)["type"] == "delta"
        ws.send_json({"type": "stop"})
        assert _until_done(ws)[0] == {
            "type": "error", "message": "распознаватель речи не закончил"}
