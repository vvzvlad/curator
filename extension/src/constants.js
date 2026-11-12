// Extension-local constants (docs/architecture.md §5, §6).
//
// These are constants of the EXTENSION, not ENV of the service — none of their
// values is visible to the service and there is nothing to configure on its side
// (§6 "Heartbeat и переподключение", "Куратор не сбрасывает себе часы").

// The protocol version, compared for exact equality by the service (§6). A
// mismatch is a hard reject, never a silent downgrade.
export const PROTOCOL_VERSION = 1;

// Activity tick period. Also the reconnect alarm period: at 60 s the packed /
// unpacked service worker actually dies between ticks so the resurrection path
// is exercised; a 30 s alarm keeps the worker alive and leaves it untested (§6,
// row 42 of the measurements table). TICK_MS passes both the packed (30 s) and
// unpacked (1 s) alarm minimums.
export const TICK_MS = 60000;

// The idle threshold window (minutes). Doc-change marks older than this are
// dropped, both on write and during snapshot build; the self-navigation count is
// taken over this window (§5).
export const IDLE_MINUTES = 60;
export const IDLE_WINDOW_MS = IDLE_MINUTES * 60000;

// A tab that changes its document more than SELF_NAV_LIMIT times within
// IDLE_MINUTES is marked selfNavigating: for it only onActivated + the tick count
// as activity (§5 "Самонавигация активностью не считается"). The docChanges ring
// is SELF_NAV_LIMIT + 1 long so "more than the limit" is representable.
export const SELF_NAV_LIMIT = 10;
export const DOC_CHANGES_RING = SELF_NAV_LIMIT + 1;

// A curator close makes Chrome activate a neighbour; any onActivated in that
// window within this window after the curator wrote its cause is NOT counted as
// activity (§6 "Куратор не сбрасывает себе часы"). Extension constant, not ENV.
export const CURATOR_CAUSE_WINDOW_MS = 2000;

// Heartbeat interval the service uses; the "no ping for 2.5×" optimisation timer
// (deferred here) would build on it. Reconnect itself is alarm-driven (§6).
export const HEARTBEAT_MS = 15000;

// chrome.windows API sentinel for "no window focused".
export const WINDOW_ID_NONE = -1;

// Storage keys.
export const MAP_KEY = "activityMap"; // chrome.storage.session — the activity map
export const SESSION_ID_KEY = "sessionId"; // chrome.storage.session — the epoch
export const INSTALL_UUID_KEY = "installUuid"; // chrome.storage.local — survives sessions

// --- Enrollment (§7) --------------------------------------------------------
// The per-install SECRET (32 random bytes, stored as hex) lives ONLY in this
// profile's chrome.storage.local — never in the bundle. The RAW secret hex goes on the
// wire over TLS (enroll_request + every hello, as `secret`) and as the /api Bearer; the
// SERVER hashes it into the stored sha256 (a DB-only leak yields no usable credential).
// Absence of this key is the "needs-enroll" fact. When a quarantined instance re-enrolls,
// the FRESH secret is generated under INSTANCE_SECRET_PENDING_KEY and promoted over the
// old one ONLY after the server accepts it (unknown_instance never wipes — see
// connection.js), which is why the two keys are distinct.
export const INSTANCE_SECRET_KEY = "instanceSecret"; // storage.local — the active secret (hex)
export const INSTANCE_SECRET_PENDING_KEY = "instanceSecretPending"; // storage.local — re-enroll secret
// The server-ASSIGNED instance id, learned from a successful hello_ack (the client does
// not self-report its id, §2). Durable so the popup/startpage can name the
// rule target + filter own tabs even while the MV3 worker is cold.
export const INSTANCE_ID_KEY = "instanceId"; // storage.local — server-assigned id
// Operator-entered settings. The address and the instance NAME are per-profile (a
// universal build has no generator to stamp them). The enroll CODE is the ~10-min window
// code the operator reads off /admin and types once to enrol.
export const SERVICE_ADDRESS_KEY = "serviceAddress"; // storage.local — wss/ws service URL
// The name this browser asks to be known by: it becomes the `instances` PRIMARY KEY
// verbatim on a successful enrol. Hence the charset below rather than free text: the
// id travels into URLs, metric labels and the operator console.
export const INSTANCE_NAME_KEY = "browserName"; // storage.local — the proposed instance_id
// The charset/length the service enforces (src/ext/protocol.py INSTANCE_ID_RE). Checked
// in the options page BEFORE sending so the refusal is immediate and local; the service
// re-checks it and answers `enroll_rejected{reason:"bad_id"}` for a client that skipped
// its own gate. Duplicated deliberately (the options page is loaded raw under the
// extension_pages CSP and imports nothing) — test/options.test.js runs both over the
// same table so they cannot drift.
export const INSTANCE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const ENROLL_CODE_KEY = "enrollCode"; // storage.local — the window code (transient input)

