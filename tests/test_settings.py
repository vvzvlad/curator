import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from src.settings import EXT_WAIT_MAX_TIMEOUT_MS, Settings


def _base_env(monkeypatch):
    """Set the required token so only the field under test is unset."""
    monkeypatch.setenv("ADMIN_TOKEN", "admin-secret")


def test_loads_defaults_from_section4(monkeypatch):
    _base_env(monkeypatch)
    s = Settings(_env_file=None)
    # Required token comes through.
    assert s.admin_token == "admin-secret"
    # §4 tunable defaults.
    assert s.heartbeat_ms == 15000
    assert s.cmd_timeout_ms == 20000
    assert s.execute_js_max_timeout_ms == 30000
    assert s.snapshot_timeout_ms == 10000
    assert s.state_fresh_ms == 3000
    assert s.js_audit_retention_days == 730
    assert s.protocol_version == 1
    # Infra defaults.
    assert s.log_level == "INFO"
    assert s.db_path == "data/curator.db"
    assert s.host == "0.0.0.0"
    assert s.port == 8000


def test_shared_ext_secret_field_is_gone(monkeypatch):
    # There is no shared /ext token (§13). Settings must carry
    # no such field — /ext and /api/* authenticate by a per-instance secretHash and
    # ADMIN_TOKEN, never a config token. Redden: re-add the field.
    #
    # The field name is spelled INDIRECTLY on purpose: `grep -rn` for the literal must find
    # nothing in the repo, and this test must not itself reintroduce it.
    removed_field = "ext" + "_token"
    _base_env(monkeypatch)
    s = Settings(_env_file=None)
    assert not hasattr(s, removed_field)
    assert removed_field not in Settings.model_fields


def test_env_overrides_tunables(monkeypatch):
    _base_env(monkeypatch)
    monkeypatch.setenv("HEARTBEAT_MS", "30000")
    monkeypatch.setenv("STATE_FRESH_MS", "5000")
    s = Settings(_env_file=None)
    assert s.heartbeat_ms == 30000
    assert s.state_fresh_ms == 5000


# --- ADMIN_TOKEN (§13): required, blank-rejected ------------------------------
def test_admin_token_loads(monkeypatch):
    _base_env(monkeypatch)
    assert Settings(_env_file=None).admin_token == "admin-secret"


def test_missing_admin_token_fails(monkeypatch):
    monkeypatch.delenv("ADMIN_TOKEN", raising=False)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_empty_admin_token_fails(monkeypatch):
    _base_env(monkeypatch)
    monkeypatch.setenv("ADMIN_TOKEN", "")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_blank_admin_token_fails(monkeypatch):
    # A whitespace-only token is just as unusable as an empty one.
    _base_env(monkeypatch)
    monkeypatch.setenv("ADMIN_TOKEN", "   ")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


@pytest.mark.parametrize("value", [None, "", "   ", "http://asr:8000", "hqc-asr:8000"])
def test_asr_url_is_required_and_a_websocket_address(monkeypatch, value):
    # Missing, empty, blank or not a ws:// / wss:// address all fail at startup and name
    # the variable.
    _base_env(monkeypatch)
    if value is None:
        monkeypatch.delenv("ASR_URL", raising=False)
    else:
        monkeypatch.setenv("ASR_URL", value)
    with pytest.raises(ValidationError) as ei:
        Settings(_env_file=None)
    assert any(err["loc"] == ("asr_url",) for err in ei.value.errors())


def test_enroll_window_min_default_and_override(monkeypatch):
    _base_env(monkeypatch)
    assert Settings(_env_file=None).enroll_window_min == 10
    monkeypatch.setenv("ENROLL_WINDOW_MIN", "25")
    assert Settings(_env_file=None).enroll_window_min == 25


