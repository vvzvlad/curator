"""Application configuration — the single source of truth for every ENV knob.

Every value comes from the environment (or `.env`); nothing is hardcoded. Non-secret
tunables carry the §4 defaults, the DB path carries a dev-friendly default under data/,
and ADMIN_TOKEN and ASR_URL are REQUIRED with no default and reject an empty/blank
string as well as a missing variable (§4: "обязателен, пустой = отказ старта").
"""

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from src.config_errors import load_settings_or_exit
# The armed-window ceiling lives with the arming code (src.curator.enroll, which imports
# only sqlite3 + src.db.settings_store — no cycle back here). Imported rather than copied
# so ENROLL_WINDOW_MIN's bound and the clamp arm_enroll_window applies can never drift:
# a value above the clamp would be silently reduced at arm time, i.e. config that lies.
from src.curator.enroll import ENROLL_WINDOW_MAX_MIN

# What ``build_revision`` says when the image was built without a revision (a local
# `make run`, a hand-rolled `docker build` with no `--build-arg`). A word, never an empty
# string: "unknown" is an answer ("this build cannot tell you"), "" reads as a bug in
# whoever printed it.
UNKNOWN_REVISION = "unknown"

# MIRROR of ``WAIT_MAX_TIMEOUT_MS`` in extension/src/constants.js — the extension's own
# ceiling on a polling verb, past which it clamps whatever the service sent. It is
# DUPLICATED because the other side is JavaScript loaded into a browser and there is no
# shared artifact to import (the same predicament as the CMD_*/ERR_* wire strings); the
# mirror is turned into a fact by ``tests/test_settings.py``, which parses constants.js.
#
# It bounds EXECUTE_JS_MAX_TIMEOUT_MS below, so an operator can never configure a budget
# the browser will not honour.
EXT_WAIT_MAX_TIMEOUT_MS = 60000