// There is deliberately no re-registration INTERVAL here, and no re-registration STATE
// either. An enroll_request is answered on the spot — `enroll_accepted` or
// `enroll_rejected` — so there is no window in which the client believes a request is
// waiting somewhere. It re-sends only while it still has a staged code and is not yet
// enrolled, which the alarm already covers; recovery from a closed window is an operator
// step (open a new one, type the new code), not a client retry.

// Durable enrollment facts, the SINGLE source getEnrollState reads (the in-memory
// helloAcked is useless at page open — the worker is cold). Shape:
//   { requestPending: bool, approved: bool, quarantined: bool, lastVerdict: str|null }
export const ENROLL_STATE_KEY = "enrollState"; // storage.local — durable enroll facts

// The four enroll states getEnrollState resolves to (§7). Only these are authoritative
// from the SW branch; actual connectivity stays with /api/state on the startpage.
// There is no `pending` state: an enroll_request is accepted or refused on the spot, and a
// refusal leaves needs-enroll with its REASON surfaced.
export const ENROLL_NEEDS = "needs-enroll"; // no secret yet, or the last attempt was refused
export const ENROLL_APPROVED = "approved"; // enrolled: the service assigned this id
export const ENROLL_REVOKED = "revoked"; // server said `revoked` — secret wiped
export const ENROLL_QUARANTINED = "quarantined"; // server said `unknown_instance` post-approval

// hello_ack{ok:false}.error.code verdicts the client ACTS on (§7). Mirror the
// service-side strings in src/ext/protocol.py (REJECT_REVOKED / REJECT_UNKNOWN).
export const VERDICT_REVOKED = "revoked";
export const VERDICT_UNKNOWN = "unknown_instance";
// The single JS & Debugger opt-in checkbox (§12): per-copy, default OFF, lives in
// chrome.storage.local (survives a session, is set from the options page). It is
// the AUTHORITATIVE runtime state — read fresh on every gated verb and reported in
// `hello` — so a copied instance.json cannot smuggle the gate open. It gates BOTH
// execute_js/start_js AND the chrome.debugger (CDP) path (§12). The key keeps the name
// `allowExecuteJs`: renaming it would reset every installed copy's checkbox to OFF.
export const ALLOW_EXECUTE_JS_KEY = "allowExecuteJs";
// The last known /ext connection facts (§6 `get_connection_state`), kept in
// chrome.storage.session: an MV3 worker dies between events, so an in-memory-only
// `lastSeenAt` would read as "never" on every cold start — the startpage would show
// a healthy instance as never-connected. Session storage dies with the browser,
// which is exactly the lifetime of these facts.
export const CONNECTION_STATE_KEY = "connectionState";

// The reconnect alarm name.
export const RECONNECT_ALARM = "ext-reconnect";
export const TICK_ALARM = "ext-tick";

