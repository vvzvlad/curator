"""Wire an MCP server (streamable HTTP) into the EXISTING Starlette app (§11).

THE mount trap (§11), and exactly how this module avoids each half:

1. ``streamable_http_app()`` creates the ``session_manager`` LAZILY. Accessing
   ``mcp.session_manager`` before that call raises ``RuntimeError: Session manager
   can only be accessed after calling streamable_http_app()``. So :func:`build_mcp`
   calls it ONCE, at app-construction time, BEFORE the lifespan runs.
2. A mounted sub-app's lifespan is NOT run by Starlette, so the session manager's
   task group is never created -> ``RuntimeError: Task group is not initialized``
   on the first request. Fixed by entering ``mcp.session_manager.run()`` in the
   HOST app's lifespan (see :func:`src.app.create_app`). ``stateless_http=True`` does
   NOT fix this (the check precedes the branch).
3. ``streamable_http_app()`` already registers ``/mcp`` internally, so mounting that
   app under ``/mcp`` DOUBLES the path (``/mcp/mcp``). We do NOT mount the returned
   app: we take its ASGI handler (``StreamableHTTPASGIApp`` over the session manager)
   and expose it as a single ``Route('/mcp', …)`` on the host — the path is exactly
   ``/mcp``. A ``Route`` (not a ``Mount``) also avoids the trailing-slash 307 a Mount
   would add; the SDK follows redirects anyway, but an exact route is cleaner.

``mcp.run(transport="streamable-http")`` is unusable — it starts its own uvicorn and
takes the port; the service needs ``/ext``, ``/api/*``, ``/healthz``, ``/metrics`` on
the same port. The SDK version is NOT pinned (the client hardcodes
``follow_redirects=True``, so the Mount 307 is harmless).

Auth: ``/mcp`` sits behind the ``ADMIN_TOKEN`` Bearer (§4: the agent equals
the human — both authenticate with ADMIN_TOKEN, which opens ``/mcp`` and ``/admin/*``).
The check runs in the ASGI wrapper before the request reaches the session
manager. DNS-rebinding Host/Origin validation is DISABLED: the endpoint is
Bearer-gated and reached server-to-server (no browser origin), behind Traefik — the
protection guards browser-driven localhost servers, which this is not, and enabling
it would couple the service to its deployment hostname.
"""

from __future__ import annotations

import contextvars
import secrets

from mcp.server import MCPServer
from mcp.server.streamable_http_manager import StreamableHTTPASGIApp
from mcp.server.transport_security import TransportSecuritySettings
from starlette.exceptions import HTTPException
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from src.api.auth_metrics import auth_rejections
from src.mcpiface import tools

# The streamable-HTTP session id of the CURRENT request, set by the ASGI wrapper
# from the ``Mcp-Session-Id`` header. execute_js records it as ``auth_ctx`` so the
# js_audit trace names the MCP SESSION, not a token id (§12).
_mcp_session: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "mcp_session", default=None
)


def current_mcp_session() -> str | None:
    """The MCP session id bound to the in-flight request (or None before initialize)."""
    return _mcp_session.get()


# The text the server hands every client at initialize. It carries the habits agents
# kept having to re-learn per session; every tool and parameter it names must exist
# (pinned by tests/test_mcp_mount.py).
INSTRUCTIONS = (
    "curator drives the user's OWN browsers: several Brave instances, each a separate "
    "profile with its real cookies and logins, reached through an extension. Use it "
    "instead of chrome-devtools for any site behind a captcha, a login or an anti-bot "
    "wall — chrome-devtools is an isolated browser with no session and meets the wall.\n\n"
    "Never call list_tabs bare: the unfiltered list of every tab in every instance "
    "overflows the context. It has no field projection, only filters — pass "
    "`url_contains` (case-insensitive url substring; default to the site's host, e.g. "
    "`url_contains=\"avito.ru\"`) and `instance` when you know it. For an overview of the "
    "fleet use list_windows (per-window tab counts) or list_instances.\n\n"
    "A background tab is not a live page. A DISCARDED one answers `tab_discarded` to "
    "get_text, execute_js and the other injecting verbs: call wake_tab, then retry — it "
    "ALWAYS reloads, so never call it on a live tab whose page state you need. A HIDDEN one "
    "throttles timers and reports `visibilityState: hidden`, so lazy feeds, virtualized "
    "lists and widgets that wait for focus do not render or react: call "
    "`set_focus_emulation(enabled=true)` before reading or driving it (the screen stays with "
    "the user; needs the JS & Debugger checkbox) and `enabled=false` when done — while it is "
    "on, the browser shows the \"is being debugged\" bar and the debugger is detectable by "
    "anti-bot scripts. Code that outlives one call goes through start_js + poll_job, not a "
    "long execute_js.\n\n"
    "The first HTTP 403 or 429, captcha or \"access restricted\" page means STOP and tell "
    "the user. No retries, no switching to another instance, tab or address to get around "
    "it.\n\n"
    "Hundreds of calls against one site on the user's account only after the user said yes "
    "to your estimate of the volume. A paid generator: one sample first, show it, then ask.\n\n"
    "Notes the owner leaves on web pages with the Tack toolbar arrive through "
    "list_page_notes: apply them, then close them with mark_page_notes_done.\n\n"
    "Avito (messenger, orders, listings search): the reference is docs/avito.md in the "
    "tabscurator repo, "
    "https://gitea.vvzvlad.xyz/projects/tabscurator/src/branch/develop/docs/avito.md — a "
    "worked example of driving a logged-in site."
)