# --- build identity: stamped by the image build, honest when it is not -------
def test_build_revision_comes_from_the_build_and_defaults_to_unknown(monkeypatch):
    """BUILD_REVISION is baked by the Dockerfile (`ARG` -> `ENV`, fed by CI from
    `github.sha`); unset, it must be the word "unknown" and must NOT stop the service.

    The two halves are the whole contract. Unset has to keep working — a local `make run`
    has no sha to bake, and a build identity is not worth refusing to start over (unlike
    the tokens, where a missing value is a security hole). Set has to come through
    verbatim — a revision that is mangled is worse than none, because it is believed.
    """
    _base_env(monkeypatch)
    monkeypatch.delenv("BUILD_REVISION", raising=False)
    assert Settings(_env_file=None).build_revision == "unknown"

    monkeypatch.setenv("BUILD_REVISION", "0f2c9a1b3d4e5f60718293a4b5c6d7e8f9012345")
    assert (
        Settings(_env_file=None).build_revision
        == "0f2c9a1b3d4e5f60718293a4b5c6d7e8f9012345"
    )


@pytest.mark.parametrize("value", ["", "   ", "\t\n"])
def test_blank_build_revision_reads_as_unknown_not_as_an_empty_string(monkeypatch, value):
    """A build that declared the ARG but received no value yields `ENV BUILD_REVISION=`.

    That must normalize to the same "unknown" an unset variable gives: `"revision": ""` on
    /healthz reads as a broken endpoint, and a reader who cannot tell "no revision" from
    "the endpoint is buggy" is back to guessing — which is the failure this field exists to
    end. Not a startup failure either: the blank case is a build-pipeline slip, and
    refusing to start would turn a missing label into an outage.
    """
    _base_env(monkeypatch)
    monkeypatch.setenv("BUILD_REVISION", value)
    assert Settings(_env_file=None).build_revision == "unknown"


# --- enrollment knobs: bounds, not silent subsystem switches -----------------
@pytest.mark.parametrize(
    "var,value,why",
    [
        # 0 refuses every /ext handshake BEFORE accept(): the whole fleet drops out.
        ("ENROLL_PREAUTH_MAX", "0", "kills /ext"),
        ("ENROLL_PREAUTH_MAX", "-1", "kills /ext"),
        # 0 arms an already-closed window (arm_enroll_window silently floors it to 1).
        ("ENROLL_WINDOW_MIN", "0", "window is closed on arrival"),
        # Above the clamp the configured value is silently reduced at arm time, so the
        # config says one thing and the service does another.
        ("ENROLL_WINDOW_MIN", "525600", "silently clamped"),
        # 0 invalidates every session the moment it is minted.
        ("ADMIN_SESSION_TTL_MIN", "0", "no session can ever be valid"),
    ],
)
def test_out_of_range_enrollment_knobs_fail_at_startup(monkeypatch, var, value, why):
    """Each of these values SILENTLY disables a subsystem rather than erring.

    Project convention (AGENTS.md): a misconfigured value fails at startup instead of
    producing a service that looks healthy and does nothing; here a typo would give a
    running curator with /ext shut or a window closed on arrival. Fails if a bound is
    dropped: the Settings object builds and the process starts.
    """
    _base_env(monkeypatch)
    monkeypatch.setenv(var, value)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_enroll_window_max_is_the_arming_clamp(monkeypatch):
    # The upper bound on ENROLL_WINDOW_MIN must BE the clamp arm_enroll_window applies —
    # one number, imported, not two that drift. Redden: change either side alone.
    from src.curator.enroll import ENROLL_WINDOW_MAX_MIN

    assert Settings.model_fields["enroll_window_min"].metadata
    _base_env(monkeypatch)
    monkeypatch.setenv("ENROLL_WINDOW_MIN", str(ENROLL_WINDOW_MAX_MIN))
    assert Settings(_env_file=None).enroll_window_min == ENROLL_WINDOW_MAX_MIN
    monkeypatch.setenv("ENROLL_WINDOW_MIN", str(ENROLL_WINDOW_MAX_MIN + 1))
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_the_retired_enrollment_knobs_are_gone_and_a_leftover_value_is_harmless(monkeypatch):
    """ENROLL_MAX_PENDING / ENROLL_REQUEST_TTL_MIN do not exist, and a `.env` that
    still sets them must not stop the service.

    Enrolment is one step (§6), so there is no pending-request table for them to bound.
    Deployed `.env` files may still carry both variables, and `extra="ignore"` keeps that
    from failing startup. Fails if the fields are re-added (the attribute check) or if the
    model is switched to `extra="forbid"` (the leftover env fails).
    """
    _base_env(monkeypatch)
    monkeypatch.setenv("ENROLL_MAX_PENDING", "64")
    monkeypatch.setenv("ENROLL_REQUEST_TTL_MIN", "60")
    settings = Settings(_env_file=None)
    assert not hasattr(settings, "enroll_max_pending")
    assert not hasattr(settings, "enroll_request_ttl_min")
    # A nonsense leftover is equally harmless: it is not a knob at all.
    monkeypatch.setenv("ENROLL_REQUEST_TTL_MIN", "0")
    assert Settings(_env_file=None).enroll_window_min == 10


