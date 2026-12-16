"""``/api/voice`` — dictation for page notes: the owner's microphone relayed to a speech
recognizer, its words relayed back while the owner speaks.

Client -> service: the first message is text JSON ``{"type":"auth","secret":<raw instance
secret>,"rate":<sample rate>}`` (an ADMIN_TOKEN is not accepted: dictation belongs to a
browser instance); then binary messages of PCM16 little-endian mono at that rate; then the
text ``{"type":"stop"}`` once the speech has ended. Service -> client, text JSON:
``{"type":"delta","item","text"}``, ``{"type":"completed","item","text"}`` (the whole text
of that item, replacing its deltas), ``{"type":"error","message"}`` and ``{"type":"done"}``,
always last, after which the socket closes.

Service -> recognizer (``ASR_URL``, a server speaking the OpenAI Realtime transcription
protocol): ``session.update`` with the rate and manual commits, one
``input_audio_buffer.append`` (base64) per client audio message, ``input_audio_buffer.commit``
on stop. The recognizer answers ``conversation.item.input_audio_transcription.delta`` /
``.completed``, ``input_audio_buffer.committed``, and ``error`` or
``conversation.item.input_audio_transcription.failed`` on a failure.

Bounds: a client silent for :data:`CLIENT_IDLE_S` before ``stop`` is cut off with an error;
after ``stop`` the recognizer gets :data:`FINISH_S` for its next event, restarted by every
delta, completed and committed (a recognizer catching up on a backlog is not cut). The
dictation ends at the ``completed`` of the item the commit named. This module logs neither
the secret nor the recognizer's address and sends neither to the client; at
``LOG_LEVEL=DEBUG`` uvicorn logs every incoming WebSocket frame, the auth frame included.
"""

from __future__ import annotations

import asyncio
import base64
import json

import websockets
from loguru import logger
from starlette.websockets import WebSocket, WebSocketDisconnect

from src.api.guards import resolve_instance_id

AUTH_TIMEOUT_S = 5.0
CONNECT_TIMEOUT_S = 5.0
CLIENT_IDLE_S = 10.0
FINISH_S = 10.0
MAX_CLIENT_MESSAGE = 1024 * 1024
MIN_RATE, MAX_RATE = 8000, 48000

_DELTA = "conversation.item.input_audio_transcription.delta"
_COMPLETED = "conversation.item.input_audio_transcription.completed"
_FAILED = "conversation.item.input_audio_transcription.failed"


class _Refused(Exception):
    """The dictation cannot start or cannot go on; ``str(exc)`` is what the client reads."""


async def _send(ws: WebSocket, payload: dict) -> bool:
    """Send one JSON message; ``False`` when the client is gone."""
    try:
        await ws.send_json(payload)
    except (WebSocketDisconnect, RuntimeError):
        return False
    return True


async def _finish(ws: WebSocket, message: str | None) -> None:
    """End the dictation: the error if there is one, then ``done``, then close."""
    if message is not None:
        await _send(ws, {"type": "error", "message": message})
    await _send(ws, {"type": "done"})
    try:
        await ws.close()
    except (WebSocketDisconnect, RuntimeError):
        pass


def _payload(msg: dict) -> str | bytes | None:
    """The text or bytes of a received ASGI message; ``None`` for a disconnect. A message
    over the cap is a refusal."""
    if msg["type"] == "websocket.disconnect":
        return None
    data = msg.get("text")
    if data is None:
        data = msg.get("bytes") or b""
    if len(data) > MAX_CLIENT_MESSAGE:
        raise _Refused("сообщение слишком большое")
    return data


async def _authenticate(ws: WebSocket) -> int:
    """Read the ``auth`` message and return the sample rate; raise ``_Refused`` on any
    failure."""
    try:
        msg = await asyncio.wait_for(ws.receive(), AUTH_TIMEOUT_S)
    except asyncio.TimeoutError:
        raise _Refused("расширение не представилось вовремя")
    text = _payload(msg)
    try:
        auth = json.loads(text) if isinstance(text, str) else None
    except ValueError:
        auth = None
    if not isinstance(auth, dict) or auth.get("type") != "auth":
        raise _Refused("первым сообщением должно идти представление расширения")
    secret, rate = auth.get("secret"), auth.get("rate")
    if not isinstance(rate, int) or isinstance(rate, bool) or not MIN_RATE <= rate <= MAX_RATE:
        raise _Refused(f"частота записи должна быть целым числом от {MIN_RATE} до {MAX_RATE}")
    if not isinstance(secret, str) or not secret:
        raise _Refused("нет секрета инстанса")
    try:
        instance_id = await resolve_instance_id(ws.app, secret)
    except Exception:
        # A revocation we cannot check must not become a pass.
        raise _Refused("не удалось проверить секрет инстанса")
    if instance_id is None:
        raise _Refused("секрет не принят — браузер не зарегистрирован в curator")
    return rate