class Settings(BaseSettings):
    # --- Required tokens: no default; missing OR empty/blank fails at startup ---
    # ADMIN_TOKEN opens /admin (the enrollment console, §13), /api/* (as the
    # human/agent caller) and /mcp; /ext and /api/* also accept a per-instance SECRET
    # under enrollment (§13 — no shared token anymore). That secret is credential model
    # OPTION A: the client generates it, sends the RAW value over TLS on every hello /
    # /api Bearer, and the SERVER hashes it on receipt (``queries.sha256_hex``) — only the
    # sha256 is ever stored, so a DB-only leak yields hashes, not usable credentials. It is
    # NOT the rejected option B ("the client sends a secretHash"), under which the stored
    # value would itself be the bearer credential and a DB leak would hand over the fleet.
    admin_token: str = Field(min_length=1)
    # The speech recognizer /api/voice relays the owner's microphone to (a GigaAM
    # container speaking the OpenAI Realtime transcription protocol). No default address,
    # like every self-hosted service: a missing one would surface only at the first
    # dictation.
    asr_url: str = Field(min_length=1)

    # --- §4 tunables (non-secret): defaults are the architecture's numbers -------
    heartbeat_ms: int = 15000
    cmd_timeout_ms: int = 20000
    # The CEILING on a caller-supplied per-command budget, for the verbs that legitimately
    # need longer than CMD_TIMEOUT_MS: an async execute_js awaiting a fetch, and the
    # polling verbs (wait_for, navigate_tab's waitUntil) which are ALL wait by definition.
    # A single global CMD_TIMEOUT_MS cannot serve both — raising it would give every
    # ordinary command a 30-second wedge budget, which is how one hung tab wedges a caller.
    # So the caller names its own timeout and this clamps it; a caller that names nothing
    # keeps CMD_TIMEOUT_MS exactly as before. ge=1 because 0/negative would make every such
    # call fail instantly, i.e. config that silently disables the feature.
    #
    # le=EXT_WAIT_MAX_TIMEOUT_MS because the EXTENSION clamps at 60 s of its own accord
    # (constants.js WAIT_MAX_TIMEOUT_MS — a worker parked in a poll loop is not running its
    # tick). Without this bound an operator writing 120000 would be told 120000 by every
    # message and silently handed 60 s: config that means something other than it says.
    # Failing at STARTUP, per AGENTS.md, is the loud version of the same refusal.
    execute_js_max_timeout_ms: int = Field(default=30000, ge=1, le=EXT_WAIT_MAX_TIMEOUT_MS)
    snapshot_timeout_ms: int = 10000
    state_fresh_ms: int = 3000
    js_audit_retention_days: int = 730
    protocol_version: int = 1
    # Enrollment window length (§13). A per-open window during which an operator can
    # approve pending enroll requests; compared against "now" AT READ TIME (no timer),
    # so a restart neither silently closes nor leaves-open-forever an armed window.
    # Bounded, like every enrollment knob below: 0/negative would arm an already-closed
    # window (arm_enroll_window silently floors it to 1) and a value above the clamp would
    # be silently reduced — both are config that does not mean what it says.
    enroll_window_min: int = Field(default=10, ge=1, le=ENROLL_WINDOW_MAX_MIN)
    # Lifetime of an /admin HTML-console browser SESSION (§13). The login cookie is a
    # signed expiry (never the ADMIN_TOKEN); this is the lifetime written into it, checked
    # SERVER-side (the cookie Max-Age is only a browser hint), and a rotated ADMIN_TOKEN
    # invalidates every session immediately regardless of this.
    # 365 days. The cookie is signed and stateless, so it survives restarts. NOT infinite
    # on purpose: a stateless cookie has no server-side revoke, so its lifetime is the
    # only thing that eventually retires a copy someone walked off with. Rotating
    # ADMIN_TOKEN kills every cookie immediately and is the real revoke.
    admin_session_ttl_min: int = Field(default=525_600, ge=1)
    # Ceiling on simultaneously-open /ext sockets that have been accepted but have not
    # yet completed a hello/enroll (§2). Refused BEFORE accept() (a handshake rejection,
    # no TLS session), so a flood of opened-but-silent sockets cannot exhaust memory or
    # TLS sessions. A live authenticated connection releases its slot on a successful
    # hello, so this bounds only the pre-auth window, not the connected fleet.
    # ge=1: 0 refuses EVERY /ext handshake before accept() — the whole fleet drops out
    # with nothing to show for it but refused handshakes.
    enroll_preauth_max: int = Field(default=128, ge=1)

    # --- Non-secret infra defaults ----------------------------------------------
    log_level: str = "INFO"
    db_path: str = "data/curator.db"  # all mutable state lives under data/
    host: str = "0.0.0.0"
    port: int = 8000

    # --- Build identity (NOT a knob) --------------------------------------------
    # WHICH REVISION IS RUNNING. The image auto-updates, so "the button does not work" can
    # mean broken code or code that is still the old one. This field tells them apart; it
    # is reported by /healthz (public, no token) and printed in the /admin console.
    #
    # It is set ONCE, BY THE IMAGE BUILD: `Dockerfile` declares `ARG BUILD_REVISION` and
    # bakes it into an `ENV`, CI passes `--build-arg BUILD_REVISION=<sha>`.
    # It cannot be computed at runtime — the container has no git and no repository — and
    # deriving it from the working tree would describe the CHECKOUT, not the deployed
    # image, i.e. it would lie exactly when it matters.
    #
    # DO NOT set BUILD_REVISION in `.env` or in docker-compose. It is read from the
    # environment only because that is how the Dockerfile bakes it in; an operator-supplied
    # value makes the service claim a revision it is not running, which is worse than
    # having none at all.
    #
    # No default/no-start rule here (unlike the tokens): a local `make run` has no sha to
    # bake and must still start, so the default is the honest :data:`UNKNOWN_REVISION`.
    build_revision: str = UNKNOWN_REVISION

    @field_validator("build_revision")
    @classmethod
    def _blank_revision_is_unknown(cls, v: str) -> str:
        # A build that declared the ARG but got no value produces `ENV BUILD_REVISION=`,
        # i.e. an empty string — which would surface as `"revision": ""` and read as a bug
        # in the endpoint rather than as "this build has no revision". Normalize it (and a
        # whitespace-only value) to the same word an unset variable gives.
        return v.strip() or UNKNOWN_REVISION

    @field_validator("admin_token", "asr_url")
    @classmethod
    def _reject_blank_token(cls, v: str) -> str:
        # Field(min_length=1) already rejects a missing var and the empty string,
        # but a whitespace-only value ("   ") would slip through — reject it too so
        # a blank token can never silently become a live credential.
        if v is None or not v.strip():
            raise ValueError("must not be empty or blank")
        return v

    @field_validator("asr_url")
    @classmethod
    def _asr_url_is_a_websocket_url(cls, v: str) -> str:
        if not v.startswith(("ws://", "wss://")):
            raise ValueError("must start with ws:// or wss://")
        return v

    # A variable this class does not declare is never read, from the environment or from
    # `.env`: a leftover value for a knob that no longer exists is ignored, not a failure.
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")


# Build settings with clear startup errors: a missing/invalid variable prints a
# readable message naming the env var and exits, instead of a raw pydantic
# traceback. The same helper is reused by any other entrypoint (e.g. an MCP server).
settings = load_settings_or_exit(Settings)