// --- Command verbs (§6 "Команды (сервис → расширение)") ---------------------
// The `command` field of a service->extension command frame. Mirrors the
// service-side CMD_* strings in src/ext/protocol.py — the two sides MUST agree.
export const CMD_OPEN_TAB = "open_tab";
export const CMD_CLOSE_TAB = "close_tab";
export const CMD_GET_TAB = "get_tab";
export const CMD_FOCUS_TAB = "focus_tab";
// Raise a window to the foreground by id, touching nothing inside it (§6).
export const CMD_FOCUS_WINDOW = "focus_window";
export const CMD_NAVIGATE_TAB = "navigate_tab";
// Download a url THROUGH THE BROWSER (chrome.downloads) using the instance's session cookies —
// which gets past the 403 / anti-bot a plain curl hits — and save it to the browser's download
// dir, answering the on-disk path. FIXED-function like navigate_tab: `url` is DATA, never source
// spliced into a page eval, so NO execute_js checkbox and NO js_audit row. It is still pause-gated
// on the service side and carries the http/https edge guard, like every verb that reaches the
// browser. The remote server cannot write the laptop's disk and bytes-over-MCP would bloat the
// agent's context, so chrome.downloads is the only mechanism that lands the file locally.
export const CMD_DOWNLOAD_FILE = "download_file";
export const CMD_MERGE_WINDOWS = "merge_windows";
export const CMD_EXECUTE_JS = "execute_js";
// CDP twin of execute_js: run the code via a TRANSIENT chrome.debugger attach ->
// Runtime.evaluate -> detach (the DevTools-console path), which is NOT subject to the
// page's CSP `script-src` `'unsafe-eval'`. Use it on pages where execute_js's indirect
// eval is blocked (Fastmail, GitHub, many banks). Same "JS & Debugger" checkbox gate,
// same §12 audit; runs in the page's default (MAIN) execution context only.
export const CMD_EXECUTE_JS_DEBUGGER = "execute_js_debugger";
// Move ONE tab to a window/position inside THIS browser. Relocation BETWEEN
// browsers is an open+close pair (§7) — that works only because the instances are
// separate processes; between the windows of one instance there was nothing at
// all, though `chrome.tabs.move` has been in use here since merge_windows.
export const CMD_MOVE_TAB = "move_tab";
// Read a page's text, and wait for a page condition. Both inject a FIXED function that
// is committed into this bundle and known at build time — NOT arbitrary code — so
// neither is gated by the execute_js checkbox and neither writes a js_audit row (§12's
// argument is "усечённый код нереконструируем", and there is nothing to reconstruct
// here). Every OTHER gate still applies: session check, the service-side pause/stop and
// revoke checks, and the http/https edge guard on the target tab.
export const CMD_GET_TEXT = "get_text";
export const CMD_WAIT_FOR = "wait_for";
// Set the value of a controlled (React/Vue) input in ONE call: the NATIVE prototype value
// setter (which bypasses React's value-tracker — a plain `el.value = …` is reverted on the
// next render) followed by bubbling `input`/`change`, plus `contenteditable` coverage.
// FIXED-function like get_text/wait_for: `selector` and `value` are DATA — fed to
// querySelector and to the value assignment, never source spliced into a page eval — so it
// carries NO execute_js checkbox and writes NO js_audit row. But it is a MUTATION (it writes
// into the page AS THE USER), so the SERVICE side gates it behind the pause/stop switch, exactly
// like every verb that reaches the browser.
export const CMD_SET_INPUT = "set_input";
// Fixed-function click twin of set_input: `selector` is DATA fed to querySelector (never source
// spliced into a page eval), so it carries NO execute_js checkbox and writes NO js_audit row. It
// IS a MUTATION (it clicks the page as the user), so the SERVICE side gates it behind the
// pause/stop switch, exactly like set_input; the extension applies the same http/https edge guard.
// Works on CSP-locked pages (accounts.spotify.com forbids eval) because the click is a
// chrome.scripting injection, which is not subject to the page's `script-src` — its whole reason.
export const CMD_CLICK = "click";
// Scroll a tab until the element count for a selector stops growing (or a target /
// deadline is hit). FIXED-function like get_text/wait_for: its parameters are selectors
// and a direction — DATA fed to querySelector/scrollTop, never source spliced into a
// page eval — so it carries NO execute_js checkbox and writes NO js_audit row. The
// scheduler is the SERVICE WORKER's loop (a fresh chrome.scripting inject per step, like
// wait_for/pollUntil): pacing survives a page throttling its own timers.
export const CMD_SCROLL_UNTIL = "scroll_until";
// The Job-API pair (fire arbitrary code into a page global, then poll it):
//   - start_js carries ARBITRARY caller code, so it is behind the execute_js checkbox +
//     a js_audit row, EXACTLY like execute_js (§12). It wraps the code
//     in an async IIFE that stashes {state,value|message} under window.__curatorJobs[jobId]
//     and returns {jobId} WITHOUT awaiting the promise.
//   - poll_job is a FIXED read of that global (readJobInWorld takes only the jobId as
//     DATA), so — like get_text — no checkbox, no audit row. Job state lives IN THE PAGE
//     and dies with the tab (reload/discard/close): ergonomics, not durability.
export const CMD_START_JS = "start_js";
export const CMD_POLL_JOB = "poll_job";
// A chrome.debugger (CDP) verb (§12). It toggles
// `Emulation.setFocusEmulationEnabled`, which makes a BACKGROUND tab behave as focused
// (no timer throttling) WITHOUT taking the screen from the human. STATEFUL by nature: the
// emulation holds ONLY while the debugger stays attached, so enable = attach + command +
// KEEP attached, and disable = command(false) + detach. Gated by the single JS & Debugger
// checkbox (ALLOW_EXECUTE_JS_KEY) at the edge. It carries NO arbitrary code and writes NO
// js_audit row — focus emulation exfiltrates nothing, it only fakes focus.
export const CMD_SET_FOCUS_EMULATION = "set_focus_emulation";
// Network capture (§12) — a data-bearing verb down the chrome.debugger path. `start_ws_capture`
// joins the tab's shared debugger session and turns on `Network.*` event delivery so the
// extension buffers a tab's WS frames AND its HTTP requests; `read_ws_frames` drains the frames
// to the agent; `stop_ws_capture` disables the domain and releases the session. Because the
// capture carries PAGE DATA out (a messenger's conversation — phones, sums, addresses), start
// is gated by the SAME single JS & Debugger checkbox as execute_js AND writes a js_audit
// row (unlike set_focus_emulation, which fakes focus and exfiltrates nothing). read is a
// FIXED, draining read of the already-authorised buffer (no second audit) but is size-capped
// for privacy; stop is pure idempotent teardown. A second `start_ws_capture` on a capturing tab
// is `precondition_failed`; focus emulation, viewport and trace share the session with it.
export const CMD_START_WS_CAPTURE = "start_ws_capture";
export const CMD_READ_WS_FRAMES = "read_ws_frames";
export const CMD_STOP_WS_CAPTURE = "stop_ws_capture";
// Wake a DISCARDED tab (unloaded from memory, see ERR_TAB_DISCARDED). wake_tab reloads it (a reload re-materialises a discarded
// tab) and waits for `status:complete`. A FIXED action, not arbitrary code — no execute_js
// checkbox, no js_audit row (like navigate_tab). Answers {wasDiscarded} so the caller learns
// whether it was a real wake or a plain reload of an already-live tab — wake_tab ALWAYS reloads,
// so on a live tab it loses page state, it is not a no-op.
export const CMD_WAKE_TAB = "wake_tab";
// Capture a tab's pixels — an ORDINARY read verb, the picture twin of get_text (get_text reads
// the same page as text, uncropped and unaudited). HYBRID by the target's focus: an ACTIVE tab is
// snapped cheaply with `chrome.tabs.captureVisibleTab` (no debugger, no js_audit row, no OS focus
// taken); a BACKGROUND tab — or any tab that already has a debugger session (an emulated viewport
// shows only there) — goes through chrome.debugger `Page.captureScreenshot` (a TRANSIENT owner of
// the tab's shared session: it attaches only when no session exists and never holds it), which
// rides the SAME single JS & Debugger checkbox as execute_js. `selector` is OPTIONAL: absent, the whole visible frame; present, a crop to the
// element's bounding box (cheap path via OffscreenCanvas, debugger path via a native CDP clip). It
// is a one-shot READ like get_text, so it is NOT on the audit allowlist and writes NO js_audit row.
export const CMD_SCREENSHOT = "screenshot";
// The HTTP half of the capture start_ws_capture opens (§12): the same `Network.*` delivery also
// records the tab's requests. `list_network_requests` is a NON-draining read of that in-memory
// buffer (rows without headers, newest that fit maxBytes); `get_network_request` returns one full
// record plus its response body, fetched with `Network.getResponseBody` on the live session. Neither
// writes a js_audit row — the channel was audited once, at start_ws_capture.
export const CMD_LIST_NETWORK_REQUESTS = "list_network_requests";
export const CMD_GET_NETWORK_REQUEST = "get_network_request";
// Emulate a viewport size on a tab via `Emulation.setDeviceMetricsOverride` (§12), held on the
// tab's shared debugger session; width and height both absent clear the override and release it.
// Same JS & Debugger checkbox as set_focus_emulation, no arbitrary code, no js_audit row.
export const CMD_SET_VIEWPORT = "set_viewport";
// Performance trace (§12). `start_trace` runs `Tracing.start` on the tab's shared debugger session
// and is DATA-BEARING (the trace carries the page's URLs, script names and screenshots), so the
// service audits it like start_ws_capture. `stop_trace` ends it, reads the trace stream and saves
// the JSON into the browser's download dir via chrome.downloads, answering the on-disk path.
export const CMD_START_TRACE = "start_trace";
export const CMD_STOP_TRACE = "stop_trace";