def _failure(event: dict) -> str:
    """The message of an ``error`` / ``...failed`` event."""
    error = event.get("error")
    message = error.get("message") if isinstance(error, dict) else None
    if not isinstance(message, str):
        message = error if isinstance(error, str) else event.get("message")
    return message if isinstance(message, str) else "распознаватель речи сообщил об ошибке"


def _event(raw) -> dict:
    """A recognizer message as an event dict; ``{}`` for anything else."""
    try:
        event = json.loads(raw) if isinstance(raw, str) else None
    except ValueError:
        return {}
    return event if isinstance(event, dict) else {}


async def _open_recognizer(url: str, rate: int):
    """Connect to the recognizer, wait for its first event and configure the session;
    raise ``_Refused`` with what the client is told."""
    asr = None
    try:
        async with asyncio.timeout(CONNECT_TIMEOUT_S):
            asr = await websockets.connect(url, open_timeout=None)
            first = _event(await asr.recv())
    except TimeoutError:
        if asr is not None:
            await asr.close()
        raise _Refused(
            "распознаватель речи не ответил" if asr is not None
            else "распознаватель речи недоступен"
        )
    except websockets.ConnectionClosed:
        raise _Refused("распознаватель речи закрыл соединение")
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning("voice: the recognizer is unreachable ({})", type(exc).__name__)
        raise _Refused("распознаватель речи недоступен")
    if first.get("type") == "error":
        await asr.close()
        raise _Refused(_failure(first))
    try:
        await asr.send(json.dumps({
            "type": "session.update",
            "session": {"type": "transcription", "audio": {"input": {
                "format": {"type": "audio/pcm", "rate": rate},
                # Manual commits: the service ends the audio itself, on ``stop``.
                "turn_detection": None,
            }}},
        }))
    except websockets.ConnectionClosed:
        raise _Refused("распознаватель речи закрыл соединение")
    return asr


async def _relay(ws: WebSocket, asr) -> str | None:
    """Relay until the dictation ends; return the error to tell the client, if any.
    ``_Refused`` means the client is gone or sent an unusable message."""
    loop = asyncio.get_running_loop()
    stopped = False
    committed: str | None = None
    deadline = loop.time() + CLIENT_IDLE_S
    from_client = asyncio.ensure_future(ws.receive())
    from_asr = asyncio.ensure_future(asr.recv())
    try:
        while True:
            done, _ = await asyncio.wait(
                {from_client, from_asr},
                timeout=max(0.0, deadline - loop.time()),
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                return ("распознаватель речи не закончил" if stopped
                        else "звук не приходил слишком долго")

            if from_client in done:
                data = _payload(from_client.result())
                if data is None:
                    raise WebSocketDisconnect()
                if not stopped:
                    deadline = loop.time() + CLIENT_IDLE_S
                    try:
                        if isinstance(data, bytes):
                            await asr.send(json.dumps({
                                "type": "input_audio_buffer.append",
                                "audio": base64.b64encode(data).decode("ascii"),
                            }))
                        elif _event(data).get("type") == "stop":
                            stopped = True
                            deadline = loop.time() + FINISH_S
                            await asr.send(json.dumps({"type": "input_audio_buffer.commit"}))
                    except websockets.ConnectionClosed:
                        return None if stopped else "распознаватель речи закрыл соединение"
                from_client = asyncio.ensure_future(ws.receive())

            if from_asr in done:
                try:
                    event = _event(from_asr.result())
                except websockets.ConnectionClosed:
                    return None if stopped else "распознаватель речи закрыл соединение"
                from_asr = asyncio.ensure_future(asr.recv())
                kind, item = event.get("type"), event.get("item_id")
                if stopped and kind in (_DELTA, _COMPLETED, "input_audio_buffer.committed"):
                    deadline = loop.time() + FINISH_S
                if kind == _DELTA and isinstance(item, str) and isinstance(event.get("delta"), str):
                    sent = await _send(ws, {"type": "delta", "item": item, "text": event["delta"]})
                elif kind == _COMPLETED and isinstance(item, str) and isinstance(event.get("transcript"), str):
                    sent = await _send(
                        ws, {"type": "completed", "item": item, "text": event["transcript"]})
                    if sent and stopped and item == committed:
                        return None
                elif kind == "input_audio_buffer.committed" and isinstance(item, str):
                    committed, sent = item, True
                elif kind in ("error", _FAILED):
                    sent = await _send(ws, {"type": "error", "message": _failure(event)})
                else:
                    sent = True
                if not sent:
                    raise WebSocketDisconnect()
    finally:
        from_client.cancel()
        from_asr.cancel()


async def voice_channel(ws: WebSocket) -> None:
    await ws.accept()
    asr = None
    try:
        rate = await _authenticate(ws)
        asr = await _open_recognizer(ws.app.state.settings.asr_url, rate)
        message = await _relay(ws, asr)
    except _Refused as exc:
        message = str(exc)
    except WebSocketDisconnect:
        # The client is gone: nobody to tell, only the recognizer's socket to close.
        return
    finally:
        if asr is not None:
            await asr.close()
    await _finish(ws, message)