def test_execute_js_max_timeout_is_configurable_and_refuses_a_useless_value(monkeypatch):
    """The ceiling a caller-named per-command budget is clamped to.

    It exists because ONE global CMD_TIMEOUT_MS cannot serve both an ordinary command and
    a verb that waits by definition: raising the global would hand every command a
    30-second wedge budget, which is how one hung tab wedges a caller.

    0 / negative is a startup failure rather than a silent floor: it would make every
    async execute_js and every wait_for fail instantly, i.e. config that quietly disables
    the feature it names.
    """
    _base_env(monkeypatch)
    monkeypatch.setenv("EXECUTE_JS_MAX_TIMEOUT_MS", "45000")
    assert Settings(_env_file=None).execute_js_max_timeout_ms == 45000
    for bad in ("0", "-1"):
        monkeypatch.setenv("EXECUTE_JS_MAX_TIMEOUT_MS", bad)
        with pytest.raises(ValidationError):
            Settings(_env_file=None)
    monkeypatch.setenv("EXECUTE_JS_MAX_TIMEOUT_MS", "not-a-number")
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_execute_js_max_timeout_cannot_exceed_what_the_extension_will_honour(monkeypatch):
    """A budget the browser will not honour is refused at STARTUP, never silently reduced.

    The extension clamps every polling verb at its own WAIT_MAX_TIMEOUT_MS (60 s: a worker
    parked in a poll loop is a worker not running its tick). Without the upper bound, an
    operator writing 120000 would be told 120000 by every message and handed 60 s — config
    that means something other than it says, which is the failure mode AGENTS.md answers
    with "missing/😖 ENV -> fail at startup".
    """
    _base_env(monkeypatch)
    monkeypatch.setenv("EXECUTE_JS_MAX_TIMEOUT_MS", str(EXT_WAIT_MAX_TIMEOUT_MS))
    assert Settings(_env_file=None).execute_js_max_timeout_ms == EXT_WAIT_MAX_TIMEOUT_MS
    monkeypatch.setenv("EXECUTE_JS_MAX_TIMEOUT_MS", str(EXT_WAIT_MAX_TIMEOUT_MS + 1))
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_the_extension_wait_ceiling_mirror_is_real():
    """``EXT_WAIT_MAX_TIMEOUT_MS`` equals ``WAIT_MAX_TIMEOUT_MS`` in constants.js.

    Duplicated by construction — the other side is JavaScript in a browser and there is no
    shared artifact to import — so the promise is only worth what a test makes of it. Same
    predicament, and same remedy, as the CMD_*/ERR_* wire strings in test_ext_protocol.py:
    parse the JS. Lower the extension's ceiling alone and the service would keep accepting
    budgets it silently cannot deliver.
    """
    constants_js = (
        Path(__file__).resolve().parent.parent / "extension" / "src" / "constants.js"
    ).read_text(encoding="utf-8")
    m = re.search(r"^export const WAIT_MAX_TIMEOUT_MS\s*=\s*(\d+);", constants_js, re.MULTILINE)
    assert m, "WAIT_MAX_TIMEOUT_MS not found in constants.js (moved or reformatted?)"
    assert int(m.group(1)) == EXT_WAIT_MAX_TIMEOUT_MS