# --- the MCP server + its tools ---------------------------------------------
def build_mcp(app_ref) -> MCPServer:
    """Build the MCPServer and register every §11 tool.

    ``app_ref`` is a holder whose ``.app`` is set to the host Starlette app once it
    exists; the tool wrappers read ``app_ref.app.state`` at CALL time (by which point
    the lifespan has populated ``db`` / ``ext_registry`` / ``settings``). The handler
    bodies live in :mod:`src.mcpiface.tools` and are unit-tested directly.
    """
    mcp = MCPServer("tabscurator", instructions=INSTRUCTIONS)

    def _host():
        return app_ref.app

    async def _guarded(coro):
        """Run a handler coroutine; turn a ``ToolError`` into a structured result the
        agent can read (a refusal or a preview is data, not a transport failure)."""
        # §12 parity with /api/*: a degraded schema (a failed migration) is not trusted
        # for reads OR writes — every /api/* endpoint returns 503 via require_operational,
        # the curator driver does not start, and the MCP layer must refuse too so an
        # agent cannot mutate against an unverified schema or grab the lease.
        host = app_ref.app
        if host is not None and getattr(host.state, "degraded", False):
            coro.close()  # the handler body never ran; don't leave it un-awaited
            return {"ok": False, "error": "degraded",
                    "message": "service is in degraded mode (§12); mutations and reads refused"}
        try:
            return await coro
        except tools.ToolError as exc:
            return {"ok": False, "error": exc.code, "message": exc.message, **exc.payload}
        except HTTPException as exc:
            # A reused /api helper (e.g. list_actions' filter parser) may raise 422 —
            # surface it as structured data, not a transport failure.
            return {"ok": False, "error": f"http_{exc.status_code}", "message": exc.detail}

    # --- reads ---------------------------------------------------------------
    @mcp.tool()
    async def list_instances() -> dict:
        """List instances with a per-instance freshness envelope, stopped_at and
        pending_plan (§11). Awaits a fresh snapshot per instance before answering.
        ``execute_js_max_timeout_ms`` is the ceiling every verb's ``timeout_ms`` is clamped to."""
        return await _guarded(tools.list_instances(_host()))

    @mcp.tool()
    async def list_tabs(
        instance: str | None = None, window_id: int | None = None,
        url_contains: str | None = None,
    ) -> dict:
        """List mirrored tabs plus a per-instance freshness envelope
        (snapshot_at/fresh/reason/session_id). Awaits a fresh snapshot before answering
        (§11/§6).

        Optional, intersecting filters: ``instance`` (exact), ``window_id`` (exact),
        ``url_contains`` (case-insensitive substring of the url). ``window_id`` alone
        filters across instances but is ambiguous — the key is (instance_id, window_id) —
        so pass ``instance`` alongside it to name one window.

        Each tab carries ``dup_group``: the normalized address (origin+path) shared by
        more than one tab in the POST-FILTER output, else null. It is a HINT, not a
        prediction of the curator's collapse — the curator dedups by the FULL url string
        and only OUTSIDE main (main is a sink without dedup). ``fav_icon_url`` is not
        returned."""
        return await _guarded(tools.list_tabs(
            _host(), instance=instance, window_id=window_id, url_contains=url_contains,
        ))

    @mcp.tool()
    async def list_windows() -> dict:
        """List a per-window summary (instance_id, window_id, type, state, tab_count,
        focused) plus the same per-instance freshness envelope as list_tabs (§11/§6).
        A compact per-window view, not the per-tab list."""
        return await _guarded(tools.list_windows(_host()))

    @mcp.tool()
    async def get_rules() -> dict:
        """List the curation rules (§8)."""
        return await _guarded(tools.get_rules(_host()))

    @mcp.tool()
    async def list_actions(
        kind: str | None = None, pass_id: str | None = None,
        instance: str | None = None, url: str | None = None, since: int | None = None,
        deferred: bool | None = None, limit: int | None = None, offset: int | None = None,
    ) -> dict:
        """List archive actions with the same filters as GET /api/actions (§10)."""
        return await _guarded(tools.list_actions(
            _host(), kind=kind, pass_id=pass_id, instance=instance, url=url,
            since=since, deferred=deferred, limit=limit, offset=offset,
        ))

    # --- rule writes (confirm_impact gate) -----------------------------------
    @mcp.tool()
    async def upsert_rule(rule: dict, confirm_impact: bool = False) -> dict:
        """Create/update a rule; momentous changes require confirm_impact=True (§8)."""
        return await _guarded(tools.upsert_rule(_host(), rule=rule, confirm_impact=confirm_impact))

    @mcp.tool()
    async def delete_rule(rule_id: int, confirm_impact: bool = False) -> dict:
        """Delete a rule; always requires confirm_impact=True after the preview (§8)."""
        return await _guarded(tools.delete_rule(_host(), rule_id=rule_id, confirm_impact=confirm_impact))

    @mcp.tool()
    async def reset_singleton(rule_id: int) -> dict:
        """Return a rule's canonical_url reset target (§8/§10)."""
        return await _guarded(tools.reset_singleton(_host(), rule_id=rule_id))

    # --- commands (initiator='mcp' + auth_ctx = MCP session) -----------------
    # "Session epoch": every mutating verb that targets an instance accepts an
    # optional ``expected_session`` — the ``session_id`` the agent just read off
    # list_instances/list_tabs. It is STAMPED into the command frame so the extension
    # refuses (``stale_session``) if the browser has restarted since; omit it to run
    # unprotected (fail-open by design).
    @mcp.tool()
    async def open_tab(instance: str, url: str, pinned: bool = False, active: bool = False,
                       window_id: int | None = None, lease_ttl_s: int | None = None,
                       expected_session: str | None = None) -> dict:
        """Open a tab in an instance (§6).

        ``window_id`` optionally names the destination window: omit it and the
        extension auto-selects the §9 window; give it and the tab is
        opened in THAT window, refused with ``no_window`` if it is not a normal,
        non-fullscreen window or has vanished. A server-side cross-check turns an OLD
        extension that ignores the key (dropping the tab in its own window) into the same
        loud ``no_window``.

        ``lease_ttl_s`` protects the opened url from the curator pass for that many seconds
        (an ``exemptions`` row — the "owned by the agent" lease). Clamped to the shared
        30-day ceiling; there is no "forever". A lease that could not be written is
        reported as ``lease: {ok:false, error}`` — the tab is open either way, so do NOT
        retry the open on that.

        The lease protects an ADDRESS, not a tab: it is written for the url you asked for
        and matched against the tab's live url. A REDIRECT therefore drops it —
        ``https://shop/checkout`` landing on ``/checkout/step-1`` leaves a row that matches
        nothing, even though ``lease: {ok:true}`` says the write succeeded. After any
        navigation you did not ask for, read the live url and re-arm with
        ``set_exemption``.

        ASKING FOR A LEASE ALSO CHANGES HOW AN UNKNOWN ``instance`` FAILS. With
        ``lease_ttl_s`` the instance is a lease ARGUMENT, judged exactly as ``set_exemption``
        judges it: an unknown one is a hard ``invalid_request`` BEFORE the tab is opened,
        nothing sent. WITHOUT it the same call reaches the socket and comes back
        ``no_connection`` instead. One door, two codes, decided by whether a lease was asked
        for — expected, and worth knowing before you read the code as a different fault.
        """
        return await _guarded(tools.open_tab(
            _host(), instance=instance, url=url, pinned=pinned, active=active,
            window_id=window_id, lease_ttl_s=lease_ttl_s, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def navigate_tab(instance: str, tab_id: int, url: str,
                           wait_until: str | None = None, selector: str | None = None,
                           timeout_ms: int | None = None,
                           expected_session: str | None = None) -> dict:
        """Point a tab at an http/https url (§6), optionally waiting for the page.

        ``wait_until`` defaults to ``'none'`` (return as soon as the navigation is issued,
        answering ``{ok, result}``). ``'load'`` waits for
        the tab to report ``complete``; ``'selector'`` waits for ``selector`` to match.
        BOTH wait for the navigation to COMMIT first, so neither ordinarily reports about
        the page the tab is leaving. THREE CASES ESCAPE THAT and can answer about the OLD
        document: navigating to the address the tab is ALREADY on (the reload is
        indistinguishable from the document it replaces); a navigation that never changes
        the document at all (a 204, a ``Content-Disposition: attachment`` download, a
        cancelled load); and a navigation that has produced NO observable trace by the third
        poll (~750 ms), where a bounded grace opens the gate rather than burn your whole
        deadline on a page that may already be loaded. The third one does NOT require the
        addresses to match: it can answer about the old document even when you asked for a
        different address. That is the deliberate trade — a rare wrong document instead of a
        certain wrong answer at the deadline — and the reason ``matched: true`` is worth
        confirming with ``list_tabs`` when it comes back suspiciously fast. A tab that was
        ALREADY loading when you called is deliberately NOT a fourth: for it a
        loading→complete round is the OLD document finishing, so neither that signal nor the
        grace is granted, and a navigation it cannot recognise any other way answers
        ``matched: false`` at the deadline instead of confidently about the page it was
        leaving.

        ``timeout_ms`` bounds the wait and is clamped to EXECUTE_JS_MAX_TIMEOUT_MS. It also
        removes that grace, and the boundary is 500 ms: the grace opens the gate on the THIRD
        poll and the first sits behind a 250 ms pre-pause, so a budget of 500 ms or less
        never reaches it — measured, ``timeout_ms=500`` answers ``matched: false`` where 501
        answers ``matched: true``. Above that but below about a second the gate can open and
        the CONDITION then gets one or two polls before the deadline (at 999 ms it is tested
        at 750 ms and again at 999 ms). A short budget is the pre-grace behaviour, not a
        faster version of the same one.

        WITH a wait the answer is ``wait_for``'s: ``{ok, matched, elapsed_ms}``. A wait that
        expires still answers ``ok`` with ``matched: false`` — the navigation WAS issued and
        the condition simply never became true, which is a verdict, not a failure.
        A ``timeout_ms`` over the ceiling adds ``clamped: true`` + ``timeout_ms_effective``.
        A tab ``open_tab`` leased keeps its live lease on the new url: ``lease: {ok, until}``.

        ``matched: false`` HAS TWO MEANINGS and your next move differs: either the condition
        never became true (the page is there, the selector is wrong or slower than
        ``timeout_ms``), or the COMMIT was never recognised, in which case the condition was
        never tested at all. The answer cannot tell them apart — read the tab's live url
        (``list_tabs``) before concluding the page is wrong. An extension too old to
        understand ``wait_until`` is NOT one of the two: it is refused with its OWN code,
        ``extension_too_old`` (never ``precondition_failed``, which on this verb always means
        "fix your argument", and never dressed up as ``matched: false``). Retrying or
        rewording the call cannot help — stop asking THIS copy to wait, or update its
        extension; the tab WAS navigated either way."""
        return await _guarded(tools.navigate_tab(
            _host(), instance=instance, tab_id=tab_id, url=url, wait_until=wait_until,
            selector=selector, timeout_ms=timeout_ms, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def download_file(instance: str, url: str, filename: str | None = None,
                            timeout_ms: int | None = None,
                            expected_session: str | None = None) -> dict:
        """Download an http/https url THROUGH THE BROWSER; answers {ok, path, bytes, mime, state, final_url}.

        FIXED-function (url is DATA, not code): no execute_js checkbox, no js_audit row — but
        pause-gated and behind the http/https edge guard, like navigate_tab. The fetch rides the
        chosen instance's SESSION COOKIES, which is what gets past the 403 / anti-bot a plain
        curl hits. chrome.downloads is used deliberately: the MCP server runs REMOTELY and cannot
        write the laptop's disk, and streaming the bytes back through the result would bloat the
        agent's context — so the file lands in the browser's download dir and the answer is its
        on-disk path, which the agent then moves into its project.

        It does NOT run page JS, so a file only an in-page script can assemble is out of scope. A
        download that overruns timeout_ms returns a definite precondition_failed while the browser
        may keep downloading — the verb never hangs. timeout_ms is clamped to
        EXECUTE_JS_MAX_TIMEOUT_MS and defaults to that ceiling when omitted."""
        return await _guarded(tools.download_file(
            _host(), instance=instance, url=url, filename=filename, timeout_ms=timeout_ms,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def wake_tab(instance: str, tab_id: int,
                       expected_session: str | None = None) -> dict:
        """Wake a DISCARDED tab and wait for it to load (§6).

        The browser unloads idle tabs from memory to save RAM. Such a tab still shows up in
        ``list_tabs`` with its url, but injecting/attaching verbs (``get_text``, ``execute_js``,
        ``wait_for`` with a selector, ``set_focus_emulation``, …) refuse it with ``tab_discarded``
        rather than the opaque "Extension manifest must request permission…" the browser raises.
        ``wake_tab`` reloads the tab (a reload re-materialises a discarded one) and waits for it to
        finish loading, so you can inject the moment it returns; then retry the verb that hit
        ``tab_discarded``. ``navigate_tab`` to the tab's own url wakes it too — use that when you
        already want to move it.

        ``was_discarded`` reports whether the reload was a real wake (the tab was discarded) or a
        reload of an already-live tab — note ``wake_tab`` ALWAYS reloads, so on a live tab it is a
        full reload that loses page state, not a no-op; call it in answer to ``tab_discarded``.
        This is a MUTATION (it reloads), so it is refused while
        the curator is stopped — but the reload is a FIXED action, so it is neither behind the
        JS & Debugger checkbox nor audited (like ``navigate_tab``)."""
        return await _guarded(tools.wake_tab(
            _host(), instance=instance, tab_id=tab_id, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def close_tab(instance: str, tab_id: int | None = None,
                        tab_ids: list[int] | None = None,
                        expected_session: str | None = None) -> dict:
        """Close ONE tab (``tab_id``) or a LIST (``tab_ids``) in an instance (§6).

        EXACTLY ONE of ``tab_id`` / ``tab_ids`` is required (both/neither, an empty
        ``tab_ids``, or duplicate ids => ``invalid_args``, nothing sent). The single form
        returns ``{result}`` unchanged; the list returns ``{results:[{index, ok, tabId?,
        error?, message?}]}`` matched by ``index``. Bulk applies the SAME guards as single
        (today none). ``timeout``/``no_connection`` on the LIST is UNKNOWN — the truth is
        the next ``list_tabs``; do NOT blindly retry the whole list."""
        return await _guarded(tools.close_tab(
            _host(), instance=instance, tab_id=tab_id, tab_ids=tab_ids,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def focus_tab(instance: str, tab_id: int,
                        expected_session: str | None = None) -> dict:
        """Focus a tab and raise its window (§6/§10)."""
        return await _guarded(tools.focus_tab(
            _host(), instance=instance, tab_id=tab_id, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def move_tab(
        instance: str, window_id: int | None, tab_id: int | None = None,
        tab_ids: list[int] | None = None, index: int | None = None,
        expected_session: str | None = None,
    ) -> dict:
        """Move ONE tab (``tab_id``) or a LIST (``tab_ids``) to ``window_id``/position
        inside one browser; omit index for the end (§6/§9).

        EXACTLY ONE of ``tab_id`` / ``tab_ids`` is required (both/neither, empty, or
        duplicate ids => ``invalid_args``). The single form returns ``{result}`` unchanged;
        the list returns ``{results:[{index, ok, tabId?, windowId?, error?}]}`` — a pinned
        cross-window tab gets ``pinned_cross_window`` and stays, others move.

        Pass ``window_id=null`` to EXTRACT a SINGLE tab into a brand-new background window;
        the response ``windowId`` is the created window's id. ``tab_ids`` WITH
        ``window_id=null`` is ``invalid_args`` — ``windows.create`` takes one tabId, so
        "one new window for all" is a different, unrequested op. Refuses with ``no_window``
        when a NAMED target is not a normal, non-fullscreen window. ``timeout``/
        ``no_connection`` on the LIST is UNKNOWN — re-read ``list_tabs``, do not blind-retry.
        """
        return await _guarded(tools.move_tab(
            _host(), instance=instance, tab_id=tab_id, tab_ids=tab_ids, window_id=window_id,
            index=index, auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def merge_windows(instance: str, params: dict | None = None,
                            expected_session: str | None = None) -> dict:
        """Merge windows in an instance (§9)."""
        return await _guarded(tools.merge_windows(
            _host(), instance=instance, params=params, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def execute_js(
        instance: str, tab_id: int, code: str,
        world: str | None = None, url_at_exec: str | None = None,
        await_promise: bool = False, timeout_ms: int | None = None,
        max_bytes: int | None = None,
        expected_session: str | None = None,
    ) -> dict:
        """Run JS in a tab (§12: audited before send, gated by the extension-edge checkbox).

        A promise is awaited on EITHER path, with or without the flag: ``fetch(u).then(r =>
        r.json())`` resolves to the parsed body, not to a promise.

        ``await_promise=true`` is what you reach for to write the two KEYWORDS indirect eval
        cannot parse — a top-level ``await`` and a top-level ``return``. It is not ONLY
        that: the flag also re-parses the snippet as an EXPRESSION, so a source that is
        ambiguous between a block and an object literal changes meaning — ``{a:1};`` answers
        ``1`` without the flag (eval reads a labelled block) and ``{"a": 1}`` with it.
        Exotic, and in your favour, but do not read the flag as "the same result plus two
        keywords". A single EXPRESSION still returns its value on either path, with or
        without a trailing ``;`` (``document.title`` and ``document.title;`` both answer the
        title); MULTI-STATEMENT code must ``return`` explicitly, or the value is null. Reach
        for the flag when the snippet wants to write ``await``/``return``, not as a default.

        ``timeout_ms`` raises this one command's budget (clamped to
        EXECUTE_JS_MAX_TIMEOUT_MS) for code that legitimately takes longer than
        CMD_TIMEOUT_MS. Over the ceiling the answer adds ``clamped: true`` + ``timeout_ms_effective``.

        The result is FLAT: ``value`` is the main frame's result. ``frames`` appears only
        when the injection genuinely produced more than one — its absence means one frame,
        and ``value`` is it. A value chrome could not structured-clone (a DOM node, a
        function, a circular object) arrives as ``{__unserializable, preview}`` instead of a
        silent null. Payloads are capped at ``max_bytes`` (default 40000) with ``truncated``
        + ``total_bytes`` — but that cut happens on the SERVICE, after the whole value has
        crossed the socket: it protects your context, not the wire. Unlike get_text, this
        cap does not reach the page, so a snippet that can return less should return less."""
        return await _guarded(tools.execute_js(
            _host(), instance=instance, tab_id=tab_id, code=code, world=world,
            url_at_exec=url_at_exec, await_promise=await_promise, timeout_ms=timeout_ms,
            max_bytes=max_bytes, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def execute_js_debugger(
        instance: str, tab_id: int, code: str,
        url_at_exec: str | None = None, timeout_ms: int | None = None,
        max_bytes: int | None = None,
        expected_session: str | None = None,
    ) -> dict:
        """Run JS in a tab via the DevTools-console path (§12: audited before send, gated by the
        same JS & Debugger checkbox as execute_js).

        WHEN TO REACH FOR IT: only when plain ``execute_js`` returns ``null`` (or an
        unexplained empty result) on a page whose CSP ``script-src`` forbids ``'unsafe-eval'`` —
        Fastmail, GitHub, many banks. There ``execute_js``'s indirect eval is blocked by the
        page and answers a silent null; this runs the SAME code through a transient
        ``chrome.debugger`` ``Runtime.evaluate`` (the DevTools console path), which the page's
        CSP cannot forbid. On any ordinary page ``execute_js`` is the right tool.

        COSTS, versus execute_js: it briefly attaches the debugger, so the browser shows the
        «идёт отладка …» / "… is being debugged" banner for the duration and the attach is
        detectable by anti-bot scripts — so prefer plain ``execute_js`` and fall back here only
        on a CSP block. ``js_disabled`` if the checkbox is off; ``debugger_attach`` if DevTools or
        another foreign client holds the tab. On a tab whose debugger session focus emulation, a
        capture, a viewport or a trace already holds, it runs on that session and leaves it
        attached. There is NO ``world`` and NO ``await_promise``: the code always runs
        in the page's default (MAIN) context with REPL semantics (as in the DevTools console) —
        top-level ``await`` works and the last expression's value is returned, but a bare top-level
        ``return`` is a SyntaxError, so use an expression, not ``return``.

        The result is FLAT ``value`` (a value chrome could not clone arrives as
        ``{__unserializable, preview}`` instead of a silent null), capped at ``max_bytes``
        (default 40000) with ``truncated`` + ``total_bytes``. ``timeout_ms`` sets the evaluation
        deadline — a non-terminating snippet is terminated at it so it cannot leave the debugger
        attached — clamped to EXECUTE_JS_MAX_TIMEOUT_MS and defaulting to CMD_TIMEOUT_MS. Over
        the ceiling the answer (or the error) adds ``clamped: true`` + ``timeout_ms_effective``.
        Refused while paused."""
        return await _guarded(tools.execute_js_debugger(
            _host(), instance=instance, tab_id=tab_id, code=code,
            url_at_exec=url_at_exec, timeout_ms=timeout_ms,
            max_bytes=max_bytes, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def get_text(instance: str, tab_id: int, selector: str | None = None,
                       max_bytes: int | None = None,
                       expected_session: str | None = None) -> dict:
        """Read a tab's visible text — ``innerText`` of ``selector`` (or of the whole body).

        A FIXED injected function, so — unlike execute_js — it needs NO execute_js checkbox
        and writes no js_audit row; the http/https target guard still applies. A
        ``selector`` matching nothing is ``precondition_failed``, not an empty string.
        Capped at ``max_bytes`` (default 40000), reporting ``truncated`` + ``total_bytes``."""
        return await _guarded(tools.get_text(
            _host(), instance=instance, tab_id=tab_id, selector=selector,
            max_bytes=max_bytes, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def screenshot(instance: str, tab_id: int, selector: str | None = None,
                         format: str = "webp", quality: int | None = None,
                         max_bytes: int | None = None,
                         expected_session: str | None = None) -> dict:
        """Capture a tab's pixels — the picture twin of get_text (same page, as an image).

        An ORDINARY read: no crop requirement, no privacy ceremony (get_text already ships the
        same page's data as text). ``selector`` is OPTIONAL — absent, the whole visible frame;
        present, a crop to the element's bounding box (``precondition_failed`` if it does not parse
        or matches nothing). Answers ``{ok, image, width, height, format}`` where ``image`` is a
        ``data:image/<fmt>;base64,…`` URL.

        HYBRID by the target's focus. An ACTIVE tab is snapped cheaply with captureVisibleTab — no
        debugger, no checkbox, no OS focus taken. A BACKGROUND tab goes through chrome.debugger
        Page.captureScreenshot, which needs the SINGLE JS & Debugger checkbox (``allow_execute_js``
        in list_instances) and answers ``js_disabled`` when it is off; the attach is TRANSIENT
        (attach — capture — detach), but for that instant the «идёт отладка» bar shows and the
        debugger is anti-bot detectable, so prefer shooting the tab while it is active. A tab whose
        debugger session focus emulation, a capture, a viewport or a trace holds is shot on that
        session even when active — after ``set_viewport`` the image is the emulated viewport.
        ``debugger_attach`` means DevTools or another foreign client holds the tab.

        ``format`` is ``webp`` (default, smallest), ``jpeg`` or ``png``; ``quality`` is 0..100
        (webp/jpeg only). The base64 image is capped at ``max_bytes`` (default ~1.5 MB): a frame
        past the cap is ``precondition_failed`` naming the real size — crop with a selector or raise
        the cap; the image is never silently truncated. Refused while paused."""
        return await _guarded(tools.screenshot(
            _host(), instance=instance, tab_id=tab_id, selector=selector,
            format=format, quality=quality, max_bytes=max_bytes,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def set_input(instance: str, tab_id: int, selector: str, value: str,
                        expected_session: str | None = None) -> dict:
        """Set a controlled (React/Vue) field's value in ONE call; answers ``{ok, kind}``.

        A FIXED injected function, so — unlike execute_js — it needs NO execute_js checkbox
        and writes no js_audit row (``selector`` and ``value`` are DATA, not source). But it
        is a WRITE — the value lands in the field as if the user typed it — so it IS gated by
        the pause/stop switch, like the other mutating verbs; the http/https target guard
        applies too.

        The extension writes through the element's NATIVE prototype value setter and fires a
        bubbling ``input`` (plus ``change``), which is what makes a controlled React/Vue input
        actually see the value — a plain ``el.value = …`` is reverted by React's value-tracker.
        ``kind`` is ``"input"`` for an ``<input>`` / ``<textarea>`` and ``"contenteditable"``
        for a contenteditable element. HONEST LIMIT: set_input drives TEXT-LIKE fields — text-type
        ``<input>`` (text, email, password, search, url, number, date, hidden, …), ``<textarea>``,
        and ordinary contenteditable / textbox composers. It does NOT drive ``checkbox`` / ``radio``
        (their state is ``checked``, not ``value``), ``file`` (the native setter throws), or the
        button subtypes (submit / reset / button / image) — those are ``precondition_failed`` — and
        it does not drive rich editors (Slate / ProseMirror / Draft), which keep their model
        separate from the DOM and may discard a contenteditable write. A ``selector`` matching
        nothing, not parsing, matching a non-editable element, or matching an unsupported
        ``<input>`` subtype is ``precondition_failed``."""
        return await _guarded(tools.set_input(
            _host(), instance=instance, tab_id=tab_id, selector=selector, value=value,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def click(instance: str, tab_id: int, selector: str,
                    expected_session: str | None = None) -> dict:
        """Click an element by selector in ONE call; answers ``{ok}``.

        A FIXED injected function, so — unlike execute_js — it needs NO execute_js checkbox
        and writes no js_audit row (``selector`` is DATA, not source). But it is a MUTATION —
        the click lands as if the user pressed the element — so it IS gated by the pause/stop
        switch, like the other mutating verbs; the http/https target guard applies too.

        It exists to press buttons on CSP-locked pages (e.g. accounts.spotify.com forbids
        ``eval``): because the click is a chrome.scripting injection it bypasses the page's CSP,
        exactly like set_input — where execute_js cannot reach.

        The extension dispatches a ROBUST event sequence — pointerdown/mousedown, pointerup/
        mouseup, then the element's native ``.click()`` LAST — so SPA / React and Pointer-Events
        buttons react (they listen for the dispatched mouse/pointer events) AND the real default
        action (link navigation, form submit) fires (native ``.click()``). HONEST LIMITS: a
        ``selector`` matching nothing or not parsing is ``precondition_failed``, and a DISABLED
        element is ``precondition_failed`` too (a disabled control swallows the click as a silent
        no-op, so reporting success would be a lie)."""
        return await _guarded(tools.click(
            _host(), instance=instance, tab_id=tab_id, selector=selector,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def wait_for(instance: str, tab_id: int, url_matches: str | None = None,
                       selector: str | None = None, text_contains: str | None = None,
                       timeout_ms: int | None = None,
                       expected_session: str | None = None) -> dict:
        """Wait until a page condition holds; answers ``{ok, matched, elapsed_ms}``.

        A deadline that passes is ``matched: false`` — a SUCCESS carrying a negative
        verdict, not an error: the browser answered, the condition simply never became
        true. A ``timeout`` error here means the opposite and keeps its §11 meaning: no
        response arrived at all, so the state is UNKNOWN and must not be blindly retried.

        EXACTLY ONE of ``url_matches`` (substring of the live tab url — no injection at
        all), ``selector`` (matches in the page) or ``text_contains`` (substring of the
        body text). Zero or several is ``invalid_args`` and nothing is polled.

        ``timeout_ms`` defaults to EXECUTE_JS_MAX_TIMEOUT_MS and is clamped to it. Like
        get_text this injects a FIXED function, so no execute_js checkbox is needed.
        A ``timeout_ms`` over the ceiling adds ``clamped: true`` + ``timeout_ms_effective``."""
        return await _guarded(tools.wait_for(
            _host(), instance=instance, tab_id=tab_id, url_matches=url_matches,
            selector=selector, text_contains=text_contains, timeout_ms=timeout_ms,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def scroll_until(instance: str, tab_id: int, count_selector: str,
                           container_selector: str | None = None, direction: str = "down",
                           target_count: int | None = None, stable_rounds: int = 3,
                           interval_ms: int = 700, timeout_ms: int | None = None,
                           focus: bool = False,
                           expected_session: str | None = None) -> dict:
        """Scroll a tab until the ``count_selector`` match count stops growing.

        For loading an infinite feed / chat backlog before reading it. A FIXED injected
        function, so — unlike execute_js — NO execute_js checkbox and no js_audit row; the
        http/https target guard still applies. The scroll loop runs in the extension worker
        (a fresh inject every ``interval_ms``), so a background tab throttling its timers does
        not stall it.

        ``count_selector`` is the progress metric (how many items are loaded).
        ``container_selector`` is what to scroll (omit for the whole document/window).
        ``direction`` ``"down"`` (default, an ordinary feed growing off the bottom) or
        ``"up"`` (a chat/history that pulls OLDER items in at the top).

        Stops with ``stopped`` = ``"stable"`` (``stable_rounds`` steps with no growth, default
        3), ``"target"`` (``count >= target_count``), or ``"deadline"``. Answers ``{ok, count,
        rounds, stopped, elapsed_ms}``.
        Plus ``count_start`` (count on entry), ``scrolled_px`` (0 = never moved), ``at_bottom``.
        A ``timeout_ms`` over the ceiling adds ``clamped: true`` + ``timeout_ms_effective``.

        IF A BACKGROUND SCROLL STAYS FLAT: feeds built on IntersectionObserver (and virtualized
        lists) do not load in a hidden tab, so their count never grows. FIRST call
        ``set_focus_emulation(enabled=true)`` on the tab — it makes ``document.visibilityState``
        ``visible`` and the screen stays with the human — then scroll again with ``focus`` off.
        ``focus`` (default false) activates the tab and raises its window first; it TAKES THE
        SCREEN from the human, so use it only if the emulation did not help (or the JS &
        Debugger checkbox is off). A count that stays flat in a VISIBLE tab has another cause
        that no visibility cures: the rest sits behind a collapsed block or a "show more"
        button, which scrolling does not open — click it, then scroll. ``timeout_ms`` defaults
        to EXECUTE_JS_MAX_TIMEOUT_MS and is clamped to it."""
        return await _guarded(tools.scroll_until(
            _host(), instance=instance, tab_id=tab_id, count_selector=count_selector,
            container_selector=container_selector, direction=direction,
            target_count=target_count, stable_rounds=stable_rounds, interval_ms=interval_ms,
            timeout_ms=timeout_ms, focus=focus, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def start_js(instance: str, tab_id: int, code: str,
                       world: str | None = None,
                       url_at_exec: str | None = None,
                       expected_session: str | None = None) -> dict:
        """Fire JS into a tab as a background JOB; answers ``{ok, job_id}`` at once.

        For code that legitimately outlives a single command (a long scrape, a slow fetch
        chain) without holding the socket open. ARBITRARY code, so gated EXACTLY like
        execute_js: audited before send, gated by the extension-edge checkbox (§12).
        Refused while paused.

        The code is wrapped fire-and-forget: it runs on in the page after this returns, and
        stashes its outcome under a page global keyed by ``job_id``. Read it with
        ``poll_job(instance, tab_id, job_id)`` — ``state`` walks ``running`` -> ``done`` (with
        ``value``) or ``error`` (with ``message``).

        The gate stops NEW starts, not a RUNNING job: the checkbox and pause refuse the
        next start_js/execute_js but cannot abort a job already firing in the page (§12) — a
        wider surface than execute_js. The job always runs as an awaited async body, so its
        audit row always carries ``awaitPromise:true`` (there is no non-await path here).

        HONEST LIMIT: the job state lives IN THE PAGE and dies with the tab — a reload,
        discard, or close loses it and ``poll_job`` then reports ``state:"unknown"``. This is
        an ergonomic pattern, not a durable job queue. Records also GROW: each job lingers
        under its id in ``window.__curatorJobs`` until that navigation/reload (poll_job does
        not consume them), so re-open a long-lived tab running many jobs. ``world`` (MAIN
        default) is the world the code and its job global live in; poll it in the same
        world."""
        return await _guarded(tools.start_js(
            _host(), instance=instance, tab_id=tab_id, code=code, world=world,
            url_at_exec=url_at_exec,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def poll_job(instance: str, tab_id: int, job_id: str,
                       world: str | None = None, max_bytes: int | None = None,
                       expected_session: str | None = None) -> dict:
        """Read a ``start_js`` job's state — ``{ok, state, value?, message?}``.

        A FIXED read, so — unlike execute_js — NO checkbox and no js_audit row; the
        http/https guard still applies. ``state`` is ``running`` | ``done`` | ``error`` |
        ``unknown``. ``unknown`` means the page-resident state is GONE (the tab
        reloaded/discarded/closed, or the id is wrong) — a DIFFERENT fact from ``running``, so
        do not read it as "still working". ``world`` (MAIN default) must match the world the
        job lives in: a job started with ``world="ISOLATED"`` must be polled with the same
        ``world``, or the MAIN-default read finds a different global and reports ``unknown``.
        ``value`` (on ``done``) is capped at ``max_bytes`` (default 40000) with ``truncated``
        + ``total_bytes``; ``message`` (on ``error``) is the error string."""
        return await _guarded(tools.poll_job(
            _host(), instance=instance, tab_id=tab_id, job_id=job_id, world=world,
            max_bytes=max_bytes,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def set_focus_emulation(instance: str, tab_id: int, enabled: bool,
                                  expected_session: str | None = None) -> dict:
        """Toggle focus emulation on a tab via chrome.debugger; answers ``{ok, enabled}``.

        Makes a BACKGROUND tab behave as focused AND visible WITHOUT taking the screen from the
        human: no timer throttling, ``document.hasFocus()`` is true and
        ``document.visibilityState`` is ``visible`` — so IntersectionObserver feeds and
        virtualized lists load in it (measured: a background avito messenger list went from
        10 to 39 chats on enable alone, and ``scroll_until`` with ``focus`` off then reached
        1316). This, not ``scroll_until(focus=true)``, is the first answer to a background feed
        that will not load. The emulation HOLDS ONLY WHILE the debugger is attached, so
        ``enabled=true`` attaches the debugger (or joins its session) and keeps it attached,
        and ``enabled=false`` turns the emulation off. While it is on, the browser shows its «идёт отладка» bar
        (and the attached state is detectable by anti-bot systems — the cost of the debugger
        path).

        Gated by the SINGLE JS & Debugger checkbox (``allow_execute_js`` in list_instances),
        exactly like execute_js — but it runs no arbitrary code and writes no js_audit row
        (it only fakes focus). A tab with DevTools open, or held by a foreign debugger client,
        cannot be attached and answers ``debugger_attach``. The curator's own debugger verbs SHARE
        one session per tab: focus emulation runs alongside a capture, a viewport or a trace, and
        ``enabled=false`` ends only the emulation — the debugger detaches when the last of them
        is stopped. The enable is refused while paused; ``enabled=false`` is teardown and runs
        under a stop and with the checkbox off."""
        return await _guarded(tools.set_focus_emulation(
            _host(), instance=instance, tab_id=tab_id, enabled=enabled,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    # --- WebSocket-frame capture (§12) --------------------------------------
    @mcp.tool()
    async def start_ws_capture(instance: str, tab_id: int,
                               expected_session: str | None = None) -> dict:
        """Start capturing a tab's network traffic via chrome.debugger; answers ``{ok}``.

        The first DATA-BEARING verb down the CDP path: it opens a read channel onto the tab's
        traffic from now on — WebSocket frames (a messenger's live conversation) for
        ``read_ws_frames`` to drain, and HTTP requests for ``list_network_requests`` /
        ``get_network_request``. Gated by the SINGLE JS & Debugger checkbox (``allow_execute_js``
        in list_instances) EXACTLY like execute_js, and — unlike set_focus_emulation — it writes a
        js_audit row before the send (the durable trace of WHO opened the channel, WHEN and on
        which tab). Refused while paused.

        Shares the tab's debugger session with set_focus_emulation, set_viewport and start_trace.
        A second start on a capturing tab answers ``precondition_failed`` (already running);
        ``debugger_attach`` means DevTools or another foreign client holds the tab.
        ANTI-BOT COST: ``Network.enable`` is detectable and the «идёт отладка» bar shows for the
        WHOLE time the capture stays open, not just an instant — the exposure window is the entire
        read session, so stop it when done."""
        return await _guarded(tools.start_ws_capture(
            _host(), instance=instance, tab_id=tab_id,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def read_ws_frames(instance: str, tab_id: int, max_bytes: int | None = None,
                             expected_session: str | None = None) -> dict:
        """Drain a tab's captured WS frames — ``{ok, frames, dropped, url, remaining}``.

        A FIXED, DRAINING read of the buffer ``start_ws_capture`` already authorised: no second
        js_audit row, but DATA-BEARING — the frames carry personal data (phones, sums, addresses)
        into your context AND the session transcript, which outlives the task. Read only what you
        need. NOT refused while paused — unlike start_ws_capture it never touches the browser; it is
        a passive drain of the in-memory buffer (like list_exemptions), allowed under a stop so an
        already-captured conversation is not lost to ring eviction while the capture is still open.

        DRAINING: returned frames are REMOVED, so a repeat read yields only NEW frames (a stream).
        Capped at ``max_bytes`` (default 40000) of summed text payload; frames past the budget stay
        buffered as the tail — never dropped — and ``remaining`` counts them so you know to read
        again. ``dropped`` is how many frames the ring evicted on overflow since the last read
        (then reset). ``url`` is the socket URL (``None`` until the socket is seen). Each frame is
        ``{dir, opcode, ts, text}`` for text (opcode 1) or ``{dir, opcode, ts, size, binary}`` for
        binary/control frames (payload not captured). A tab with no active capture is
        ``precondition_failed``."""
        return await _guarded(tools.read_ws_frames(
            _host(), instance=instance, tab_id=tab_id, max_bytes=max_bytes,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def stop_ws_capture(instance: str, tab_id: int,
                              expected_session: str | None = None) -> dict:
        """Stop a tab's network capture — best-effort ``Network.disable`` + release; answers ``{ok}``.

        Pure IDEMPOTENT teardown: disables the Network domain, drops the buffers (WS frames and
        HTTP requests) and releases the debugger, which detaches unless focus emulation, a viewport
        or a trace still holds the tab. A tab with no active capture is an idempotent
        ``{ok: true}``. NOT gated by the checkbox and NOT refused while paused — teardown must
        always be able to run so the «идёт отладка» bar and the anti-bot exposure can always be
        ended. The buffer lives in the MV3 worker, so a worker death loses the capture on its own
        and a later stop is the no-op."""
        return await _guarded(tools.stop_ws_capture(
            _host(), instance=instance, tab_id=tab_id,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def list_network_requests(instance: str, tab_id: int, url_contains: str | None = None,
                                    max_bytes: int | None = None,
                                    expected_session: str | None = None) -> dict:
        """List the HTTP requests a running ``start_ws_capture`` recorded on a tab — ``{ok,
        requests, total, omitted, dropped}``.

        Only requests made AFTER the capture started are there. A NON-draining read of the
        in-memory buffer (calling again returns the same rows plus newer ones): no js_audit row,
        NOT refused while paused — it never reaches the page. Each row is ``{id, method, url, type,
        status, mime, size, failed, ts}`` without headers, a long url cut; pass ``id`` to
        ``get_network_request`` for headers and body. ``url_contains`` keeps rows whose url
        contains it (case-insensitive). The NEWEST matching rows that fit ``max_bytes`` (default
        40000) come back oldest-first; ``total`` counts every match, ``omitted`` those left out by
        the budget, ``dropped`` the oldest requests the buffer evicted. No capture on the tab is
        ``precondition_failed``."""
        return await _guarded(tools.list_network_requests(
            _host(), instance=instance, tab_id=tab_id, url_contains=url_contains,
            max_bytes=max_bytes, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    @mcp.tool()
    async def get_network_request(instance: str, tab_id: int, request_id: str,
                                  max_bytes: int | None = None,
                                  expected_session: str | None = None) -> dict:
        """One request from a running capture, in full — ``{ok, request, body, …}``.

        ``request`` adds ``redirects`` (the urls before the final one), ``request_headers``,
        ``post_data`` and ``response_headers`` to the list row. ``body`` is the response text cut
        at ``max_bytes`` (default 40000; then ``truncated`` + ``total_bytes``), ``{binary, size}``
        for a binary body, or ``None`` with ``reason`` when the browser no longer has it. The body
        and headers carry the user's data (tokens, cookies, personal data) into your context AND
        the session transcript — fetch only what you need. Reaches the browser, so refused while
        paused; no js_audit row (the capture was audited when it started). No capture, or an id
        the capture does not hold, is ``precondition_failed``."""
        return await _guarded(tools.get_network_request(
            _host(), instance=instance, tab_id=tab_id, request_id=request_id,
            max_bytes=max_bytes, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    # --- viewport and performance trace (§12) -------------------------------
    @mcp.tool()
    async def set_viewport(instance: str, tab_id: int, width: int | None = None,
                           height: int | None = None, device_scale_factor: float | None = None,
                           mobile: bool = False,
                           expected_session: str | None = None) -> dict:
        """Emulate a screen size on a tab via chrome.debugger, without resizing the window.

        With ``width`` and/or ``height`` (CSS px): the page lays out as on that screen until
        cleared — answers ``{ok, width, height, device_scale_factor, mobile}``; an omitted value is
        0, meaning "keep the real one". ``mobile`` emulates a mobile device (meta viewport,
        overlay scrollbars). A repeat call replaces the override. ``screenshot`` of the tab then
        shows the emulated viewport. Gated by the JS & Debugger checkbox, no js_audit row, refused
        while paused. While it is on, the «идёт отладка» bar shows and the debugger is detectable
        by anti-bot scripts — clear it when done.

        With neither ``width`` nor ``height``: clears the override and releases the debugger —
        ``{ok, cleared}``; idempotent, NOT gated by the checkbox and NOT refused while paused. Shares
        the tab's debugger session with focus emulation, capture and trace; ``debugger_attach``
        means DevTools or another foreign client holds the tab."""
        return await _guarded(tools.set_viewport(
            _host(), instance=instance, tab_id=tab_id, width=width, height=height,
            device_scale_factor=device_scale_factor, mobile=mobile,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def start_trace(instance: str, tab_id: int,
                          expected_session: str | None = None) -> dict:
        """Start recording a performance trace of a tab; answers ``{ok}``. Stop with ``stop_trace``.

        Records what the DevTools Performance panel records (the categories chrome-devtools-mcp's
        performance_start_trace uses: timeline, JS sampling, screenshots). Reload or drive the page
        after starting to capture a load or an interaction. DATA-BEARING (URLs, scripts,
        screenshots of the page), so gated EXACTLY like start_ws_capture: the JS & Debugger
        checkbox and a js_audit row before the send. Refused while paused. A second start on a
        tracing tab, or a trace the browser refuses, is
        ``precondition_failed``; ``debugger_attach`` means DevTools or another foreign client holds
        the tab. For a background tab, add ``set_focus_emulation(enabled=true)`` — it shares the
        session — or the throttled timers distort the trace. ANTI-BOT COST: the «идёт отладка» bar
        shows and the debugger is detectable for the WHOLE recording — stop it promptly."""
        return await _guarded(tools.start_trace(
            _host(), instance=instance, tab_id=tab_id,
            auth_ctx=current_mcp_session(), expected_session=expected_session,
        ))

    @mcp.tool()
    async def stop_trace(instance: str, tab_id: int,
                         timeout_ms: int | None = None,
                         expected_session: str | None = None) -> dict:
        """Stop a tab's trace and save it as a JSON file; answers ``{ok, path, bytes}``.

        The file lands in the browser's download directory via chrome.downloads (the server runs
        remotely and cannot write the laptop's disk) — open it in the DevTools Performance panel
        («Load profile»), or move it into the project. The extension adds a synthesized
        TracingStartedInBrowser (``args.synthesized``) that a chrome.debugger trace lacks, so
        DevTools reads the file as a page trace: main frame, navigations, Insights. The file is
        named ``trace-<tab_id>-<ms>.json``; ``path`` is where it landed. ``timeout_ms`` bounds the
        wait for the trace and the download, clamped to EXECUTE_JS_MAX_TIMEOUT_MS and defaulting
        to it.
        Teardown: NOT gated by the checkbox and NOT refused while paused; it releases the debugger
        (detached unless focus emulation, a capture or a viewport still holds the tab). No trace
        on the tab — never started, or the debugger detached mid-trace — is
        ``precondition_failed``."""
        return await _guarded(tools.stop_trace(
            _host(), instance=instance, tab_id=tab_id,
            timeout_ms=timeout_ms, auth_ctx=current_mcp_session(),
            expected_session=expected_session,
        ))

    # --- exemptions: the agent's «не трогать» lease (§10/§11) ----------------
    @mcp.tool()
    async def list_exemptions(instance: str | None = None,
                              include_expired: bool = False) -> dict:
        """List active «do not touch» exemptions the curator pass honours, optionally for
        one instance. ``include_expired`` also returns lapsed rows."""
        return await _guarded(tools.list_exemptions(
            _host(), instance=instance, include_expired=include_expired,
        ))

    @mcp.tool()
    async def set_exemption(instance: str, url: str, ttl_s: int,
                            reason: str | None = None) -> dict:
        """Protect ``instance`` + ``url`` from the curator pass for ``ttl_s`` seconds.

        Keyed by (instance, url), so a repeat call REFRESHES the deadline. Clamped to the
        30-day ceiling — an exemption is never infinite."""
        return await _guarded(tools.set_exemption(
            _host(), instance=instance, url=url, ttl_s=ttl_s, reason=reason,
        ))

    @mcp.tool()
    async def clear_exemption(instance: str, url: str) -> dict:
        """Lift an exemption. Idempotent: ``deleted: 0`` when it was already gone."""
        return await _guarded(tools.clear_exemption(_host(), instance=instance, url=url))

    @mcp.tool()
    async def relocate_tab(instance_from: str, instance_to: str,
                           tab_id: int | None = None, tab_ids: list[int] | None = None,
                           expected_session_from: str | None = None) -> dict:
        """Relocate ONE tab (``tab_id``) or a LIST (``tab_ids``) from ``instance_from`` to
        ``instance_to``, completed synchronously: open the copy in the target and
        close the source under §7's step-4 guards. Returns ``status:"done"`` on success, or
        ``status:"half"`` (with a ``reason``) when the source close cannot be completed —
        the phase-A-only outcome, which the pass's phase B finishes later.

        EXACTLY ONE of ``tab_id`` / ``tab_ids`` is required (both/neither, empty, or
        duplicate ids => ``invalid_args``). The single form returns the shape above; the list
        returns ``{results:[{index, ok, status?, reason?, tab_id_to?, error?}]}`` and ONE
        shared ``undo_pass_id`` (``mcp-<uuid>``) that reverses the WHOLE batch as a unit
        (undo counts its units and requires ``confirm_impact`` like a pass). Duplicate
        addresses are DEDUPED within the batch and against what the target already holds —
        a dropped item gets ``error:"duplicate"`` (else N sources of one url would make N
        permanent copies). ``undo_pass_id`` (``mcp-<uuid>``) reverses the relocation.

        ``expected_session_from`` pins the SOURCE epoch: a restarted source browser
        refuses the relocation before any copy is opened, and the same epoch is stamped on
        the synchronous source close. The target open/get_tab are never session-pinned — a
        copy in a restarted target is correct, not dangerous. ``timeout``/``no_connection``
        on the LIST is UNKNOWN — re-read ``list_tabs``, do not blind-retry the batch.
        """
        return await _guarded(tools.relocate_tab(
            _host(), instance_from=instance_from, tab_id=tab_id, tab_ids=tab_ids,
            instance_to=instance_to, auth_ctx=current_mcp_session(),
            expected_session_from=expected_session_from,
        ))

    # --- page notes left with Tack (§16 item 26) ------------------------------
    @mcp.tool()
    async def list_page_notes(include_done: bool = False,
                              url_contains: str | None = None) -> dict:
        """Notes the owner left on web pages with the Tack toolbar, oldest first. Each
        ``md`` is one Tack Markdown export of the notes sent from that page, ``count`` how
        many it holds. Done notes are hidden unless ``include_done``; ``url_contains`` is a
        case-insensitive substring of the page url."""
        return await _guarded(tools.list_page_notes(
            _host(), include_done=include_done, url_contains=url_contains,
        ))

    @mcp.tool()
    async def mark_page_notes_done(ids: list[int]) -> dict:
        """Close the notes you applied (sets ``done_at``); ``marked`` counts the ones that
        were still open."""
        return await _guarded(tools.mark_page_notes_done(_host(), ids=ids))

    # --- pass + pause --------------------------------------------------------
    @mcp.tool()
    async def run_pass(dry_run: bool = False) -> dict:
        """Trigger one curator pass; dry_run returns the plan without writing (§7)."""
        return await _guarded(tools.run_pass(_host(), dry_run=dry_run))

    @mcp.tool()
    async def pause(minutes: int | None = None) -> dict:
        """Stop the curator indefinitely (writes curator_stopped_at + bumps the epoch,
        §7/§12). `minutes` is accepted for backward compatibility and ignored — the
        stop lasts until `resume`."""
        return await _guarded(tools.pause(_host(), minutes=minutes))

    @mcp.tool()
    async def resume() -> dict:
        """Start the curator (clears curator_stopped_at, shifts TTL protections, then
        runs a confirming pass — which also executes an armed over-threshold plan,
        §7/§12)."""
        return await _guarded(tools.resume(_host()))

    # Create the session manager LAZILY, ONCE, BEFORE the lifespan (§11 trap #1).
    # DNS-rebinding protection off — see the module docstring.
    mcp.streamable_http_app(
        streamable_http_path="/mcp",
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    return mcp


# --- the auth-gated ASGI handler + its Route --------------------------------
class _MCPAsgi:
    """ASGI app: enforce the ``ADMIN_TOKEN`` Bearer, bind the MCP session id, then hand
    off to the streamable-HTTP handler. A class instance (not a bare function) so a
    Starlette ``Route`` treats it as an ASGI app rather than a request endpoint."""

    def __init__(self, session_manager) -> None:
        # The SAME ASGI handler the SDK's own streamable_http_app wraps in its Route.
        self._asgi = StreamableHTTPASGIApp(session_manager)

    async def __call__(self, scope, receive, send) -> None:
        headers = dict(scope.get("headers") or [])
        settings = scope["app"].state.settings
        auth = headers.get(b"authorization", b"").decode("latin-1")
        scheme, _, token = auth.partition(" ")
        # Constant-time compare, as bytes, against ADMIN_TOKEN (§4: the MCP
        # agent authenticates as the human/admin, not with a per-instance secret).
        if scheme.lower() != "bearer" or not secrets.compare_digest(
            token.encode("utf-8", "ignore"), settings.admin_token.encode("utf-8")
        ):
            # Count the rejection for curator_auth_rejections_total (§12).
            auth_rejections.incr("mcp_token")
            await PlainTextResponse("missing or invalid bearer token", status_code=401)(
                scope, receive, send
            )
            return
        # Bind the streamable-HTTP session id for this request so execute_js can record
        # it as auth_ctx (§12). Absent on the initialize request; present thereafter.
        session_id = headers.get(b"mcp-session-id", b"").decode("latin-1") or None
        reset = _mcp_session.set(session_id)
        try:
            await self._asgi(scope, receive, send)
        finally:
            _mcp_session.reset(reset)


def mcp_route(mcp: MCPServer) -> Route:
    """The single host-app route for the MCP endpoint — path exactly ``/mcp``."""
    return Route(
        "/mcp",
        _MCPAsgi(mcp.session_manager),
        methods=["GET", "POST", "DELETE"],
    )