// How often `wait_for` (and navigate_tab's waitUntil) re-tests its condition. 250 ms is
// the usual "fast enough to feel instant, cheap enough to run for 30 s" compromise: at
// the 30 s ceiling that is ~120 polls, each one `chrome.tabs.get` or one injected
// one-liner. The SERVICE budget for such a command must exceed the poll deadline, or the
// command times out on the wire before the page condition can resolve — see
// src/mcpiface/tools.py `_wait_budget_ms`.
export const WAIT_POLL_MS = 250;

// How many CONSECUTIVE polls of "nothing here suggests a navigation at all" end
// navigate_tab's commit gate anyway (see `navigationCommitted` in commands.js for the hole
// this closes). Expressed in polls, not milliseconds, because it is a count of OBSERVATIONS
// the browser failed to produce, not a duration. Three is deliberate: one `tabs.get` round
// trip is all a browser needs to expose `pendingUrl` or a `loading` status, and three
// quiet polls cost 750 ms at WAIT_POLL_MS.
//
// ⚠️ A short `timeoutMs` removes the grace: the first poll sits behind the 250 ms pre-pause,
// so a deadline of 2×WAIT_POLL_MS or less never reaches the third poll (500 ms answers
// `matched:false`, 501 ms `matched:true`). navigate_tab's MCP description says so too.
export const WAIT_COMMIT_GRACE_POLLS = 3;

// The extension's OWN ceiling on how long a wait may occupy this worker, independent of
// whatever `timeoutMs` the service sends. A worker parked in a poll loop is a worker not
// running its tick, and a wait longer than a minute would straddle a TICK_MS period.
//
// This is the HARD ceiling of the pair: the operator's EXECUTE_JS_MAX_TIMEOUT_MS (30 s by
// default) is the knob, and `Settings` refuses a value above this number at startup.
// `tests/test_settings.py` pins the two together (no shared artifact across languages).
export const WAIT_MAX_TIMEOUT_MS = 60000;

// --- Command error codes (§6) -----------------------------------------------
// The `error.code` a failing `response` carries. Mirrors the ERR_* strings in
// src/ext/protocol.py.
export const ERR_STALE_SESSION = "stale_session";
export const ERR_PRECONDITION_FAILED = "precondition_failed";
export const ERR_NO_SUCH_TAB = "no_such_tab";
// The target tab EXISTS but the browser has DISCARDED it — unloaded it from memory to save
// RAM. It still answers `chrome.tabs.get` (with `discarded:true` and its url), so
// it is NOT `no_such_tab`, and its url is usually http/https, so it is NOT the `precondition_failed`
// "wrong scheme" either. Yet every injecting/attaching verb fails on it with the opaque "Extension
// manifest must request permission…" — a message that blames the manifest for a tab that only needs
// waking. Its OWN code so the agent stops fixing the manifest and calls wake_tab (or navigate_tab to
// its url) instead. Read BEFORE the injection from `chrome.tabs.get(tabId)`: `discarded`, or
// `status:"unloaded"` — a tab the browser has not loaded without flagging it discarded fails the
// same way.
export const ERR_TAB_DISCARDED = "tab_discarded";
export const ERR_NO_WINDOW = "no_window";
export const ERR_JS_DISABLED = "js_disabled";
export const ERR_BUSY_DRAGGING = "busy_dragging";
// move_tab refused because the tab is PINNED and the move would cross a window
// boundary (§9). Its own code rather than `precondition_failed`: the agent must be
// able to tell "the owner's do-not-touch shield stopped me, unpin it or move it
// inside its own window" apart from every other precondition, and act on it
// without parsing a message string.
export const ERR_PINNED_CROSS_WINDOW = "pinned_cross_window";
// A debugger verb could not attach the debugger to the target tab (§12): DevTools is open on
// it, or a client other than this extension is already attached — a tab takes ONE debugger
// client, which this extension's own features share. Its own code so the agent can tell
// "unattachable tab" from every other precondition without parsing a message string.
export const ERR_DEBUGGER_ATTACH = "debugger_attach";
// There is deliberately NO extension-side `timeout` code. A waiting verb that reaches its
// deadline answers `ok:true` with `{matched:false, elapsedMs}` — a definite negative from a
// browser that is plainly alive. `timeout` (src/ext/protocol.py) stays what §11 defines it
// as: the SERVICE saying no frame arrived at all, i.e. the state is UNKNOWN and must not be
// blindly retried. One string, one meaning, one producer.
export const ERR_INTERNAL = "internal";
