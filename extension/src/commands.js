// Command dispatcher (§6 "Команды (сервис → расширение)").
//
// A `command {id, sessionId, command, params}` frame arriving on the /ext socket
// is executed here and answered with `response {id, ok, result|error}`
// (`error = {code, message}`). This module owns ONLY the outcome part
// (`{ok, result}` / `{ok, error}`); connection.js stamps `type` + `id` and sends
// it back over the socket.
//
// Two invariants (§6, §12):
//
//   1. The volatile close_tab guards are RE-CHECKED AT THE EDGE, live, against
//      chrome.tabs.get / chrome.windows.getLastFocused / the own activity map —
//      never against the snapshot, which is already minutes old by command time
//      (a 200-tab pass runs for minutes; in that window a background tab can
//      start playing audio, get pinned, be re-viewed, or fall out of idle).
//   2. open_tab / navigate_tab accept ONLY http/https, validated HERE at the
//      edge — otherwise a caller could steer a tab to `data:`/`javascript:` via a
//      rule's canonical_url, bypassing the entire gate built around execute_js.
//
// The module uses the global `chrome` (like activity-map.js / snapshot.js) and
// imports the activity map directly; both are overridable through `ctx` so the
// dispatcher is unit-testable without a browser.

import * as activityMap from "./activity-map.js";
import {
  ALLOW_EXECUTE_JS_KEY,
  CMD_OPEN_TAB,
  CMD_CLOSE_TAB,
  CMD_GET_TAB,
  CMD_FOCUS_TAB,
  CMD_FOCUS_WINDOW,
  CMD_NAVIGATE_TAB,
  CMD_DOWNLOAD_FILE,
  CMD_MERGE_WINDOWS,
  CMD_EXECUTE_JS,
  CMD_EXECUTE_JS_DEBUGGER,
  CMD_MOVE_TAB,
  CMD_GET_TEXT,
  CMD_SET_INPUT,
  CMD_CLICK,
  CMD_WAIT_FOR,
  CMD_SCROLL_UNTIL,
  CMD_START_JS,
  CMD_POLL_JOB,
  CMD_SET_FOCUS_EMULATION,
  CMD_START_WS_CAPTURE,
  CMD_READ_WS_FRAMES,
  CMD_STOP_WS_CAPTURE,
  CMD_WAKE_TAB,
  CMD_SCREENSHOT,
  CMD_LIST_NETWORK_REQUESTS,
  CMD_GET_NETWORK_REQUEST,
  CMD_SET_VIEWPORT,
  CMD_START_TRACE,
  CMD_STOP_TRACE,
  ERR_STALE_SESSION,
  ERR_PRECONDITION_FAILED,
  ERR_NO_SUCH_TAB,
  ERR_TAB_DISCARDED,
  ERR_NO_WINDOW,
  ERR_JS_DISABLED,
  ERR_BUSY_DRAGGING,
  ERR_PINNED_CROSS_WINDOW,
  ERR_DEBUGGER_ATTACH,
  ERR_INTERNAL,
  WAIT_POLL_MS,
  WAIT_COMMIT_GRACE_POLLS,
  WAIT_MAX_TIMEOUT_MS,
} from "./constants.js";

// --- small helpers ----------------------------------------------------------

function ok(result) {
  return { ok: true, result: result || {} };
}

function fail(code, message) {
  return { ok: false, error: { code, message: message || code } };
}

// http/https ONLY (§12). A non-string, an unparseable value, or any other scheme
// (`data:`, `javascript:`, `chrome:`, `file:`, `blob:` …) is rejected at the
// edge so the execute_js gate cannot be smuggled past via a tab URL.
export function isHttpUrl(url) {
  if (typeof url !== "string") return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "http:" || u.protocol === "https:";
}

// A tab is ASLEEP when it exists but holds no loaded document: DISCARDED (the browser unloaded
// it from memory, `discarded:true`) or `status:"unloaded"` without that flag — not loaded yet, or
// its renderer is gone. Either way `chrome.tabs.get` answers with its url, but injecting into it or
// attaching the debugger fails with an opaque "Extension manifest must request permission…"
// error that blames the manifest for a tab that only needs waking.
function isAsleep(tab) {
  return !!tab && (!!tab.discarded || tab.status === "unloaded");
}

// Every verb that injects or attaches refuses an asleep tab with `tab_discarded` first — a code
// the agent can act on (wake_tab, or navigate_tab to its url).
//
// Returns a `fail(...)` outcome when `tab` is asleep, else `null` (caller proceeds). Placed
// AFTER the existence check (a thrown `tabs.get` is `no_such_tab`) and BEFORE `isHttpUrl`, so the
// honest "it's not loaded" is not hidden behind the scheme guard.
function discardedFail(tab, tabId) {
  if (isAsleep(tab)) {
    return fail(
      ERR_TAB_DISCARDED,
      `tab ${tabId} is not loaded (discarded, not loaded yet, or its renderer is gone);` +
        `wake it with wake_tab (or navigate_tab to its url) before injecting`,
    );
  }
  return null;
}

// --- injected function bodies ------------------------------------------------
//
// EVERY function below is injected into a page by chrome.scripting, which serializes it
// TO SOURCE. So each MUST be top-level and closure-free: it cannot capture a module
// import, a module constant, or anything else from this file. Inner helpers declared
// INSIDE the function are fine — they travel with the source.
//
// They are exported ONLY so the tests can call them directly against a DOM double: the
// chrome mock's `scripting.executeScript` returns a canned value without ever running the
// function, so an un-exported injected body is untestable.
//
// THE SPLIT THAT MATTERS (§12): `evalInWorld` carries ARBITRARY code and is therefore
// behind the execute_js checkbox + a js_audit row. `readTextInWorld` and
// `matchInWorld` are FIXED — committed here, known at build time, taking only a selector
// or a substring — so there is nothing to reconstruct after the fact and they are NOT
// behind that gate and write NO audit row. They are still subject to every other gate: the
// session check above, the service-side pause/stop and revoke checks, and the http/https
// edge guard on the target tab.

// The body injected into the target world by execute_js.
//
// `awaitPromise` (default false) buys the two KEYWORDS indirect eval cannot parse: a
// top-level `await`, and a top-level `return` (a SyntaxError in eval). It is NOT what
// makes async code work in general — chrome.scripting awaits a promise the injected
// function returns, so `fetch(u).then(r => r.json())` resolves on the default path.
// Reach for the flag when the snippet wants to WRITE `await`/`return`.
//
// AsyncFunction, not `new Function("(async()=>{" + source + "})()")`: string-splicing the
// source into a wrapper breaks on a source whose last line is a `//` comment — the
// appended `})()` lands inside that comment and the whole thing is a SyntaxError. The
// constructor takes the body verbatim and supplies the braces itself.
//
// It is compiled in TWO STEPS, the strategy a REPL uses, because the constructor makes the
// source the function BODY, which throws an expression's completion value away (null for
// `document.title`). So: EXPRESSION first, statements as fallback.
export function evalInWorld(source, awaitPromise) {
  // chrome.scripting structured-clones the result on its way out of the page, and a value
  // that cannot be cloned — a DOM node, a function, a circular object, a Window — becomes
  // a silent `null`. That reads exactly like "the code returned null", which is the single
  // most confusing failure this verb has. Name it instead.
  const describe = (v) => {
    // A PROMISE is CHAINED, never cloned — and this test must come BEFORE the probe.
    // chrome.scripting awaits a returned promise, but structuredClone throws on one, so
    // the probe goes on the resolved value — the one that actually crosses the boundary.
    //
    // The `.then` read is guarded for the same reason the `.constructor` read below is: an
    // exotic proxy can throw on property access. A throw here just falls through to the
    // probe, which is already wrapped.
    let thenable = false;
    try {
      thenable =
        !!v && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";
    } catch {
      thenable = false;
    }
    if (thenable) return v.then(describe);
    // MAIN world shares the page's globals, and a page can delete structuredClone. Without
    // this guard the probe would throw for EVERY value and report each one unserializable —
    // turning a diagnostic into a fabrication. No probe available => say nothing, which is
    // exactly today's behaviour.
    if (typeof structuredClone !== "function") return v;
    try {
      structuredClone(v);
      return v;
    } catch {
      let kind = typeof v;
      try {
        if (v && v.constructor && v.constructor.name) kind = v.constructor.name;
      } catch {
        // An exotic proxy can throw on `.constructor`; `typeof` is still an answer.
      }
      let preview = "";
      try {
        preview = String(v).slice(0, 200);
      } catch {
        preview = "<unstringifiable>";
      }
      return { __unserializable: kind, preview };
    }
  };
  if (!awaitPromise) {
    // Indirect eval. A result that cannot be cloned names itself via describe().
    // eslint-disable-next-line no-eval
    return describe((0, eval)(source));
  }
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  // Step 1 — compile the source as an EXPRESSION, so its completion value survives
  // (`document.title` answers the title, not null). The trailing NEWLINE before `)` is
  // load-bearing: a source ending in a `//` comment would otherwise swallow the closing
  // paren — the same hazard that rules out splicing an IIFE, one wrapper layer down.
  //
  // Step 2 — retry the expression with trailing whitespace and semicolons stripped:
  // `document.title;` is a SyntaxError inside the parens. Trimming `;` cannot change an
  // expression's value, and real multi-statement code still fails here and reaches step 3.
  // The trailing NEWLINE matters for the same reason as in step 1.
  //
  // Step 3 — a SyntaxError from BOTH expression attempts means it was never an expression
  // (`const r = await f(); return r.status`), so compile the ORIGINAL, untouched source as
  // the BODY, where writing `return` is the agent's job. Only a SyntaxError falls back: any
  // other constructor failure is real and must surface. Compiling up to three times is free
  // of side effects — no step RUNS the code.
  let fn;
  try {
    fn = new AsyncFunction(`return (${source}\n);`);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    try {
      fn = new AsyncFunction(`return (${source.replace(/[\s;]+$/, "")}\n);`);
    } catch (e2) {
      if (!(e2 instanceof SyntaxError)) throw e2;
      fn = new AsyncFunction(source);
    }
  }
  // Returning the promise is what makes chrome.scripting await it.
  return fn().then(describe);
}

// The body injected by get_text. Returns `{found, text, totalBytes, truncated?}`.
//
// `found:false` (a selector that matched nothing) is NOT an empty string: an empty string
// reads as "the page is blank", which is a different fact and would send the agent
// debugging the page instead of its selector.
//
// The cut happens HERE, not only on the service, for two reasons: this side is the only
// one that knows the TRUE size (so `totalBytes` is honest rather than "the size of what
// we already truncated"), and a 10 MB innerText never has to cross the socket at all.
export function readTextInWorld(selector, maxBytes) {
  let el;
  if (selector) {
    try {
      el = document.querySelector(selector);
    } catch (e) {
      // A malformed selector (`#a:has(>`) is the CALLER's typo. Unreported it escapes the
      // injection as a rejected promise and reaches the agent as `internal` — a code that
      // says "our bug", sending them to read our logs instead of their selector. Carried
      // back as a VALUE because a throw is indistinguishable from a torn-down frame.
      if (e && e.name === "SyntaxError") {
        return { found: false, badSelector: true, message: String((e && e.message) || e) };
      }
      throw e;
    }
  } else {
    el = document.body;
  }
  if (!el) return { found: false, text: "", totalBytes: 0 };
  const text = el.innerText ?? "";
  const bytes = new TextEncoder().encode(text);
  const limit = typeof maxBytes === "number" && maxBytes > 0 ? maxBytes : 0;
  if (!limit || bytes.length <= limit) {
    return { found: true, text, totalBytes: bytes.length };
  }
  // Cut on a CHARACTER boundary. Slicing the byte array can land mid-sequence, and a
  // plain decode of that would end the text in U+FFFD; `{stream:true}` holds back the
  // incomplete trailing sequence instead (the decoder is discarded, so it is never
  // flushed). Costs at most 3 dropped bytes, never a mojibake tail.
  const cut = new TextDecoder("utf-8").decode(bytes.slice(0, limit), { stream: true });
  return { found: true, text: cut, totalBytes: bytes.length, truncated: true };
}

// The body injected by set_input. FIXED like readTextInWorld (§12): `selector` and `value`
// are DATA — one goes to querySelector, the other to a value assignment — nothing is spliced
// into an eval, so this verb needs no execute_js checkbox and writes no js_audit row. It is
// still a MUTATION, which the SERVICE side gates behind the pause switch (see set_input in
// tools.py); the extension applies the usual session + http/https edge guards.
//
// Returns a VALUE for every outcome (never a throw, same reason as readTextInWorld — a throw
// is indistinguishable from a torn-down frame): `{badSelector, message}` for a selector that
// does not parse, `{found:false}` for one that matches nothing, `{notEditable:true}` for an
// element that is neither a form field nor contenteditable, `{unsupportedType, inputType}` for
// a non-text <input> subtype (checkbox/radio/file/buttons), and `{ok:true, kind}` on success.
export function setInputInWorld(selector, value) {
  let el;
  try {
    el = document.querySelector(selector);
  } catch (e) {
    // A malformed selector is the CALLER's typo, carried back as a value so the dispatcher
    // can map it to precondition_failed rather than let it escape as `internal`.
    if (e && e.name === "SyntaxError") {
      return { badSelector: true, message: String((e && e.message) || e) };
    }
    throw e;
  }
  if (!el) return { found: false };
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    // set_input writes TEXT-LIKE fields only. Non-text <input> subtypes must be REFUSED, not
    // written: `file` throws a SecurityError from the native value setter (a scripted value is
    // a forgery risk the engine forbids), and `checkbox`/`radio` ignore `value` entirely — the
    // state lives in `checked`, so a `value` write is a visual no-op reported as success — while
    // `submit`/`reset`/`button`/`image` carry a label, not a field. Everything else (text,
    // email, password, search, url, tel, number, date, hidden, …) and every <textarea> is a
    // text-like field and proceeds through the native setter below.
    if (el instanceof HTMLInputElement) {
      const unsupportedInputTypes = ["file", "checkbox", "radio", "submit", "reset", "button", "image"];
      if (unsupportedInputTypes.includes(el.type)) {
        return { unsupportedType: true, inputType: el.type };
      }
    }
    // React (and Vue) wrap the element's `value` with their own tracker and REVERT a direct
    // `el.value = …` on the next render, because they never saw the change. Writing through
    // the element's NATIVE prototype setter, then dispatching a BUBBLING `input` event, is
    // exactly what a real keystroke does — the framework's onChange sees it and commits.
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, String(value));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, kind: "input" };
  }
  if (el.isContentEditable) {
    // Base coverage for ordinary contenteditable / textbox composers: focus, replace the
    // text, and fire a bubbling InputEvent so a listener that mirrors the DOM into its model
    // updates. HONEST LIMIT: rich editors (Slate / ProseMirror / Draft) keep their model
    // SEPARATE from the DOM and rebuild it from their own state, so they may DISCARD this
    // write; set_input does not attempt to drive their internal APIs.
    el.focus();
    el.textContent = String(value);
    el.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(value) }),
    );
    return { ok: true, kind: "contenteditable" };
  }
  return { notEditable: true };
}

// The body injected by click. FIXED like setInputInWorld (§12): `selector` is DATA handed to
// querySelector, nothing is spliced into an eval, so this verb needs no execute_js checkbox and
// writes no js_audit row. It is still a MUTATION, which the SERVICE side gates behind the pause
// switch (see click in tools.py); the extension applies the usual session + http/https edge guards.
// It exists so a button can be pressed on a CSP-locked page (accounts.spotify.com forbids eval):
// a chrome.scripting injection is not subject to the page's `script-src`, exactly like set_input.
//
// The activation sequence dispatches pointerdown/mousedown, then pointerup/mouseup, then calls the
// element's NATIVE `.click()` LAST. The dispatched mouse/pointer events are what React and
// Pointer-Events components listen for (a plain `.click()` alone often does not drive them), while
// the native `.click()` is what fires the real DEFAULT ACTION — link navigation, form submit — that
// a synthetic MouseEvent("click") does not. `.click()` runs last so the default action follows the
// handlers the earlier events already triggered.
//
// A DISABLED control is REFUSED, not clicked: a disabled button swallows the click as a silent
// no-op, so reporting success would be a lie — the same philosophy as set_input refusing a `value`
// write to a checkbox. Returns a VALUE for every outcome (never a throw, same reason as
// setInputInWorld — a throw is indistinguishable from a torn-down frame): `{badSelector, message}`
// for a selector that does not parse, `{found:false}` for one that matches nothing, `{disabled:true}`
// for a disabled control, and `{ok:true}` on success.
export function clickInWorld(selector) {
  let el;
  try {
    el = document.querySelector(selector);
  } catch (e) {
    // A malformed selector is the CALLER's typo, carried back as a value so the dispatcher can map
    // it to precondition_failed rather than let it escape as `internal`.
    if (e && e.name === "SyntaxError") {
      return { badSelector: true, message: String((e && e.message) || e) };
    }
    throw e;
  }
  if (!el) return { found: false };
  // A disabled control ignores a click. Refuse honestly instead of reporting a no-op as success.
  if (el.disabled === true) return { disabled: true };
  const down = { view: window, bubbles: true, cancelable: true, button: 0, buttons: 1 };
  const up = { view: window, bubbles: true, cancelable: true, button: 0, buttons: 0 };
  if (typeof PointerEvent === "function") {
    el.dispatchEvent(new PointerEvent("pointerdown", { ...down, isPrimary: true, pointerType: "mouse" }));
  }
  el.dispatchEvent(new MouseEvent("mousedown", down));
  if (typeof el.focus === "function") el.focus();
  if (typeof PointerEvent === "function") {
    el.dispatchEvent(new PointerEvent("pointerup", { ...up, isPrimary: true, pointerType: "mouse" }));
  }
  el.dispatchEvent(new MouseEvent("mouseup", up));
  // Native .click() LAST — it fires the real default action (nav / submit) after the handlers the
  // dispatched events already ran. Fall back to a synthetic click only if .click() is unavailable.
  if (typeof el.click === "function") el.click();
  else el.dispatchEvent(new MouseEvent("click", up));
  return { ok: true };
}

// The body injected by wait_for's `selector` / `textContains` predicates, and by
// navigate_tab's `waitUntil:'selector'`. Returns `{matched}` — or `{badSelector, message}`
// for a selector that does not parse, which the caller must NOT mistake for "not yet".
export function matchInWorld(selector, textContains) {
  if (selector) {
    try {
      return { matched: !!document.querySelector(selector) };
    } catch (e) {
      // Same reasoning as readTextInWorld, and here it costs more: an injection that
      // THROWS is read by pollUntil as a frame being torn down mid-navigation, so a typo'd
      // selector would poll to the deadline and then report "condition not met" — a whole
      // minute spent to answer the wrong question.
      if (e && e.name === "SyntaxError") {
        return { badSelector: true, message: String((e && e.message) || e) };
      }
      throw e;
    }
  }
  // innerText, not textContent, and the reflow it forces (up to ~240 layouts across a 60 s
  // wait) is the price: textContent also returns text inside `display:none` templates and
  // `<script>`/`<style>` bodies, so an SPA that ships its success banner hidden in the
  // markup would match on the FIRST poll. A wait that returns before the thing is on
  // screen is worse than a slow one — and it also keeps this predicate agreeing with
  // get_text, which is where the agent read the text it is now waiting for.
  const text = (document.body && document.body.innerText) || "";
  return { matched: text.includes(textContains) };
}

// The body injected by screenshot when a `selector` is given. FIXED like readTextInWorld (§12):
// the selector is DATA handed to querySelector, nothing is spliced into an eval, so the verb
// needs no execute_js checkbox and writes no js_audit row.
//
// Returns the element's bounding box in CSS pixels (`getBoundingClientRect`) plus the tab's
// `devicePixelRatio`, so the caller can turn CSS-px coordinates into DEVICE-px ones when it crops
// the captured frame (captureVisibleTab returns device pixels; the CDP clip takes CSS pixels).
// The box is viewport-relative; `pageLeft`/`pageTop` (the visual viewport's page offset) are what
// the debugger path adds, because the CDP clip is document-relative — puppeteer's
// ElementHandle.screenshot does the same. A
// malformed selector comes back as a `{badSelector, message}` VALUE and a selector that matched
// nothing as `{found:false}` — never a throw, same reason as readTextInWorld: a thrown injection
// is indistinguishable from a torn-down frame.
export function rectInWorld(selector) {
  let el;
  try {
    el = document.querySelector(selector);
  } catch (e) {
    if (e && e.name === "SyntaxError") {
      return { found: false, badSelector: true, message: String((e && e.message) || e) };
    }
    throw e;
  }
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  const vv = window.visualViewport;
  return {
    found: true,
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    devicePixelRatio: window.devicePixelRatio || 1,
    pageLeft: vv ? vv.pageLeft : window.scrollX,
    pageTop: vv ? vv.pageTop : window.scrollY,
  };
}

// The body injected by scroll_until on EVERY step. FIXED like readTextInWorld/matchInWorld
// (§12): `countSelector` / `containerSelector` are DATA handed to querySelector(All) and
// `direction` is one of two literals — nothing is spliced into an eval — so this verb needs
// no execute_js checkbox and writes no js_audit row.
//
// Scrolls the target (a container element, or the document viewport when
// `containerSelector` is null) to the far end for the direction, then answers
// `{count}` = how many `countSelector` matches the page now holds. A malformed selector is
// reported as a `{badSelector, message}` VALUE, never a throw — same reason as matchInWorld:
// the scroll_until loop reads a thrown injection as a frame being torn down and would poll
// to the deadline, turning a typo into a full budget spent on the wrong question. A
// `containerSelector` that matched nothing is `{noContainer}`, distinct from a bad selector.
//
// It also answers `top` / `atBottom`: where the scroller stood BEFORE this step moved
// it, i.e. the settled result of the previous step plus whatever loaded since — a read right
// after the assignment would see a smooth-scrolling page that has not moved yet.
export function scrollAndCountInWorld(containerSelector, direction, countSelector) {
  const up = direction === "up";
  let top = 0;
  let atBottom = false;
  const measure = (el) => {
    top = el.scrollTop;
    // 1px slack: a zoomed page reports fractional positions.
    atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  };
  if (containerSelector) {
    let scroller;
    try {
      scroller = document.querySelector(containerSelector);
    } catch (e) {
      if (e && e.name === "SyntaxError") {
        return { badSelector: true, message: String((e && e.message) || e) };
      }
      throw e;
    }
    if (!scroller) return { noContainer: true };
    measure(scroller);
    // up => history/chat feeds load OLDER items by pulling to the top; down => the ordinary
    // infinite feed grows off the bottom.
    scroller.scrollTop = up ? 0 : scroller.scrollHeight;
  } else {
    // The whole document. `scrollingElement` (documentElement fallback) owns `scrollTop`;
    // `window.scrollTo` is the same move on the window, and doing both covers pages where
    // one path is a quirks-mode no-op.
    const doc = document.scrollingElement || document.documentElement;
    if (doc) measure(doc);
    const target = up ? 0 : doc ? doc.scrollHeight : 0;
    if (doc) doc.scrollTop = target;
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, target);
    }
  }
  let count;
  try {
    count = document.querySelectorAll(countSelector).length;
  } catch (e) {
    if (e && e.name === "SyntaxError") {
      return { badSelector: true, message: String((e && e.message) || e) };
    }
    throw e;
  }
  return { count, top, atBottom };
}

// The body injected by start_js. THIS is the arbitrary-code path (§12): `source` is the
// caller's code, which is precisely why start_js — like execute_js — is behind the
// execute_js checkbox + a js_audit row on the service. The body itself is
// fixed and committed; what it COMPILES is not.
//
// It wraps `source` in an async IIFE and does NOT await it: the result of executeScript is
// `{jobId}`, returned at once, while the promise runs on in the page and settles the job
// record under `window.__curatorJobs[jobId]` to `{state:'done', value}` or
// `{state:'error', message}`. `poll_job` (readJobInWorld) reads that record later.
//
// `source` is compiled the SAME three ways as evalInWorld's await_promise path — expression
// first (so a bare `fetch(u)` answers its value), then the trimmed expression (so a trailing
// `;` does not lose it), then the untouched body (where writing `return` is the caller's
// job). The describe() probe names a value structuredClone cannot carry out of the page,
// instead of storing a silent null. Both helpers are inlined because an injected function is
// serialized to source and cannot capture evalInWorld from this module.
export function startJobInWorld(jobId, source) {
  const describe = (v) => {
    // v is ALREADY the awaited value (the IIFE below awaits fn()), so — unlike evalInWorld —
    // there is no promise to chain here, only the clone probe. MAIN world can delete
    // structuredClone; with no probe available, say nothing rather than fabricate.
    if (typeof structuredClone !== "function") return v;
    try {
      structuredClone(v);
      return v;
    } catch {
      let kind = typeof v;
      try {
        if (v && v.constructor && v.constructor.name) kind = v.constructor.name;
      } catch {
        // An exotic proxy can throw on `.constructor`; `typeof` is still an answer.
      }
      let preview = "";
      try {
        preview = String(v).slice(0, 200);
      } catch {
        preview = "<unstringifiable>";
      }
      return { __unserializable: kind, preview };
    }
  };
  // The job record exists from HERE ON, whatever happens next: `running` is written BEFORE
  // compilation so that a syntactically broken `source` cannot leave start_js with NO record.
  // Invariant: after start_js the record ALWAYS exists (running/error), so poll_job reports
  // `unknown` ONLY on real page-state loss (reload/discard/close/wrong id), never on a
  // compile failure.
  window.__curatorJobs = window.__curatorJobs || {};
  window.__curatorJobs[jobId] = { state: "running" };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let fn;
  try {
    // The three compile forms (see the block comment above), now INSIDE this try so the last
    // one throwing on garbage `source` is caught here instead of escaping the function.
    try {
      fn = new AsyncFunction(`return (${source}\n);`);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      try {
        fn = new AsyncFunction(`return (${source.replace(/[\s;]+$/, "")}\n);`);
      } catch (e2) {
        if (!(e2 instanceof SyntaxError)) throw e2;
        fn = new AsyncFunction(source);
      }
    }
  } catch (e) {
    // Every form failed to compile: downgrade the job to an HONEST error and return normally.
    // Throwing OUT of the injected function would leave the running record unsettled — and
    // for garbage that never even parses, poll_job must say `error`, not `unknown`.
    window.__curatorJobs[jobId] = { state: "error", message: String((e && e.message) || e) };
    return { jobId };
  }
  (async () => {
    try {
      const v = await fn();
      window.__curatorJobs[jobId] = { state: "done", value: describe(v) };
    } catch (e) {
      window.__curatorJobs[jobId] = { state: "error", message: String((e && e.message) || e) };
    }
  })();
  return { jobId };
}

// The body injected by poll_job. FIXED (takes only the jobId as DATA), so — like get_text —
// no checkbox and no audit row. Reads the record start_js stashed under
// `window.__curatorJobs[jobId]`.
//
// `state:"unknown"` (no global, or no such key) is a DISTINCT, honest signal from
// `"running"`: it means the page-resident state is GONE — the tab reloaded/discarded/closed,
// or the id is wrong — not that the job is still working. The value/message already carry
// describe()'s output from start_js, so they are serializable here.
export function readJobInWorld(jobId) {
  const jobs = typeof window !== "undefined" ? window.__curatorJobs : undefined;
  if (!jobs || !Object.prototype.hasOwnProperty.call(jobs, jobId)) {
    return { state: "unknown" };
  }
  const rec = jobs[jobId] || {};
  const out = { state: typeof rec.state === "string" ? rec.state : "unknown" };
  if ("value" in rec) out.value = rec.value;
  if ("message" in rec) out.message = rec.message;
  return out;
}

// --- the dispatcher ---------------------------------------------------------

// Execute one command frame. `ctx`:
//   - sessionId: the extension's CURRENT session epoch (§5). A frame whose
//     sessionId differs was minted by a dead session and addresses foreign tabs.
//   - now:  () => ms  (injectable clock; defaults to Date.now)
//   - map:  the activity-map module (injectable for tests)
//   - sleep: (ms) => Promise (injectable timer, for the polling verbs — a test that
//     drives wait_for must be able to advance its clock without spending real seconds)
// Returns `{ok, result}` or `{ok, error:{code, message}}`. Never throws — an
// unexpected failure becomes `{ok:false, error:{code:'internal'}}`.
export async function dispatchCommand(frame, ctx = {}) {
  const nowFn = ctx.now || (() => Date.now());
  const map = ctx.map || activityMap;
  const sleep = ctx.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const sessionId = ctx.sessionId;
  if (!frame || typeof frame !== "object") {
    return fail(ERR_INTERNAL, "empty command frame");
  }
  const command = frame.command;
  const params = frame.params || {};

  // SESSION CHECK FIRST (§5): a command from a dead session must NOT execute —
  // its tab ids belong to a session whose tabs this extension no longer owns.
  if (frame.sessionId !== sessionId) {
    return fail(ERR_STALE_SESSION, "command session does not match current session");
  }

  try {
    switch (command) {
      case CMD_OPEN_TAB:
        return await openTab(params, nowFn, map);
      case CMD_CLOSE_TAB:
        return await closeTab(params, nowFn, map);
      case CMD_GET_TAB:
        return Array.isArray(params.items) ? await getTabBulk(params) : await getTab(params);
      case CMD_FOCUS_TAB:
        return await focusTab(params);
      case CMD_FOCUS_WINDOW:
        return await focusWindow(params);
      case CMD_NAVIGATE_TAB:
        return await navigateTab(params, nowFn, sleep);
      // Download a url through the browser (chrome.downloads) in this instance's session. A FIXED
      // action (like navigate_tab) — `url` is DATA, no execute_js checkbox, no js_audit row. The
      // deadline rides the injectable `sleep` so a test can drive the overrun without real time.
      case CMD_DOWNLOAD_FILE:
        return await downloadFile(params, nowFn, sleep);
      case CMD_MERGE_WINDOWS:
        return await mergeWindows(params, nowFn, map);
      case CMD_MOVE_TAB:
        return await moveTab(params, nowFn, map);
      case CMD_EXECUTE_JS:
        return await executeJs(params);
      // CSP-bypass twin of execute_js (§12): same JS & Debugger checkbox and same js_audit row
      // (service side), but runs the code via a TRANSIENT chrome.debugger Runtime.evaluate that the
      // page's CSP `unsafe-eval` cannot forbid.
      case CMD_EXECUTE_JS_DEBUGGER:
        return await executeJsDebugger(params);
      // The two FIXED-function verbs (§12): no execute_js checkbox, no js_audit row —
      // see the comment above the injected bodies for why that separation is sound.
      case CMD_GET_TEXT:
        return await getText(params);
      // set_input is FIXED-function too (selector + value are DATA), so no checkbox and no
      // js_audit row — but it is a MUTATION, gated by the service-side pause switch.
      case CMD_SET_INPUT:
        return await setInput(params);
      // click is a fixed-function MUTATION too: no checkbox/audit, pause-gated service-side.
      case CMD_CLICK:
        return await click(params);
      case CMD_WAIT_FOR:
        return await waitFor(params, nowFn, sleep);
      // scroll_until and poll_job are FIXED-function verbs too (§12): selectors/direction
      // and a jobId, all DATA — no execute_js checkbox, no js_audit row.
      case CMD_SCROLL_UNTIL:
        return await scrollUntil(params, nowFn, sleep);
      case CMD_POLL_JOB:
        return await pollJob(params);
      // start_js carries ARBITRARY code, so it goes through the same gate as execute_js —
      // the checkbox here at the edge, and the service's js_audit row before the send.
      case CMD_START_JS:
        return await startJs(params);
      // The first chrome.debugger (CDP) verb (§12): gated by the SAME single
      // JS & Debugger checkbox as execute_js, but carries no arbitrary code and writes no
      // js_audit row (it only fakes focus, exfiltrating nothing).
      case CMD_SET_FOCUS_EMULATION:
        return await setFocusEmulation(params);
      // WebSocket-frame capture (§12). start is DATA-BEARING — the same JS & Debugger
      // checkbox as execute_js, and (service side) a js_audit row before the send. read drains
      // the already-authorised buffer (no second audit); stop is idempotent teardown.
      case CMD_START_WS_CAPTURE:
        return await startWsCapture(params);
      case CMD_READ_WS_FRAMES:
        return await readWsFrames(params);
      case CMD_STOP_WS_CAPTURE:
        return await stopWsCapture(params);
      // The HTTP requests the same capture records (§12): list is a non-draining read of the
      // buffer; get adds one response body over the live session. No audit (start was audited).
      case CMD_LIST_NETWORK_REQUESTS:
        return listNetworkRequests(params);
      case CMD_GET_NETWORK_REQUEST:
        return await getNetworkRequest(params);
      // Viewport emulation (§12): the same checkbox as set_focus_emulation, no audit.
      case CMD_SET_VIEWPORT:
        return await setViewport(params);
      // Performance trace (§12): start is data-bearing (audited service-side); stop saves the
      // trace through chrome.downloads and waits on the injectable `sleep` like download_file.
      case CMD_START_TRACE:
        return await startTrace(params);
      case CMD_STOP_TRACE:
        return await stopTrace(params, nowFn, sleep);
      // Wake a discarded tab: a reload re-materialises it and we wait for load.
      // A FIXED action (like navigate_tab) — no execute_js checkbox, no js_audit row.
      case CMD_WAKE_TAB:
        return await wakeTab(params, nowFn, sleep);
      // Capture a tab's pixels (§6). An ORDINARY read verb — the picture twin of get_text —
      // so the ACTIVE-tab path writes no js_audit row; the BACKGROUND-tab path rides the same
      // JS & Debugger checkbox as execute_js but still writes no row (a one-shot read).
      case CMD_SCREENSHOT:
        return await screenshot(params);
      default:
        return fail(ERR_INTERNAL, `unknown command: ${command}`);
    }
  } catch (e) {
    return fail(ERR_INTERNAL, String((e && e.message) || e));
  }
}

// --- verbs ------------------------------------------------------------------

// §9's window predicate, byte-for-byte the service's own (`_window_mergeable` in
// src/curator/decide.py): type `normal` AND state NOT `fullscreen`. A popup/app/
// devtools window and a fullscreen showcase "are neither folded NOR merged into".
//
// The fullscreen half is not a detail: on macOS a wall dashboard lives as a fullscreen
// window on its own Space (§1). Letting it be a merge TARGET dumps every
// other window's tabs into the showcase — and a window merge is explicitly NOT undoable
// (§9), so there is nothing to restore the layout from. The same predicate keeps a
// curator-opened copy (open_tab) out of that showcase.
//
// A `maximized` window IS eligible: "не fullscreen" is the spec's wording and the
// service's fork note says the same, so a tab step 4 may relocate never lives in a
// window step 9 refuses to touch.
export function isMergeableWindow(w) {
  return (
    !!w && w.type === "normal" && w.state !== "fullscreen" && w.id !== undefined && w.id !== null
  );
}

// §9's ONE target rule, pure and shared: "обычное окно с наибольшим числом вкладок;
// при равенстве — меньший window_id". Returns null when nothing is eligible.
// `windows` may be the raw getAll() list — the predicate lives here so both callers
// (open_tab's target and merge_windows' target fallback) get the identical answer and
// cannot drift apart.
//
// The tie-break is load-bearing because chrome.windows.getAll() promises no order: two
// equal-sized windows would otherwise be chosen differently on each call, and
// "детерминированно" is exactly the property §9 asks for.
export function pickNormalWindow(windows, tabs) {
  const eligible = (windows || []).filter(isMergeableWindow);
  if (eligible.length === 0) return null;
  const counts = new Map(eligible.map((w) => [w.id, 0]));
  for (const t of tabs || []) {
    if (counts.has(t.windowId)) counts.set(t.windowId, counts.get(t.windowId) + 1);
  }
  let best = null;
  let bestCount = -1;
  for (const w of eligible) {
    const c = counts.get(w.id);
    if (c > bestCount || (c === bestCount && w.id < best)) {
      best = w.id;
      bestCount = c;
    }
  }
  return best;
}

// Create the curator's tab either in `windowId` or — when it is null — in a brand new
// BACKGROUND normal window (§9: on macOS the browser lives with zero windows daily, and
// a background window does not interrupt the human). Returns the created tab.
async function createCuratorTab(params, windowId) {
  if (windowId !== null && windowId !== undefined) {
    return await chrome.tabs.create({
      url: params.url,
      pinned: !!params.pinned,
      active: false, // a curator-opened copy never steals focus
      windowId,
    });
  }
  const win = await chrome.windows.create({
    url: params.url,
    focused: false,
    state: "normal",
  });
  const tab = win && win.tabs && win.tabs[0];
  if (!tab || tab.id === undefined) return null;
  // windows.create takes no `pinned`; apply it to the created tab afterwards.
  if (params.pinned) {
    await chrome.tabs.update(tab.id, { pinned: true });
  }
  return tab;
}

// The live-state wrapper for open_tab. Skips the tab query when nothing is eligible —
// that branch creates a window instead (§9).
async function pickNormalWindowId() {
  const windows = await chrome.windows.getAll();
  if (!windows.some(isMergeableWindow)) return null;
  const tabs = await chrome.tabs.query({});
  return pickNormalWindow(windows, tabs);
}

// open_tab {url, pinned, active:false, seed_age_ms, seed_opened_ago_ms,
// seed_age_unknown}. Validate the scheme at the edge, PICK THE WINDOW
// DETERMINISTICALLY (§9), create the tab, then seed the activity map so the freshly
// opened copy inherits the source's age rather than reading as brand-new. The seed
// races onCreated, but the map's single mutation chain reconciles them.
//
// The explicit windowId is the point (§9): a bare chrome.tabs.create lands in the
// last-focused window, which may be a popup — the copy would then live where the
// pass does not look and phase B would never finish. With ZERO normal windows (on
// macOS the browser lives with none daily) we CREATE one unfocused instead of
// failing: a failure would push the relocation to `deferred` and on to quarantine.
async function openTab(params, nowFn, map) {
  // Bulk: an `items` array is the LIST form — the extension loops it item by item
  // (native array forms are fail-fast and report nothing per element) and answers ONE
  // frame carrying a per-item `results` array. See openTabBulk.
  if (Array.isArray(params.items)) {
    return await openTabBulk(params, nowFn, map);
  }
  if (!isHttpUrl(params.url)) {
    return fail(ERR_PRECONDITION_FAILED, "open_tab accepts only http/https urls");
  }
  // "window as address": an explicit `windowId` names the destination. The CALLER
  // chose it (an agent addressing one window), so it is validated with the SAME §9
  // predicate merge_windows/move_tab use, and every miss is a loud refusal — never the
  // auto-select path's "fall back to a window of our own". Without a `windowId` this is
  // exactly today's behaviour: the curator's own pass never names a window, so its
  // deterministic auto-select (and the vanished-window retry) is untouched.
  const named = Number.isInteger(params.windowId);
  let windowId;
  if (named) {
    // Validate the NAMED window live: by command time it may be closed or have become a
    // popup/fullscreen. `no_window` is in the service's _CLIENT_ERRORS set ("your picture
    // is stale, refetch"), so it never lands the copy where the pass cannot see it.
    const windows = await chrome.windows.getAll();
    const target = windows.find((w) => w.id === params.windowId);
    if (!isMergeableWindow(target)) {
      return fail(ERR_NO_WINDOW, `no eligible target window: ${params.windowId}`);
    }
    windowId = params.windowId;
  } else {
    windowId = await pickNormalWindowId();
  }
  let tab;
  try {
    tab = await createCuratorTab(params, windowId);
  } catch (e) {
    const msg = String((e && e.message) || e);
    // Chromium refuses tab edits mid-drag ("Tabs cannot be edited right now (user may
    // be dragging a tab)") — the SAME transient merge_windows classifies below. It is
    // NOT a vanished window, and answering it by opening a window would leave one
    // stray background window per relocation, three per pass, with no self-healing (a
    // one-tab window is never picked again, so the next open repeats it). An honest
    // refusal is cheaper: phase A treats an open failure as "defer, never a strike —
    // the tab retries next pass" (src/curator/phases.py), so nothing is quarantined.
    if (/drag/i.test(msg)) {
      return fail(ERR_BUSY_DRAGGING, msg);
    }
    // The window vanished between getAll() and create(). The response depends on WHO
    // chose it: a window WE auto-selected is retried in one we make ourselves
    // (windows.create cannot lose that race), but a window the CALLER named is refused
    // with `no_window` — silently relocating the tab to some other window would put it
    // where the caller did not ask, and an OLD extension that ignored the key is exactly
    // what the server-side cross-check catches.
    if (named && /no window/i.test(msg)) {
      return fail(ERR_NO_WINDOW, msg);
    }
    if (!named && windowId !== null && /no window/i.test(msg)) {
      tab = await createCuratorTab(params, null);
    } else {
      throw e; // anything else is a genuine fault => internal, which is the truth
    }
  }
  if (!tab || tab.id === undefined) {
    return fail(ERR_NO_WINDOW, "could not create a tab for open_tab");
  }
  await map.seedCuratorTab(tab.id, params, nowFn());
  return ok({ tabId: tab.id, windowId: tab.windowId });
}

// close_tab {tabId, expect:{url, notAudible, notPinned, minIdleMs}}. RE-CHECK the
// volatile guards live (not by the stale snapshot). Any divergence => refuse.
// Only when every guard still holds do we mark the curator cause (AWAITED, so the
// mark is durably written before Chrome activates a neighbour) and remove.
async function closeTab(params, nowFn, map) {
  // Bulk: an `items` array is the LIST form — loop item by item, ONE frame back.
  if (Array.isArray(params.items)) {
    return await closeTabBulk(params, nowFn, map);
  }
  const tabId = params.tabId;
  const expect = params.expect || {};

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`);
  }

  // url must still match the value the decision was made on.
  if (expect.url !== undefined && tab.url !== expect.url) {
    return fail(ERR_PRECONDITION_FAILED, "url diverged from expect.url");
  }
  // The tab started playing audio after the snapshot (deferred media load in a
  // hidden tab). Do NOT weaken this guard.
  if (expect.notAudible && tab.audible) {
    return fail(ERR_PRECONDITION_FAILED, "tab became audible");
  }
  // The owner pinned it — §8's single "do not touch" signal.
  if (expect.notPinned && tab.pinned) {
    return fail(ERR_PRECONDITION_FAILED, "tab was pinned");
  }
  // The owner came back and is looking at it: active AND in the focused window.
  // (Bare `active` is not enough — an unfocused instance's last-viewed tab is
  // active forever, §5; the pair is the real "being watched" signal.)
  const focused = await chrome.windows.getLastFocused();
  if (tab.active && focused && focused.focused && focused.id === tab.windowId) {
    return fail(ERR_PRECONDITION_FAILED, "tab is active in the focused window");
  }
  // Idle age fell below the threshold (the owner re-viewed a tab that was idle at
  // snapshot time). Checked against the OWN activity map. A missing record means
  // we can no longer prove idleness => refuse conservatively.
  if (typeof expect.minIdleMs === "number" && expect.minIdleMs > 0) {
    const m = await map.readMap();
    const rec = m.tabs && m.tabs[tabId];
    const idleMs = rec ? nowFn() - rec.lastActive : -1;
    if (idleMs < expect.minIdleMs) {
      return fail(ERR_PRECONDITION_FAILED, "idle age below minIdleMs");
    }
  }

  // All guards hold. Write the curator cause BEFORE removing and AWAIT it (§6):
  // the close makes Chrome activate a neighbour, and the pre-written mark
  // suppresses that neighbour's onActivated from counting as activity.
  await map.markCuratorCause(tab.windowId, nowFn());
  try {
    await chrome.tabs.remove(tabId);
  } catch (e) {
    // The remove failed => undo the mark so a later real activation still counts.
    await map.clearCuratorCause(tab.windowId);
    return fail(ERR_INTERNAL, `remove failed: ${String((e && e.message) || e)}`);
  }
  return ok({ ok: true });
}

// get_tab {tabId} -> {tab} or no_such_tab.
async function getTab(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  return ok({ tab });
}

// get_tab {items:[{tabId}]} -> {results:[{index, ok, tabId, error?}]}. The bulk copy-check
// for bulk relocate: each item is its OWN chrome.tabs.get in a try/catch, so one gone tab
// (ERR_NO_SUCH_TAB) does not sink the whole frame — a present copy answers ok:true, a
// vanished one ok:false + error, matched back by index. No mutation, purely a read.
async function getTabBulk(params) {
  const items = params.items || [];
  const results = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    const tabId = item.tabId;
    try {
      await chrome.tabs.get(tabId);
      results.push({ index, ok: true, tabId });
    } catch {
      results.push({ index, ok: false, tabId, error: ERR_NO_SUCH_TAB });
    }
  }
  return ok({ results });
}

// focus_tab {tabId} -> activate the tab and focus its window. The resulting
// onActivated stamp counting as activity is BY DESIGN: focus_tab exists to put a
// tab in front of the human (the startpage "jump", §10), so it genuinely IS a
// view — it should reset the idle clock.
async function focusTab(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  await chrome.tabs.update(params.tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return ok({ ok: true });
}

// focus_window {windowId} -> raise the window to the foreground, changing NOTHING
// inside it. Unlike focus_tab this NEVER touches a tab (no chrome.tabs.update): the
// startpage "click a space" jump wants the browser in front without activating any
// tab, so the window's own active tab and idle clocks stay exactly as they were. A
// window that vanished between the mirror snapshot and the command is `no_window`,
// which the service maps to a 409 refetch (§10) — the same "your picture is stale"
// signal focus_tab's no_such_tab carries.
async function focusWindow(params) {
  try {
    await chrome.windows.get(params.windowId);
  } catch {
    return fail(ERR_NO_WINDOW, `no such window: ${params.windowId}`);
  }
  await chrome.windows.update(params.windowId, { focused: true });
  return ok({ ok: true });
}

// navigate_tab {tabId, url}. Validate the scheme at the edge (same anti-smuggle
// rule as open_tab), then point the tab at the url.
//
// NOTE (§7/§5): the resulting onUpdated document-change stamps the tab's lastActive, so
// a curator navigation refreshes the idle clock. This errs safe (a too-fresh tab is never
// wrongly closed). curatorCause is per-window and cannot suppress one tab's navigation.
//
// `waitUntil` (§6, optional) reports when the page is actually there. The default
// `'none'` is a single `tabs.update` and a bare `{ok:true}`, which the reset path
// (src/api/rules.py) relies on.
//
//   'none'     — return as soon as the update is issued.
//   'load'     — poll until the tab reports `status === 'complete'`.
//   'selector' — poll until `selector` matches in the page (needs `selector`).
//
// A wait that reaches its deadline is a SUCCESS carrying `matched:false` — never an error.
// The tab was pointed at the url either way, so "the condition never came true" is a
// definite answer; `timeout` is reserved for the service's "no frame arrived at all"
// (see wait_for's header comment for the full argument).
async function navigateTab(params, nowFn, sleep) {
  if (!isHttpUrl(params.url)) {
    return fail(ERR_PRECONDITION_FAILED, "navigate_tab accepts only http/https urls");
  }
  const waitUntil =
    params.waitUntil === undefined || params.waitUntil === null ? "none" : params.waitUntil;
  if (waitUntil !== "none" && waitUntil !== "load" && waitUntil !== "selector") {
    return fail(
      ERR_PRECONDITION_FAILED,
      `navigate_tab waitUntil must be one of none/load/selector (got ${JSON.stringify(waitUntil)})`,
    );
  }
  if (waitUntil === "selector" && (typeof params.selector !== "string" || params.selector === "")) {
    return fail(
      ERR_PRECONDITION_FAILED,
      "navigate_tab waitUntil:'selector' requires a non-empty selector",
    );
  }
  // VALIDATE BEFORE NAVIGATING: a bad waitUntil/selector must not leave the tab pointed
  // somewhere new and then refuse — the refusal would read as "nothing happened".
  const deadlineMs = waitUntil === "none" ? 0 : clampWaitMs(params.timeoutMs);
  if (waitUntil !== "none" && deadlineMs === null) {
    return fail(ERR_PRECONDITION_FAILED, "navigate_tab timeoutMs must be a positive integer");
  }
  // The url AND the status the tab is leaving, read BEFORE the update — the only markers
  // that tell the OLD document from the new one (see `navigationCommitted`; the status is
  // what makes its grace bound safe). Read for both waiting modes, never for 'none', so the
  // default path puts exactly the calls on the browser it always did.
  let startUrl = null;
  let startStatus = null;
  if (waitUntil !== "none") {
    try {
      const before = await chrome.tabs.get(params.tabId);
      startUrl = (before && before.url) || null;
      startStatus = (before && before.status) || null;
    } catch {
      return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
    }
  }
  try {
    await chrome.tabs.update(params.tabId, { url: params.url });
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  if (waitUntil === "none") return ok({ ok: true });

  const started = nowFn();
  const deadline = started + deadlineMs;
  // ONE poll interval before the first check, deliberately. Right after `tabs.update` the
  // tab can still report the OLD page's `status:'complete'` for a tick — accepting that
  // would make `waitUntil:'load'` return before the new document has even started
  // loading, i.e. exactly the bug the option exists to prevent. Costs one interval.
  await sleep(Math.min(WAIT_POLL_MS, deadlineMs));
  // GATE BOTH WAITING MODES ON THE COMMIT, inside the same deadline. Until the new document
  // commits, 'selector' would inject into the OLD one and 'load' would read the OLD one's
  // `status:'complete'` — the same defect answered twice, so it gets one answer. See
  // `navigationCommitted` for the signals and for what the gate costs. A commit that never
  // arrives ends the same way a condition that never becomes true does: `matched:false`,
  // because the update WAS issued and that is a verdict.
  const commit = await pollUntil(
    navigationCommitted(params.tabId, params.url, startUrl, startStatus),
    deadline,
    nowFn,
    sleep,
    params.tabId,
  );
  if (commit.error) return fail(commit.error, commit.message);
  if (!commit.matched) {
    return ok({ ok: true, matched: false, elapsedMs: nowFn() - started });
  }
  const probe =
    waitUntil === "load"
      ? async () => {
          const tab = await chrome.tabs.get(params.tabId);
          return tab && tab.status === "complete";
        }
      : injectingProbe(params.tabId, params.selector, undefined, "navigate_tab");
  const outcome = await pollUntil(probe, deadline, nowFn, sleep, params.tabId);
  if (outcome.error) return fail(outcome.error, outcome.message);
  // `matched:false` is a SUCCESS carrying a negative verdict, exactly as in wait_for: the
  // navigation WAS issued, and "the condition never became true" is a definite answer, not
  // the "no frame arrived / state unknown" that `timeout` reserves for the service.
  return ok({ ok: true, matched: !!outcome.matched, elapsedMs: nowFn() - started });
}

// download_file {url, filename?, timeoutMs} -> {path, bytes, mime, finalUrl, state}.
//
// Download a url THROUGH THE BROWSER using chrome.downloads, so the fetch rides THIS instance's
// session cookies (what gets past the 403 / anti-bot a plain curl hits) and the file lands in the
// browser's own download directory — the only disk the remote service can reach. A FIXED action
// (like navigate_tab): `url` is DATA, not arbitrary code, so no execute_js checkbox and no
// js_audit row; the http/https edge guard still applies and nothing is downloaded for a non-http
// url.
//
// The wait is EVENT-DRIVEN: start the download, then resolve on the first `onChanged` that reaches
// `state.current === 'complete'`/`'interrupted'` for THIS id, racing a deadline of `timeoutMs`. A
// deadline that passes returns a DEFINITE failure (precondition_failed) — the browser may keep
// downloading, but the verb never hangs and never cancels the transfer. The deadline rides the
// injectable `sleep` so a test drives the overrun without real time; `nowFn` is accepted for the
// same call convention as the other waiting verbs. The onChanged listener is always removed.
async function downloadFile(params, nowFn, sleep) {
  if (!isHttpUrl(params.url)) {
    return fail(ERR_PRECONDITION_FAILED, "download_file accepts only http/https urls");
  }
  const options = { url: params.url, conflictAction: "uniquify", saveAs: false };
  if (params.filename !== undefined && params.filename !== null) {
    options.filename = params.filename;
  }
  const downloadId = await chrome.downloads.download(options);
  const done = await finishDownload(downloadId, params.timeoutMs, sleep);
  if (done.failure) return done.failure;
  const rec = done.rec;
  return ok({
    path: rec.filename,
    bytes: rec.fileSize || rec.totalBytes,
    mime: rec.mime,
    finalUrl: rec.finalUrl,
    state: rec.state,
  });
}

// Wait for an already-started download to end and read its record — the event-driven wait
// download_file and stop_trace share. Answers `{rec}` for a completed download with an on-disk
// path, or `{failure}` (a ready `fail(...)` outcome) for a deadline, an interruption or a
// complete-without-path.
async function finishDownload(downloadId, timeoutMs, sleep) {
  let onChanged;
  const terminal = await new Promise((resolve) => {
    let done = false;
    const settle = (value) => {
      if (done) return;
      done = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(value);
    };
    onChanged = (delta) => {
      if (!delta || delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === "complete") settle("complete");
      else if (delta.state.current === "interrupted") settle("interrupted");
    };
    chrome.downloads.onChanged.addListener(onChanged);
    // A download already terminal BEFORE the listener attached (cache hit / tiny file) fires no
    // onChanged the listener can catch — Chrome does not buffer events. Poll the record once and
    // settle from it; the `done` flag keeps this and the listener to a single resolution.
    chrome.downloads.search({ id: downloadId }).then((found) => {
      const cur = (found || [])[0];
      if (cur && cur.state === "complete") settle("complete");
      else if (cur && cur.state === "interrupted") settle("interrupted");
    });
    // Deadline — do NOT cancel the download, just stop waiting and answer definitely.
    sleep(timeoutMs).then(() => settle("timeout"));
  });

  if (terminal === "timeout") {
    return {
      failure: fail(
        ERR_PRECONDITION_FAILED,
        `download did not complete within ${timeoutMs}ms (it may still be running in the browser)`,
      ),
    };
  }
  const found = await chrome.downloads.search({ id: downloadId });
  const rec = (found || [])[0] || {};
  if (terminal === "interrupted") {
    return {
      failure: fail(ERR_PRECONDITION_FAILED, "download interrupted: " + (rec.error || "unknown")),
    };
  }
  if (!rec.filename) {
    // "complete" with no on-disk path is not a success the agent can use (an empty search, or a
    // record the browser erased) — answer definitely rather than return ok without a path.
    return {
      failure: fail(ERR_PRECONDITION_FAILED, "download reported complete but no file path"),
    };
  }
  return { rec };
}

// --- get_text / wait_for: FIXED-function observation (§12) -------------------

// Clamp a caller's timeout to the extension's own ceiling. Returns null for a value that
// is not a positive integer, so the caller can refuse it loudly rather than invent one.
function clampWaitMs(value) {
  if (!Number.isInteger(value) || value <= 0) return null;
  return Math.min(value, WAIT_MAX_TIMEOUT_MS);
}

// Run the FIXED predicate in the page. Returns `true`/`false`, or a `{fatal}` sentinel for
// a selector that does not parse — see `pollUntil` for why that cannot be a throw.
async function injectMatch(tabId, selector, textContains) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: matchInWorld,
    args: [selector ?? null, textContains ?? null],
  });
  const got = ((results || [])[0] || {}).result || {};
  if (got.badSelector) {
    return {
      fatal: {
        code: ERR_PRECONDITION_FAILED,
        message: `invalid CSS selector ${JSON.stringify(selector)}: ${got.message}`,
      },
    };
  }
  return !!got.matched;
}

// Wrap an injecting predicate so the target's SCHEME is re-checked on EVERY poll.
//
// Checking it once up front is not enough for a call that keeps injecting for up to a
// minute: the page can move under us (a redirect, a user click) onto a `file://` url, and
// with <all_urls> granted the next injection would read that local page same-origin. A
// guard that expires mid-wait is not a guard.
function injectingProbe(tabId, selector, textContains, verb) {
  return async () => {
    const live = await chrome.tabs.get(tabId);
    if (!isHttpUrl(live && live.url)) {
      return {
        fatal: {
          code: ERR_PRECONDITION_FAILED,
          message: `${verb} target is not an http/https tab`,
        },
      };
    }
    return await injectMatch(tabId, selector, textContains);
  };
}

// A probe that answers "the navigation this command issued has COMMITTED" — the gate both
// of navigate_tab's waiting modes run before testing their own condition.
//
// `chrome.tabs.update(tabId, {url})` does not move `tab.url`: until the new document
// commits, `tabs.get` answers the previous url and the target sits in `tab.pendingUrl`.
// Injecting in that window reads the old DOM (a selector present on both pages matches at
// once; a non-http start trips the scheme guard). `waitUntil:'load'` is gated too: the
// flip to `loading` can be delayed (beforeunload, throttled tab, busy worker), and until
// then `complete` describes the page being left.
//
// Signals, in order of trust:
//   1. `pendingUrl` set => still in flight (the manifest grants `tabs`, so it is present).
//   2. the url is the target, or it left `startUrl` (a redirect elsewhere is still the new
//      document). A `#fragment` or `pushState` move can open the gate on the old DOM.
//   3. the tab went `loading` and came back `complete` — for a navigation that ends on
//      `startUrl`. Not used when the tab was already `loading` before the update: that
//      round would be the old document finishing.
//
// Plus a bounded grace: after WAIT_COMMIT_GRACE_POLLS consecutive polls with no evidence of
// a navigation (no `pendingUrl`, no `loading`, url still `startUrl`, and the tab `complete`
// before the update), the gate opens anyway. Without it, a redirect that bounces back to
// `startUrl` and finishes inside the pre-pause would stall until the deadline. It assumes a
// started navigation shows `pendingUrl` within one `tabs.get`. Cost: a navigation not yet
// visible after those polls is answered about the old document. The grace applies only to
// an http(s) start (nothing redirects back to `about:blank`) and never to a tab that was
// already `loading`, so such a tab returning to its start url answers `matched:false`.
function navigationCommitted(tabId, targetUrl, startUrl, startStatus) {
  let sawLoading = false;
  let quietPolls = 0;
  return async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return false;
    if (tab.status === "loading") sawLoading = true;
    if (tab.pendingUrl) {
      quietPolls = 0; // a navigation IS in flight — the opposite of "no evidence"
      return false;
    }
    if (tab.url === targetUrl || (startUrl !== null && tab.url !== startUrl)) return true;
    // (3): for a tab that was already `loading` when the update was issued, a `complete`
    // seen now is the old document finishing.
    if (sawLoading && tab.status === "complete" && startStatus !== "loading") return true;
    const quiet =
      // Redundant with the return above (only a `loading` start reaches here with
      // `sawLoading` and `complete`); kept as insurance against reordering.
      !sawLoading &&
      startStatus === "complete" &&
      tab.status === "complete" &&
      tab.url === startUrl &&
      // No grace for a non-http start: nothing redirects back to a non-http page.
      isHttpUrl(startUrl);
    quietPolls = quiet ? quietPolls + 1 : 0;
    return quietPolls >= WAIT_COMMIT_GRACE_POLLS;
  };
}

// Poll `probe` every WAIT_POLL_MS until it answers true or `deadline` passes.
//
// An injection that THROWS is not a failure here: mid-navigation Chromium tears the frame
// down and answers "Frame with ID 0 was removed" — which is precisely the moment we are
// waiting through. So a throw is swallowed and we re-test whether the TAB still exists;
// only a vanished tab ends the wait (waiting for a condition in a closed tab can never
// succeed, and silently burning the whole budget would hide the real cause).
//
// That leniency is also why a probe reports a CALLER error as a `{fatal}` VALUE instead of
// throwing: a throw would be read as "the frame is being recreated" and polled through to
// the deadline, turning a typo into a minute of waiting and then the wrong verdict.
//
// Returns `{matched:true}` / `{matched:false}` (deadline) / `{error, message}`.
async function pollUntil(probe, deadline, nowFn, sleep, tabId) {
  for (;;) {
    try {
      const got = await probe();
      // Order matters: `{fatal}` is truthy, so it must be tested before the plain "true".
      if (got && got.fatal) return { error: got.fatal.code, message: got.fatal.message };
      if (got) return { matched: true };
    } catch (e) {
      try {
        await chrome.tabs.get(tabId);
      } catch {
        return { error: ERR_NO_SUCH_TAB, message: `no such tab: ${tabId}` };
      }
      void e; // transient: the frame was being replaced. Keep polling.
    }
    const remaining = deadline - nowFn();
    if (remaining <= 0) return { matched: false };
    await sleep(Math.min(WAIT_POLL_MS, remaining));
  }
}

// get_text {tabId, selector?, maxBytes?} -> {text, truncated?, totalBytes?}.
//
// NOT gated by the execute_js checkbox and writing NO js_audit row: the injected function
// is fixed and committed (see the injected-bodies comment). The http/https edge guard IS
// applied, exactly as execute_js applies it — with <all_urls> granted, an unguarded target
// would read a `file://` page's text same-origin.
async function getText(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "get_text target is not an http/https tab");
  }
  const selector = typeof params.selector === "string" && params.selector !== "" ? params.selector : null;
  const maxBytes = Number.isInteger(params.maxBytes) && params.maxBytes > 0 ? params.maxBytes : null;
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    func: readTextInWorld,
    args: [selector, maxBytes],
  });
  const got = ((results || [])[0] || {}).result || {};
  if (got.badSelector) {
    // "Your selector does not parse" — distinct from "it parsed and matched nothing" and
    // from `internal`.
    return fail(
      ERR_PRECONDITION_FAILED,
      `invalid CSS selector ${JSON.stringify(selector)}: ${got.message}`,
    );
  }
  if (!got.found) {
    // A selector that matched nothing is a REFUSAL, not an empty page (see
    // readTextInWorld). With no selector this means the document has no body at all.
    return fail(
      ERR_PRECONDITION_FAILED,
      selector
        ? `selector ${selector} matched no element in tab ${params.tabId}`
        : `tab ${params.tabId} has no document body to read`,
    );
  }
  const result = { text: got.text ?? "" };
  if (got.truncated) {
    result.truncated = true;
    // camelCase on the WIRE like every other §6 key (`tabId`, `elapsedMs`); the MCP layer
    // is the one that renames it to snake_case for the agent.
    result.totalBytes = got.totalBytes;
  }
  return ok(result);
}

// set_input {tabId, selector, value} -> {kind} (`kind` ∈ "input" | "contenteditable").
//
// A FIXED injected function (setInputInWorld), so — like get_text — NO execute_js checkbox and
// NO js_audit row: the parameters are DATA, not source. The http/https edge guard IS applied,
// exactly as get_text/execute_js apply it. The MUTATION gate (pause/stop) lives on the SERVICE
// side (see set_input in tools.py), which refuses before the frame is ever sent.
async function setInput(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "set_input target is not an http/https tab");
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    func: setInputInWorld,
    args: [params.selector, params.value],
  });
  const got = ((results || [])[0] || {}).result || {};
  if (got.badSelector) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `invalid CSS selector ${JSON.stringify(params.selector)}: ${got.message}`,
    );
  }
  if (got.found === false) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `selector ${JSON.stringify(params.selector)} matched no element in tab ${params.tabId}`,
    );
  }
  if (got.notEditable) {
    // Matched, but nothing this verb can write to: not an <input>/<textarea> and not
    // contenteditable. A distinct message so the agent fixes the selector, not the value.
    return fail(
      ERR_PRECONDITION_FAILED,
      `element is not an input/textarea/contenteditable in tab ${params.tabId}`,
    );
  }
  if (got.unsupportedType) {
    // Matched an <input>, but a non-text subtype set_input refuses on purpose (see
    // setInputInWorld): a `value` write would throw (file) or be a silent no-op (checkbox/radio).
    return fail(
      ERR_PRECONDITION_FAILED,
      `set_input does not support <input type=${got.inputType}>: it writes text-like fields and contenteditable, not checkboxes/radios/file pickers/buttons`,
    );
  }
  if (got.ok !== true) {
    // No positive success flag: an empty frame (destroyed/re-injected mid-write) or a body that
    // threw leaves `got={}`, which must NOT be reported as a success with kind:undefined.
    return fail(ERR_INTERNAL, "set_input got no result from the injected frame");
  }
  return ok({ kind: got.kind });
}

// click {tabId, selector} -> {} (ok).
//
// A FIXED injected function (clickInWorld), so — like set_input — NO execute_js checkbox and NO
// js_audit row: the selector is DATA, not source. The http/https edge guard IS applied, exactly as
// set_input/execute_js apply it. The MUTATION gate (pause/stop) lives on the SERVICE side (see click
// in tools.py), which refuses before the frame is ever sent. It exists to press buttons on CSP-locked
// pages (accounts.spotify.com forbids eval): a chrome.scripting injection bypasses the page's CSP.
async function click(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "click target is not an http/https tab");
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    func: clickInWorld,
    args: [params.selector],
  });
  const got = ((results || [])[0] || {}).result || {};
  if (got.badSelector) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `invalid CSS selector ${JSON.stringify(params.selector)}: ${got.message}`,
    );
  }
  if (got.found === false) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `selector ${JSON.stringify(params.selector)} matched no element in tab ${params.tabId}`,
    );
  }
  if (got.disabled) {
    // Matched, but the control is disabled: a click would be a silent no-op, so refuse honestly
    // rather than report a false success (same philosophy as set_input refusing a checkbox write).
    return fail(ERR_PRECONDITION_FAILED, `element is disabled in tab ${params.tabId}`);
  }
  if (got.ok !== true) {
    // No positive success flag: an empty frame (destroyed/re-injected mid-click) or a body that
    // threw leaves `got={}`, which must NOT be reported as a success.
    return fail(ERR_INTERNAL, "click got no result from the injected frame");
  }
  return ok({});
}

// wait_for {tabId, urlMatches?|selector?|textContains?, timeoutMs} ->
// {matched:boolean, elapsedMs}.
//
// A DEADLINE THAT PASSES IS A SUCCESS, not an error, and this is the whole shape of the
// verb. §11 fixes `timeout` to mean UNKNOWN — no frame arrived, the browser may be wedged,
// do not blindly retry. A wait that ran to its deadline is the opposite: the browser is
// alive, the frame DID arrive, and the answer "no, it never became true" is a definite
// negative the agent can act on. Spelling both as `timeout` would ask the agent to tell
// them apart from a string; spelling this one as `{ok:true, matched:false}` puts the
// distinction in the response SHAPE, which survives the wire. `timeout` therefore has
// exactly ONE producer: the service, when nothing came back.
//
// EXACTLY ONE predicate. Zero or several is `precondition_failed` and NOTHING is polled:
// "wait for A and B" and "wait for A or B" are different verbs, and guessing which one
// the caller meant would make a 30-second wait answer a question nobody asked.
//
// `urlMatches` is a substring test against the live `chrome.tabs.get(...).url` and needs
// NO injection at all — which is also why it carries no http/https guard: the usual wait
// is precisely for a tab to REACH an http url, and a tab mid-navigation legitimately sits
// on `about:blank` for a moment. The two injecting predicates DO carry the guard, up front
// AND on every poll (see `injectingProbe`): an agent waiting for a selector in a `file://`
// tab has made a mistake it should hear about immediately, not 30 seconds later.
async function waitFor(params, nowFn, sleep) {
  const keys = ["urlMatches", "selector", "textContains"].filter(
    (k) => params[k] !== undefined && params[k] !== null,
  );
  if (keys.length !== 1) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `wait_for requires EXACTLY ONE of urlMatches / selector / textContains (got ${keys.length})`,
    );
  }
  const key = keys[0];
  const needle = params[key];
  if (typeof needle !== "string" || needle === "") {
    return fail(ERR_PRECONDITION_FAILED, `wait_for ${key} must be a non-empty string`);
  }
  const budget = clampWaitMs(params.timeoutMs);
  if (budget === null) {
    return fail(ERR_PRECONDITION_FAILED, "wait_for timeoutMs must be a positive integer");
  }

  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  // GATE THE INJECTING PREDICATES ONLY. `selector` / `textContains` inject into the
  // page, so a discarded tab would fail them with the opaque manifest error — refuse honestly
  // with `tab_discarded` first. `urlMatches` is deliberately NOT gated: it reads only
  // `chrome.tabs.get(...).url`, which a discarded tab answers, so an agent can legitimately wait
  // for a discarded tab to WAKE or navigate (e.g. after wake_tab / navigate_tab) via urlMatches.
  if (key !== "urlMatches") {
    const discarded = discardedFail(tab, params.tabId);
    if (discarded) return discarded;
    if (!isHttpUrl(tab.url)) {
      return fail(ERR_PRECONDITION_FAILED, "wait_for target is not an http/https tab");
    }
  }

  const started = nowFn();
  const deadline = started + budget;
  const probe =
    key === "urlMatches"
      ? async () => {
          const live = await chrome.tabs.get(params.tabId);
          return !!(live && typeof live.url === "string" && live.url.includes(needle));
        }
      : injectingProbe(
          params.tabId,
          key === "selector" ? needle : null,
          key === "textContains" ? needle : null,
          "wait_for",
        );
  const outcome = await pollUntil(probe, deadline, nowFn, sleep, params.tabId);
  if (outcome.error) return fail(outcome.error, outcome.message);
  // Both verdicts are `ok` — see the header comment. `matched:false` says the deadline
  // passed with the condition still false; it does NOT say the browser failed to answer.
  return ok({ matched: !!outcome.matched, elapsedMs: nowFn() - started });
}

// scroll_until {tabId, countSelector, containerSelector?, direction?, targetCount?,
// stableRounds?, intervalMs?, timeoutMs, focus?} -> {count, rounds, stopped, elapsedMs,
// countStart, scrolledPx, atBottom}.
//
// FIXED-function (see scrollAndCountInWorld): NOT behind the execute_js checkbox, writes no
// js_audit row. The scheduler lives HERE in the worker — each step is a fresh
// chrome.scripting inject with `await sleep(intervalMs)` between steps — so its pacing does
// not depend on the page's own (throttleable) timers, the same reason wait_for polls here.
//
// Guards: no_such_tab and the http/https edge check up front like get_text, PLUS a
// per-step existence AND scheme re-check (the pollUntil pattern) because the loop keeps
// injecting for up to a minute and a page can move under us onto a file:// url — a guard
// that expires mid-scroll is not a guard.
async function scrollUntil(params, nowFn, sleep) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "scroll_until target is not an http/https tab");
  }
  const countSelector =
    typeof params.countSelector === "string" && params.countSelector !== "" ? params.countSelector : null;
  if (countSelector === null) {
    return fail(ERR_PRECONDITION_FAILED, "scroll_until requires a non-empty countSelector");
  }
  const containerSelector =
    typeof params.containerSelector === "string" && params.containerSelector !== ""
      ? params.containerSelector
      : null;
  const direction = params.direction === "up" ? "up" : "down";
  const budget = clampWaitMs(params.timeoutMs);
  if (budget === null) {
    return fail(ERR_PRECONDITION_FAILED, "scroll_until timeoutMs must be a positive integer");
  }
  // Floors: a non-positive interval would spin, a non-positive stableRounds would stop
  // before the first non-growing step is even observed. The MCP layer supplies defaults, so
  // these only backstop a hand-crafted frame.
  const intervalMs = Number.isInteger(params.intervalMs) && params.intervalMs > 0 ? params.intervalMs : 700;
  const stableRounds =
    Number.isInteger(params.stableRounds) && params.stableRounds > 0 ? params.stableRounds : 3;
  const targetCount = Number.isInteger(params.targetCount) && params.targetCount > 0 ? params.targetCount : null;

  // focus: hand the SCREEN to this tab before the loop. Documented cost (§16): feeds built
  // on IntersectionObserver do not fire in a BACKGROUND tab (the IO never intersects a tab
  // that is not rendered — confirmed by measurement), so their content never loads and the
  // count never grows. Focusing fixes that but takes the screen away from the human, which
  // is exactly why it is an explicit opt-in rather than the default.
  if (params.focus) {
    await chrome.tabs.update(params.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  const started = nowFn();
  const deadline = started + budget;
  let count = 0;
  let rounds = 0;
  let stable = 0;
  let stopped = "deadline";
  // what tells "grew, then ran out" from "never moved" behind the same `stable`.
  let countStart = 0;
  let scrolledPx = 0;
  let lastTop = null;
  let atBottom = false;
  for (;;) {
    let live;
    try {
      live = await chrome.tabs.get(params.tabId);
    } catch {
      return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
    }
    if (!isHttpUrl(live && live.url)) {
      return fail(ERR_PRECONDITION_FAILED, "scroll_until target is not an http/https tab");
    }
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: params.tabId },
        func: scrollAndCountInWorld,
        args: [containerSelector, direction, countSelector],
      });
    } catch (e) {
      // A thrown inject mid-scroll means the frame is being replaced (a navigation, a
      // discard) — the tab still exists (checked above), so treat it as a transient step:
      // wait and retry rather than counting it as "no growth" or dying as `internal`. The
      // deadline still bounds the loop.
      void e;
      const remainingT = deadline - nowFn();
      if (remainingT <= 0) {
        stopped = "deadline";
        break;
      }
      await sleep(Math.min(intervalMs, remainingT));
      continue;
    }
    const got = ((results || [])[0] || {}).result || {};
    if (got.badSelector) {
      return fail(ERR_PRECONDITION_FAILED, `invalid CSS selector: ${got.message}`);
    }
    if (got.noContainer) {
      return fail(
        ERR_PRECONDITION_FAILED,
        `scroll_until container ${containerSelector} matched no element in tab ${params.tabId}`,
      );
    }
    const newCount = Number.isInteger(got.count) ? got.count : 0;
    // The first step counts in the same synchronous run as its scroll, before any page code
    // can react and load more — so its count is the count on entry.
    if (rounds === 0) countStart = newCount;
    if (lastTop !== null) scrolledPx += Math.abs(got.top - lastTop);
    lastTop = got.top;
    atBottom = !!got.atBottom;
    rounds += 1;
    // Growth resets the stability counter; a step that did not grow increments it.
    if (newCount > count) stable = 0;
    else stable += 1;
    count = newCount;
    // target first: reaching the wanted count is a success even on the step it grew to it.
    if (targetCount !== null && count >= targetCount) {
      stopped = "target";
      break;
    }
    if (stable >= stableRounds) {
      stopped = "stable";
      break;
    }
    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      stopped = "deadline";
      break;
    }
    await sleep(Math.min(intervalMs, remaining));
  }
  return ok({
    count, rounds, stopped, elapsedMs: nowFn() - started,
    countStart, scrolledPx: Math.round(scrolledPx), atBottom,
  });
}

// start_js {tabId, code, world?, jobId} -> {jobId}. ARBITRARY code, so gated on the
// execute_js checkbox HERE at the edge (read FRESH, default OFF) exactly like execute_js —
// while the service writes the js_audit row BEFORE the
// send (§12). The injected startJobInWorld wraps the code fire-and-forget and answers
// {jobId} at once; the promise runs on in the page. `jobId` is minted by the service and
// echoed back so the caller can poll it.
async function startJs(params) {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(ERR_JS_DISABLED, "start_js is disabled in this copy's options");
  }
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "start_js target is not an http/https tab");
  }
  const jobId = String(params.jobId == null ? "" : params.jobId);
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    world: params.world || "MAIN",
    func: startJobInWorld,
    args: [jobId, String(params.code == null ? "" : params.code)],
  });
  const got = ((results || [])[0] || {}).result || {};
  return ok({ jobId: got.jobId || jobId });
}

// poll_job {tabId, jobId, world?} -> {state, value?, message?}. FIXED read (readJobInWorld),
// so no execute_js checkbox and no js_audit row; the http/https edge guard still applies
// like get_text. Injects into MAIN by default — the world start_js runs in unless told
// otherwise — so the job global it reads is the one start_js wrote. `state:"unknown"` means
// the page-resident record is gone (reload/discard/close, or a wrong id), distinct from
// `"running"`.
async function pollJob(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "poll_job target is not an http/https tab");
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    world: params.world || "MAIN",
    func: readJobInWorld,
    args: [String(params.jobId == null ? "" : params.jobId)],
  });
  const got = ((results || [])[0] || {}).result || {};
  const result = { state: typeof got.state === "string" ? got.state : "unknown" };
  if ("value" in got) result.value = got.value;
  if ("message" in got) result.message = got.message;
  return ok(result);
}

// merge_windows {windowIds?, targetWindowId?}. Move the source windows' tabs into
// the target window. Mark BOTH the source and target windows BEFORE moving (a
// move activates a neighbour in the emptied source and re-activates in the
// target). Empty params = the manual "merge all" button (§9): every other normal
// window folds into the focused normal one, or — with nothing normal focused — into
// the deterministic §9 window (see the target block below). A move rejected because
// the user is dragging a tab surfaces as busy_dragging.
async function mergeWindows(params, nowFn, map) {
  let targetWindowId = params.targetWindowId;
  let windowIds = params.windowIds;

  const allWindows = await chrome.windows.getAll();
  // §9's mergeable set — the ONE predicate for BOTH roles (source and target):
  // `isMergeableWindow` = normal && not fullscreen, the service's own
  // `_window_mergeable`. getAll()/getLastFocused() also report popup/app windows and a
  // fullscreen showcase; none of them may be folded, and none may be merged INTO.
  const mergeable = allWindows.filter(isMergeableWindow);
  const mergeableIds = new Set(mergeable.map((w) => w.id));
  // ONE live read of the tab list and of the focused window, serving BOTH the target
  // choice and the edge re-check further down. Two separate getLastFocused calls could
  // disagree with each other inside a single command.
  const tabs = await chrome.tabs.query({});
  const focusedNow = await chrome.windows.getLastFocused();
  // On-screen window id (for the volatile "the owner is looking at it" guard): ANY
  // normal window counts here, fullscreen included — it is very much on screen.
  const onScreenId =
    focusedNow &&
    focusedNow.type === "normal" &&
    focusedNow.id !== undefined &&
    focusedNow.id !== -1
      ? focusedNow.id
      : null;

  if (targetWindowId === undefined || targetWindowId === null) {
    // Empty params = the manual "слить всё сейчас" button (§9). TWO criteria, in order:
    //
    //  1. The focused window IF it is mergeable, and that is not cosmetic. The edge
    //     re-check below refuses to move a window whose active tab is on screen, so a
    //     focused window used as a SOURCE would simply be dropped — the button would
    //     leave unmerged exactly the window the human is looking at. As the TARGET it
    //     is never dropped: idle sources fold INTO the window in use. The mergeability
    //     test is what stops focus from smuggling a FULLSCREEN showcase in as the
    //     destination of an irreversible merge.
    //  2. Otherwise §9's stated rule — "обычное окно с наибольшим числом вкладок; при
    //     равенстве — меньший window_id" — via the SAME helper open_tab uses
    //     (chrome.windows.getAll() promises no order).
    //
    // `??` (not `||`): windowId 0 is a legal id that `||` would discard.
    const focusedTargetId = onScreenId !== null && mergeableIds.has(onScreenId) ? onScreenId : null;
    targetWindowId = focusedTargetId ?? pickNormalWindow(mergeable, tabs);
  }
  // VALIDATE the target, however it was chosen — including one the SERVICE named. It
  // decided on the step-3 snapshot and a pass runs for minutes: by command time that
  // window may be closed, or have become a popup/fullscreen. Without this check
  // chrome.tabs.move throws and the command answers `internal`, which the service maps
  // to 502 — while `no_window` is in its _CLIENT_ERRORS set (src/api/instances.py) and
  // comes back as 409 + refetch, i.e. "your picture of the windows is stale, re-read it".
  if (
    targetWindowId === undefined ||
    targetWindowId === null ||
    !mergeableIds.has(targetWindowId)
  ) {
    return fail(ERR_NO_WINDOW, "no mergeable normal target window to merge into");
  }
  if (!Array.isArray(windowIds)) {
    windowIds = mergeable.map((w) => w.id).filter((id) => id !== targetWindowId);
  } else {
    // The mergeable filter applies to the SERVICE-SUPPLIED list too, not only to the
    // manual `{}` branch (§9 "Окна типа popup/devtools/app не сливаются"). Same reason
    // as the target validation above: the named window may be a popup or a fullscreen
    // showcase by the time the command lands.
    windowIds = windowIds.filter((id) => mergeableIds.has(id));
  }

  // §9 edge re-check (parity with close_tab's `expect`): the merge was decided on the
  // step-3 snapshot, so re-verify the VOLATILE guards against LIVE state before moving.
  // A SOURCE window the owner returned to in the sub-second gap before step 9 — it has
  // an audible tab, or its active tab is the one on screen — is dropped here and
  // re-decided next pass ("пока с окном работают, оно не трогается", §9). The target is
  // never dropped: idle sources fold INTO the window in use.
  //
  // fullscreen is NOT re-checked here: it is a STRUCTURAL disqualification handled by
  // `isMergeableWindow` above, which also bars it from being the TARGET (this filter
  // exempts the target).
  // `tabs` / `onScreenId` are the live reads taken at the top of this command.
  const inUse = new Set();
  for (const t of tabs) {
    if (t.audible || (t.active && t.windowId === onScreenId)) inUse.add(t.windowId);
  }
  windowIds = windowIds.filter((id) => id === targetWindowId || !inUse.has(id));

  // The windows whose activity we must not count while Chrome reshuffles them.
  const marked = [...new Set([...windowIds, targetWindowId])].filter(
    (id) => id !== undefined && id !== null,
  );
  await map.markCuratorCause(marked, nowFn());

  // §9: NEVER move a pinned tab across windows — a cross-window tabs.move silently
  // resets `pinned` (undocumented Chromium; intra-window move keeps it), and a lost
  // turn between the move and re-pinning would destroy the owner's only "do not
  // touch by hand" shield. Only unpinned tabs migrate; a source window left with
  // pinned tabs simply does not disappear.
  const toMove = tabs
    .filter((t) => windowIds.includes(t.windowId) && t.windowId !== targetWindowId && !t.pinned)
    .map((t) => t.id);

  try {
    if (toMove.length > 0) {
      await chrome.tabs.move(toMove, { windowId: targetWindowId, index: -1 });
    }
  } catch (e) {
    await map.clearCuratorCause(marked);
    const msg = String((e && e.message) || e);
    // Chrome refuses tab edits mid-drag ("Tabs cannot be edited right now (user
    // may be dragging a tab)"): that is a transient busy, not a hard failure.
    if (/drag/i.test(msg)) {
      return fail(ERR_BUSY_DRAGGING, msg);
    }
    return fail(ERR_INTERNAL, msg);
  }
  return ok({ merged: toMove.length });
}

// move_tab {tabId, windowId, index?}. Move ONE tab to a window and position inside
// THIS browser (cross-instance relocation is the open+close pair of §7). `index`
// defaults to -1, chrome's own "append to the end".
//
// §9's PINNED rule applies verbatim and is the reason this refusal has a code of its
// own. A cross-window `tabs.move` silently resets `pinned` (undocumented Chromium;
// an intra-window move keeps it), and a lost turn between the move and re-pinning
// destroys the owner's only "do not touch by hand" shield. merge_windows answers
// that by SKIPPING pinned tabs — it moves a set, and the skip is visible in the
// `merged` count it returns. A one-tab verb has no such room: skipping silently and
// answering ok would tell the agent the tab moved when it did not. So the whole
// command refuses with `pinned_cross_window` and moves nothing, which the agent can
// tell apart from a generic failure and act on (unpin by hand, or reorder the tab
// inside its own window instead).
//
// INSIDE one window a pinned tab moves freely: `pinned` survives the move, so there
// is no shield to lose and nothing to protect against.
// move_tab {windowId:null}: extract ONE tab into a brand-new BACKGROUND normal
// window. `chrome.windows.create({tabId})` moves the existing tab in — no open+close,
// no new tab id — and goes down the SAME Chromium path a cross-window `tabs.move` takes,
// so it strips `pinned`. Two consequences handled here:
//
//   1. A PINNED tab is refused with `pinned_cross_window` (§9), the identical shield
//      the in-window cross-move honours: losing `pinned` across the move would destroy
//      the owner's only "do not touch by hand" signal.
//   2. The clock is preserved BY HAND. moveTab normally marks BOTH windows UP FRONT so
//      the target activation is not read as "a human looked at the tab", but the new
//      window's id does not exist until windows.create. So we mark the SOURCE before the
//      move (a neighbour activates there) and READ the tab's activity-map age; then AFTER
//      create — once its id exists — we mark the NEW window too AND re-seed the age. The
//      mark suppresses a late onActivated; the seed corrects one delivered during create.
//      Without both, the onActivated Chrome fires in the new window would rejuvenate the
//      tab and it would read as fresh for steps 4-8.
async function extractTabToNewWindow(tab, nowFn, map) {
  if (tab.pinned) {
    return fail(
      ERR_PINNED_CROSS_WINDOW,
      "a pinned tab is never moved across windows (§9) — unpin it, or move it inside its own window",
    );
  }
  // Mark the SOURCE before the move (its neighbour activation must not count as
  // activity). The new window is unmarkable — its id is unknown until windows.create,
  // and curatorCause is keyed by windowId — so its rejuvenation is undone by the restore
  // below rather than suppressed up front.
  await map.markCuratorCause(tab.windowId, nowFn());
  // Read the age the tab had BEFORE the move so it can be restored verbatim afterwards.
  const before = await map.readMap();
  const rec = before && before.tabs ? before.tabs[tab.id] : undefined;
  let win;
  try {
    win = await chrome.windows.create({ tabId: tab.id, focused: false, state: "normal" });
  } catch (e) {
    // The move failed => undo the source mark so a later REAL activation still counts.
    await map.clearCuratorCause(tab.windowId);
    const msg = String((e && e.message) || e);
    if (/drag/i.test(msg)) {
      return fail(ERR_BUSY_DRAGGING, msg);
    }
    // The tab was closed between the `get` above and windows.create; Chromium answers
    // "No tab with id: N". The vanished tab, not an internal fault (same as tabs.move).
    if (/no tab with id|no such tab/i.test(msg)) {
      return fail(ERR_NO_SUCH_TAB, msg);
    }
    return fail(ERR_INTERNAL, msg);
  }
  const created = win && win.tabs && win.tabs[0];
  const newWindowId = win && win.id;
  // Mark the NEW window curator-caused now that its id exists: Chrome fires an
  // onActivated in it (the moved tab becomes active in the fresh window) which must NOT
  // be read as a human touch. This closes the race the normal move avoids by marking
  // both windows UP FRONT: an onActivated delivered AFTER this mark is suppressed by it;
  // one Chrome already delivered BEFORE it (during windows.create) is corrected by the
  // seed below. Together they preserve the clock in every enqueue order.
  await map.markCuratorCause(newWindowId, nowFn());
  // Restore the pre-move clock AND churn (§5): re-seed lastActive/openedAt from the
  // record read above so the extracted tab stays exactly as old as it was, and CARRY its
  // docChanges/lastDocKey/selfNavigating — the tab keeps its id across windows.create, so
  // losing its self-navigation state would let its next doc change re-juvenate it (the
  // next pass must not see it as freshly touched). A tab with no prior record has nothing
  // to preserve.
  if (rec) {
    const nowMs = nowFn();
    await map.seedCuratorTab(
      tab.id,
      {
        seed_age_ms: nowMs - rec.lastActive,
        seed_opened_ago_ms: nowMs - rec.openedAt,
        seed_age_unknown: !!rec.ageUnknown,
        carry_doc_changes: rec.docChanges,
        carry_last_doc_key: rec.lastDocKey,
        carry_self_navigating: rec.selfNavigating,
      },
      nowMs,
    );
  }
  // Same shape as a normal move; `windowId` is the CREATED window and its tab is the
  // sole one, so index 0 (chrome reports it on the created window's tab).
  const resultIndex = created && created.index !== undefined ? created.index : 0;
  return ok({ tabId: tab.id, windowId: newWindowId, index: resultIndex });
}

async function moveTab(params, nowFn, map) {
  // Bulk: an `items` array is the LIST form — loop item by item, ONE frame back.
  if (Array.isArray(params.items)) {
    return await moveTabBulk(params, nowFn, map);
  }
  const tabId = params.tabId;
  const targetWindowId = params.windowId;
  // `windowId: null` is the "extract into a NEW window" address — the one legal
  // non-integer. Any OTHER non-integer (a string, undefined, a float) is still a
  // malformed frame refused at the edge.
  const extractToNew = targetWindowId === null;
  if (!extractToNew && !Number.isInteger(targetWindowId)) {
    return fail(ERR_PRECONDITION_FAILED, "move_tab requires an integer windowId or null");
  }
  // The position is optional; -1 is chrome.tabs.move's own "append to the end".
  // Anything below that is rejected HERE rather than left to throw as `internal`.
  // (The new-window path has no position to give — its tab is the window's only one.)
  const index = params.index === undefined || params.index === null ? -1 : params.index;
  if (!Number.isInteger(index) || index < -1) {
    return fail(ERR_PRECONDITION_FAILED, "move_tab index must be an integer >= -1");
  }

  // Never assume the tab is still there: the agent decided on a mirror that is
  // minutes old and the human may have closed the tab since.
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`);
  }

  if (extractToNew) {
    return await extractTabToNewWindow(tab, nowFn, map);
  }

  // The SAME eligibility predicate merge_windows applies to its target (§9): a
  // popup / devtools / app window and a fullscreen showcase are not places to drop a
  // tab into. Read LIVE, for merge_windows' reason — by command time the named
  // window may be closed or have become a popup. `no_window` is in the service's
  // _CLIENT_ERRORS set (src/api/instances.py), i.e. "your picture is stale, refetch".
  const windows = await chrome.windows.getAll();
  const target = windows.find((w) => w.id === targetWindowId);
  if (!isMergeableWindow(target)) {
    return fail(ERR_NO_WINDOW, `no eligible target window: ${targetWindowId}`);
  }

  const crossWindow = tab.windowId !== targetWindowId;
  if (crossWindow && tab.pinned) {
    return fail(
      ERR_PINNED_CROSS_WINDOW,
      "a pinned tab is never moved across windows (§9) — unpin it, or move it inside its own window",
    );
  }

  // Both windows get reshuffled by the move (the source activates a neighbour, the
  // target re-activates), so BOTH are marked before it and the mark is AWAITED —
  // exactly as close_tab and merge_windows do. Without it the agent's move reads as
  // "the human touched this tab" and resets the idle clock it was moved by.
  const marked = [...new Set([tab.windowId, targetWindowId])].filter(
    (id) => id !== undefined && id !== null,
  );
  await map.markCuratorCause(marked, nowFn());
  try {
    await chrome.tabs.move(tabId, { windowId: targetWindowId, index });
  } catch (e) {
    // The move failed => undo the mark so a later REAL activation still counts.
    await map.clearCuratorCause(marked);
    const msg = String((e && e.message) || e);
    // Chromium refuses tab edits mid-drag — transient busy, not a failure (§9).
    if (/drag/i.test(msg)) {
      return fail(ERR_BUSY_DRAGGING, msg);
    }
    // The tab was closed in the gap between the `get` above and the move; Chromium
    // answers "No tab with id: N". That is the vanished tab, not an internal fault,
    // and the caller reads the same code it would have got a millisecond earlier.
    if (/no tab with id|no such tab/i.test(msg)) {
      return fail(ERR_NO_SUCH_TAB, msg);
    }
    return fail(ERR_INTERNAL, msg);
  }
  return ok({ tabId, windowId: targetWindowId, index });
}

// --- bulk verbs (ONE frame per list, looped item by item) --------------------
//
// The socket carries ONE `command` frame whose params hold an `items` array, the extension LOOPS it in its own
// try/catch, and answers ONE `response` carrying `{results:[{index, ok, ...}]}`. The
// match key is `index` (position in the input) — an open item has no id before it
// opens. The native array forms (chrome.tabs.move/remove accept arrays) are NOT used:
// they are fail-fast and report nothing per element.
//
// PERF (§6 command budget): everything that is not per-item is hoisted OUT of the loop —
// ONE chrome.tabs.query({}), ONE chrome.windows.getLastFocused(), ONE activity-map read
// (only when an item actually needs it), and ONE markCuratorCause([...affected windows])
// BEFORE the loop. Else a 20-item list would do 20× runExclusive (loadMap+saveMap of the
// WHOLE map) and a 200-tab map can blow the cmd_timeout_ms budget.

// close_tab {items:[{tabId, expect?}]}. Loop, per-item guard re-check + remove, ONE
// frame back. The per-item `expect` is the SAME guard set as the single form (§6):
// today the pure bulk close sends none (behaves exactly like single close); only the
// bulk RELOCATE close carries url/notAudible/notPinned per item. The volatile guards
// are re-checked live against the ONE hoisted tab query / focus read / map read.
async function closeTabBulk(params, nowFn, map) {
  const items = params.items;
  // ONE tab query (id -> live tab), ONE focused-window read — hoisted out of the loop.
  const allTabs = await chrome.tabs.query({});
  const tabById = new Map(allTabs.map((t) => [t.id, t]));
  const focused = await chrome.windows.getLastFocused();
  // ONE map read, and only when an item actually needs the idle guard (none does today).
  const needMap = items.some(
    (it) => it && it.expect && typeof it.expect.minIdleMs === "number" && it.expect.minIdleMs > 0,
  );
  const mapSnapshot = needMap ? await map.readMap() : null;

  // Mark EVERY affected window ONCE before the loop (a close activates a neighbour in
  // each). Affected = windows of the items whose tab actually exists.
  const affected = [
    ...new Set(
      items
        .map((it) => tabById.get(it && it.tabId))
        .filter((t) => t && t.windowId !== undefined && t.windowId !== null)
        .map((t) => t.windowId),
    ),
  ];
  await map.markCuratorCause(affected, nowFn());

  const results = [];
  let removed = 0;
  const successWindows = new Set(); // windows that saw >=1 real close (a neighbour activated)
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    const tabId = item.tabId;
    const expect = item.expect || {};
    const tab = tabById.get(tabId);
    if (!tab) {
      results.push({ index, ok: false, tabId, error: ERR_NO_SUCH_TAB });
      continue;
    }
    // The SAME volatile guards the single close re-checks (§6) — live, per item.
    if (expect.url !== undefined && tab.url !== expect.url) {
      results.push({ index, ok: false, tabId, error: ERR_PRECONDITION_FAILED, message: "url diverged" });
      continue;
    }
    if (expect.notAudible && tab.audible) {
      results.push({ index, ok: false, tabId, error: ERR_PRECONDITION_FAILED, message: "became audible" });
      continue;
    }
    if (expect.notPinned && tab.pinned) {
      results.push({ index, ok: false, tabId, error: ERR_PRECONDITION_FAILED, message: "was pinned" });
      continue;
    }
    if (tab.active && focused && focused.focused && focused.id === tab.windowId) {
      results.push({ index, ok: false, tabId, error: ERR_PRECONDITION_FAILED, message: "active in focused window" });
      continue;
    }
    if (typeof expect.minIdleMs === "number" && expect.minIdleMs > 0) {
      const rec = mapSnapshot && mapSnapshot.tabs ? mapSnapshot.tabs[tabId] : undefined;
      const idleMs = rec ? nowFn() - rec.lastActive : -1;
      if (idleMs < expect.minIdleMs) {
        results.push({ index, ok: false, tabId, error: ERR_PRECONDITION_FAILED, message: "idle below minIdleMs" });
        continue;
      }
    }
    try {
      await chrome.tabs.remove(tabId);
      removed += 1;
      successWindows.add(tab.windowId);
      results.push({ index, ok: true, tabId });
    } catch (e) {
      results.push({ index, ok: false, tabId, error: ERR_INTERNAL, message: String((e && e.message) || e) });
    }
  }
  // Clear the mark of every affected window that saw NO successful close: no neighbour was
  // activated there, so keeping the mark would spuriously suppress a real user onActivated
  // for CURATOR_CAUSE_WINDOW_MS — worst in the focused window, whose active tab a guard just
  // refused. A window with >=1 close keeps its mark (a neighbour DID activate). This mirrors
  // the single close, which marks a window only around a real remove.
  const unusedWindows = affected.filter((w) => !successWindows.has(w));
  if (unusedWindows.length > 0) {
    await map.clearCuratorCause(unusedWindows);
  }
  return ok({ results });
}

// move_tab {items:[{tabId}], windowId, index?}. ONE shared target window + position for
// the whole list (windowId:null extract-to-new is refused at the MCP door — "one new
// window for all" is a different, unrequested op — so it never reaches here as a list).
async function moveTabBulk(params, nowFn, map) {
  const items = params.items;
  const targetWindowId = params.windowId;
  const index = params.index === undefined || params.index === null ? -1 : params.index;

  // Shared validation, hoisted: a bad index or an ineligible/vanished target fails EVERY
  // item identically and sends nothing to the browser.
  if (!Number.isInteger(index) || index < -1) {
    return ok({
      results: items.map((it, i) => ({
        index: i, ok: false, tabId: it && it.tabId,
        error: ERR_PRECONDITION_FAILED, message: "index must be an integer >= -1",
      })),
    });
  }
  const windows = await chrome.windows.getAll();
  const target = windows.find((w) => w.id === targetWindowId);
  const allTabs = await chrome.tabs.query({});
  const tabById = new Map(allTabs.map((t) => [t.id, t]));
  if (!isMergeableWindow(target)) {
    return ok({
      results: items.map((it, i) => ({
        index: i, ok: false, tabId: it && it.tabId,
        error: ERR_NO_WINDOW, message: `no eligible target window: ${targetWindowId}`,
      })),
    });
  }

  // Mark the target and every source window ONCE (a move re-activates in the target and
  // activates a neighbour in each emptied source).
  const affected = [
    ...new Set(
      [targetWindowId].concat(
        items
          .map((it) => tabById.get(it && it.tabId))
          .filter((t) => t && t.windowId !== undefined && t.windowId !== null)
          .map((t) => t.windowId),
      ),
    ),
  ];
  await map.markCuratorCause(affected, nowFn());

  const results = [];
  let moved = 0;
  const successWindows = new Set(); // windows a real move touched (source neighbour + target)
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] || {};
    const tabId = item.tabId;
    const tab = tabById.get(tabId);
    if (!tab) {
      results.push({ index: i, ok: false, tabId, error: ERR_NO_SUCH_TAB });
      continue;
    }
    // §9's pinned shield: a cross-window move silently strips `pinned`, so a pinned tab
    // is refused and stays put — exactly the single move's behaviour, per item.
    if (tab.windowId !== targetWindowId && tab.pinned) {
      results.push({ index: i, ok: false, tabId, error: ERR_PINNED_CROSS_WINDOW, message: "pinned cross-window" });
      continue;
    }
    try {
      await chrome.tabs.move(tabId, { windowId: targetWindowId, index });
      moved += 1;
      successWindows.add(tab.windowId);   // source: a neighbour activated as the tab left
      successWindows.add(targetWindowId); // target: the tab arrived (re-activated there)
      results.push({ index: i, ok: true, tabId, windowId: targetWindowId });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/drag/i.test(msg)) {
        results.push({ index: i, ok: false, tabId, error: ERR_BUSY_DRAGGING, message: msg });
      } else if (/no tab with id|no such tab/i.test(msg)) {
        results.push({ index: i, ok: false, tabId, error: ERR_NO_SUCH_TAB, message: msg });
      } else {
        results.push({ index: i, ok: false, tabId, error: ERR_INTERNAL, message: msg });
      }
    }
  }
  // Clear the mark of every affected window that saw NO successful move (same §5 reason as
  // the bulk close): a window whose items were all refused had no neighbour activated, so
  // its mark would spuriously suppress a real onActivated. A window touched by >=1 move
  // (as source or target) keeps its mark.
  const unusedWindows = affected.filter((w) => !successWindows.has(w));
  if (unusedWindows.length > 0) {
    await map.clearCuratorCause(unusedWindows);
  }
  return ok({ results });
}

// open_tab {items:[{url, pinned, active, seed_age_ms, seed_opened_ago_ms, seed_age_unknown}]}.
// The §9 target window is picked ONCE (hoisted) and every copy lands there; each item is
// still opened + seeded in its own try/catch so one bad url never aborts the list. This
// list form (not the MCP open_tab verb) is what the bulk relocate opens its copies with.
async function openTabBulk(params, nowFn, map) {
  const items = params.items;
  // ONE window pick for the whole list (null => zero normal windows: each item then
  // creates its own background window, exactly as the single path does).
  const windowId = await pickNormalWindowId();

  const results = [];
  // Seeds are collected and written ONCE after the loop (§5 clock inheritance): the
  // whole point of one frame per list is not paying per-element costs, and a per-item
  // seed is a full map load+save each. Deferring the write does not race onCreated any
  // worse than the single path already does — both land on the same mutation chain,
  // and the seed is what wins either way.
  const seeds = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    if (!isHttpUrl(item.url)) {
      results.push({ index, ok: false, error: ERR_PRECONDITION_FAILED, message: "only http/https urls" });
      continue;
    }
    let tab;
    try {
      tab = await createCuratorTab(item, windowId);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/drag/i.test(msg)) {
        results.push({ index, ok: false, error: ERR_BUSY_DRAGGING, message: msg });
        continue;
      }
      if (windowId !== null && /no window/i.test(msg)) {
        // The chosen window vanished mid-list — retry this item in a fresh window (the
        // auto-select fallback the single path uses; never for a caller-named window).
        try {
          tab = await createCuratorTab(item, null);
        } catch (e2) {
          results.push({ index, ok: false, error: ERR_INTERNAL, message: String((e2 && e2.message) || e2) });
          continue;
        }
      } else {
        results.push({ index, ok: false, error: ERR_INTERNAL, message: msg });
        continue;
      }
    }
    if (!tab || tab.id === undefined) {
      results.push({ index, ok: false, error: ERR_NO_WINDOW, message: "could not create tab" });
      continue;
    }
    seeds.push({ tabId: tab.id, seed: item });
    results.push({ index, ok: true, tabId: tab.id, windowId: tab.windowId });
  }
  if (seeds.length) await map.seedCuratorTabs(seeds, nowFn());
  return ok({ results });
}

// execute_js {code, tabId?, world?, awaitPromise?}. Gated on the options checkbox in
// chrome.storage.local, read FRESH here (default OFF). Off => js_disabled and NOT
// executed. On => run the code in the requested world via chrome.scripting.
//
// `awaitPromise` (default false) makes the source the body of an async function so
// top-level `await`/`return` work and chrome awaits the returned promise — see
// evalInWorld. Omitted, the eval path is unchanged.
async function executeJs(params) {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(ERR_JS_DISABLED, "execute_js is disabled in this copy's options");
  }
  // Edge-guard the TARGET tab's scheme, exactly like open_tab/navigate_tab (§12):
  // with <all_urls> granted, a raw target could inject into a file:///view-source:
  // page (a MAIN-world eval on file:// reads local files same-origin). Make the
  // http/https invariant independent of host_permissions, not a side effect of it.
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "execute_js target is not an http/https tab");
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: params.tabId },
    world: params.world || "MAIN",
    func: evalInWorld,
    args: [String(params.code == null ? "" : params.code), !!params.awaitPromise],
  });
  return ok({ results });
}

// --- chrome.debugger foundation: one shared session per tab (§12) -------------
//
// A tab takes ONE debugger client, and every debugger feature of this extension rides the SAME
// one: tabId -> { owners: Set<string>, attaching: Promise|null }. `acquireDebugger` attaches only
// when the tab has no session yet (concurrent acquirers await the same pending attach; a failed
// attach fails all of them and removes the session); `releaseDebugger` detaches only when the
// LAST owner leaves. So a background screenshot of a viewport-emulated tab, or a trace of a
// background tab under focus emulation, run side by side instead of refusing each other.
//
// HELD owners keep the session across calls: "focus" (set_focus_emulation), "capture"
// (start_ws_capture), "viewport" (set_viewport), "trace" (start_trace). TRANSIENT verbs
// (background screenshot, execute_js_debugger) take a unique token from `transientOwner()` and
// release it in a `finally`, piggybacking on a held session without detaching it. Each feature's
// teardown undoes only its OWN CDP state and releases only its OWN owner.
//
// ⚠️ MV3 LIFETIME: deliberately in-memory. The service worker can die and be resurrected, losing
// this map (chrome.debugger drops the dead worker's attachments too): every emulation lapses, the
// capture and the trace are lost, and a fresh verb re-attaches cleanly.
const debuggerSessions = new Map();
let transientSeq = 0;

function transientOwner() {
  transientSeq += 1;
  return `transient:${transientSeq}`;
}

// Join `owner` to the tab's debugger session, attaching first when there is none. Resolves true
// once the session is attached and `owner` is in it, false when the attach failed (DevTools open on
// the tab, or a foreign client holds it) or the session was dropped while it was being attached.
async function acquireDebugger(tabId, owner) {
  let session = debuggerSessions.get(tabId);
  if (!session) {
    const created = { owners: new Set(), attaching: null };
    created.attaching = chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION).then(
      () => {
        created.attaching = null;
      },
      (e) => {
        if (debuggerSessions.get(tabId) === created) debuggerSessions.delete(tabId);
        throw e;
      },
    );
    debuggerSessions.set(tabId, created);
    session = created;
  }
  if (session.attaching) {
    try {
      await session.attaching;
    } catch {
      return false;
    }
  }
  // onDetach may have dropped the session while the attach was in flight.
  if (debuggerSessions.get(tabId) !== session) return false;
  session.owners.add(owner);
  return true;
}

// Leave the tab's session; the last owner out detaches. Releasing an owner that is not in the
// session (already released, or the session was dropped by onDetach) is a no-op.
async function releaseDebugger(tabId, owner) {
  const session = debuggerSessions.get(tabId);
  if (!session || !session.owners.delete(owner)) return;
  if (session.owners.size > 0) return;
  debuggerSessions.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already gone (tab closed, DevTools took it) — nothing left to undo on the browser side.
  }
}

function holdsDebugger(tabId, owner) {
  const session = debuggerSessions.get(tabId);
  return !!session && session.owners.has(owner);
}

// Network capture buffers (§12): tabId -> { url|null, frames: [], dropped, bytes, requests:
// Map, requestsDropped }. `frames` is a ring buffer of the tab's captured WS frames; `url` is the
// socket URL learned from `Network.webSocketCreated`; `dropped` counts frames the ring evicted on
// overflow (surfaced to the agent, never a silent loss); `bytes` is the running weight of the
// buffered text payloads, kept incrementally so the byte cap does not rescan on every frame.
// `requests` holds the tab's HTTP requests by CDP requestId in arrival order (a ring of
// NET_MAX_REQUESTS, evictions counted in `requestsDropped`).
//
// Deliberately in-memory and lost on MV3 SW death (the debugger detaches implicitly then, too):
// a resurrected worker starts with no capture and a fresh `start_ws_capture` re-attaches
// cleanly. The buffer is never persisted — page data does not outlive the worker on disk.
const wsCaptureTabs = new Map();

// Running traces (§12): tabId -> { onComplete: fn|null, onDetach: fn|null }. `stop_trace` installs
// both while it waits for `Tracing.tracingComplete`; `handleDebuggerEvent` calls the first with the
// stream handle, `handleDebuggerDetach` the second.
const traceTabs = new Map();

// Ring-buffer ceilings for a single tab's capture. On overflow the OLDEST frame is evicted and
// `dropped` is incremented — no silent truncation. WS_MAX_BUFFER_BYTES caps the summed weight
// of buffered TEXT payloads (binary frames store only a size marker, so they weigh nothing);
// the byte cap never evicts the sole newest frame, so a single frame larger than the whole
// budget is still held (and size-capped at read time) rather than dropped on arrival.
const WS_MAX_FRAMES = 500;
const WS_MAX_BUFFER_BYTES = 1_000_000;

// Ring ceiling for a tab's recorded HTTP requests: past it the OLDEST request is evicted and
// `requestsDropped` grows, like WS_MAX_FRAMES. A row of list_network_requests shows at most
// NET_ROW_URL_MAX characters of the url.
const NET_MAX_REQUESTS = 1000;
const NET_ROW_URL_MAX = 300;

// UTF-8 weight of a frame's stored payload: text frames weigh their bytes, binary frames weigh
// nothing (their payload is not stored — only an {opcode, size} marker). One encoder instance,
// reused, so a busy socket does not allocate one per frame. Called EXACTLY ONCE per frame, at
// push time — the result is cached on the frame (see `wsPushFrame`) and reused everywhere else.
const wsTextEncoder = new TextEncoder();
function wsFrameWeight(frame) {
  return typeof frame.text === "string" ? wsTextEncoder.encode(frame.text).length : 0;
}

// Append one captured frame and enforce the ring ceilings, dropping OLDEST-first on overflow.
function wsPushFrame(rec, frame) {
  // Compute the UTF-8 weight ONCE, here at push, and cache it on the frame as `_w`. Eviction
  // below and the later drain in `readWsFrames` both reuse `_w` rather than re-encoding the
  // payload — a busy socket would otherwise encode the same text up to 3× (push + evict + read).
  // `_w` is INTERNAL bookkeeping: it is stripped from every frame handed back to the agent (see
  // `readWsFrames`), never surfaced.
  frame._w = wsFrameWeight(frame);
  rec.frames.push(frame);
  rec.bytes += frame._w;
  while (
    rec.frames.length > WS_MAX_FRAMES ||
    (rec.bytes > WS_MAX_BUFFER_BYTES && rec.frames.length > 1)
  ) {
    const old = rec.frames.shift();
    rec.bytes -= old._w;
    rec.dropped += 1;
  }
}

// The chrome.debugger protocol version to attach with (CDP 1.3).
const DEBUGGER_PROTOCOL_VERSION = "1.3";

// chrome.debugger.onDetach cleanup (§12). Registered ONCE at SW init (service-worker.js).
// The debugger detaches on its own for reasons outside our verbs — the human closed the tab
// (`target_closed`) or opened DevTools on it (`canceled_by_user`). The session is gone, and with
// it every feature's state on the tab: the session record (else a later acquire would skip the
// attach and the sendCommand would throw), the capture buffer (else it would HANG in worker memory
// with no verb left that could end it), and a running trace (a stop waiting on it fails at once).
export function handleDebuggerDetach(source) {
  if (source && typeof source.tabId === "number") {
    debuggerSessions.delete(source.tabId);
    wsCaptureTabs.delete(source.tabId);
    const trace = traceTabs.get(source.tabId);
    traceTabs.delete(source.tabId);
    if (trace && trace.onDetach) trace.onDetach();
  }
}

// Record one HTTP request event into the capture (§12). A request is keyed by its CDP requestId;
// a redirect re-sends `requestWillBeSent` with the same id, so it keeps ONE record whose `url` is
// the final address and whose `redirects` lists the earlier ones. Events for a request that
// started before the capture (no record) are ignored.
function netRecordEvent(rec, method, params) {
  const p = params || {};
  const id = p.requestId;
  if (method === "Network.requestWillBeSent") {
    const request = p.request || {};
    const known = rec.requests.get(id);
    if (known && p.redirectResponse) {
      known.redirects.push(known.url);
      known.url = request.url;
      known.method = request.method;
      known.requestHeaders = request.headers || {};
      known.postData = request.postData;
      return;
    }
    rec.requests.set(id, {
      id,
      method: request.method,
      url: request.url,
      redirects: [],
      type: p.type,
      ts: p.timestamp,
      status: null,
      mime: null,
      size: null,
      failed: null,
      requestHeaders: request.headers || {},
      postData: request.postData,
      responseHeaders: null,
    });
    while (rec.requests.size > NET_MAX_REQUESTS) {
      rec.requests.delete(rec.requests.keys().next().value);
      rec.requestsDropped += 1;
    }
    return;
  }
  const known = rec.requests.get(id);
  if (!known) return;
  if (method === "Network.responseReceived") {
    const response = p.response || {};
    known.status = response.status;
    known.mime = response.mimeType;
    known.responseHeaders = response.headers || {};
    if (p.type) known.type = p.type;
  } else if (method === "Network.loadingFinished") {
    known.size = p.encodedDataLength;
  } else if (method === "Network.loadingFailed") {
    known.failed = p.errorText || "failed";
  }
}

const NET_EVENTS = new Set([
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
]);

// chrome.debugger.onEvent sink (§12). Registered ONCE at SW init (service-worker.js)
// alongside onDetach. `Tracing.tracingComplete` goes to the tab's waiting stop_trace; every other
// event is serviced only for a tab with a live capture record. HTTP request events go to
// `netRecordEvent`; on `Network.webSocketCreated` the socket URL is stamped onto the record; on a
// frame received/sent a compact entry is buffered — for a TEXT frame (opcode 1) the payload is
// kept as `text`, for anything else ONLY an {opcode, size} marker is kept so binary blobs never
// flood the buffer (or, later, the agent's context).
export function handleDebuggerEvent(source, method, params) {
  if (!source || typeof source.tabId !== "number") return;
  if (method === "Tracing.tracingComplete") {
    const trace = traceTabs.get(source.tabId);
    if (trace && trace.onComplete) trace.onComplete(params || {});
    return;
  }
  const rec = wsCaptureTabs.get(source.tabId);
  if (!rec) return; // not capturing this tab
  if (NET_EVENTS.has(method)) {
    netRecordEvent(rec, method, params);
    return;
  }
  if (method === "Network.webSocketCreated") {
    if (params && typeof params.url === "string") rec.url = params.url;
    return;
  }
  const dir =
    method === "Network.webSocketFrameReceived"
      ? "recv"
      : method === "Network.webSocketFrameSent"
        ? "sent"
        : null;
  if (dir === null) return; // any other Network.* event is not a frame we buffer
  const response = (params && params.response) || {};
  const opcode = response.opcode;
  const ts = params && params.timestamp;
  const payloadData = typeof response.payloadData === "string" ? response.payloadData : "";
  // opcode 1 = text (payloadData is a UTF-8 string, kept verbatim). Every other opcode —
  // binary (2), or a control frame (close/ping/pong) — carries base64 or nothing useful to the
  // agent, so store only its size, never the payload.
  const frame =
    opcode === 1
      ? { dir, opcode, ts, text: payloadData }
      : { dir, opcode, ts, size: payloadData.length, binary: true };
  wsPushFrame(rec, frame);
}

// Test-only: reset the module-level debugger state between cases (the structures are
// process-global, so a leftover entry from one test would leak into the next).
export function __resetDebuggerState() {
  debuggerSessions.clear();
  wsCaptureTabs.clear();
  traceTabs.clear();
  transientSeq = 0;
}

// The JS & Debugger checkbox (ALLOW_EXECUTE_JS_KEY), read fresh on every gated verb.
async function debuggerAllowed() {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  return !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
}

// The shared target guard of the debugger verbs that attach: the tab exists, is loaded and is an
// http/https page (the debugger never attaches a chrome://, file:// or other privileged surface).
// Answers `{tab}` or `{failure}`.
async function debuggerTarget(tabId, verb) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { failure: fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`) };
  }
  const discarded = discardedFail(tab, tabId);
  if (discarded) return { failure: discarded };
  if (!isHttpUrl(tab.url)) {
    return { failure: fail(ERR_PRECONDITION_FAILED, `${verb} target is not an http/https tab`) };
  }
  return { tab };
}

const ATTACH_FAILED =
  "could not attach debugger — DevTools open on this tab, or another client attached";

// set_focus_emulation {tabId, enabled} (§12). Makes a BACKGROUND tab behave as
// focused (no timer throttling) without taking the screen from the human. STATEFUL: the
// emulation holds only while the debugger is attached.
//
//   enabled=true  — join the tab's debugger session as owner "focus" (attaching if there is
//                   none) and turn emulation on, then KEEP the session. Idempotent: a repeat
//                   enable just re-sends the command.
//   enabled=false — turn emulation off (best-effort) and release "focus"; the session detaches
//                   only if no other feature holds it. A tab without focus emulation is an
//                   idempotent no-op success. Teardown, so NOT behind the checkbox or the tab
//                   checks (like the set_viewport reset): a teardown that could be refused would
//                   leave the session and its "being debugged" bar up.
//
// The enable is gated at the edge by the SINGLE JS & Debugger checkbox (ALLOW_EXECUTE_JS_KEY),
// exactly like execute_js — but it carries NO arbitrary code and writes NO js_audit row.
async function setFocusEmulation(params) {
  const tabId = params.tabId;
  if (!params.enabled) {
    // Only focus emulation's own CDP state and owner are touched — a capture, viewport or trace
    // sharing the session keeps it.
    if (holdsDebugger(tabId, "focus")) {
      // Best-effort: a sendCommand that throws (the tab is mid-teardown) must not stop the release.
      try {
        await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", {
          enabled: false,
        });
      } catch {
        // fall through to the release
      }
      await releaseDebugger(tabId, "focus");
    }
    return ok({ enabled: false });
  }
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(ERR_JS_DISABLED, "JS & Debugger is disabled in this copy's options");
  }
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`);
  }
  // Edge-guard the target scheme like every other debugger/scripting verb (§12): the
  // debugger must never attach to a chrome://, file:// or other privileged surface.
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "set_focus_emulation target is not an http/https tab");
  }
  // A discarded tab cannot be attached: `chrome.debugger.attach` on it fails with the opaque
  // manifest error, so refuse honestly with `tab_discarded` before the attach.
  const discarded = discardedFail(tab, tabId);
  if (discarded) return discarded;
  // Join the session only if focus emulation does not already hold it, so the sendCommand
  // catch below rolls back only an ownership THIS call took: a failed re-issue must not tear
  // down an earlier, working enable.
  const joinedNow = !holdsDebugger(tabId, "focus");
  if (joinedNow && !(await acquireDebugger(tabId, "focus"))) {
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
  } catch (e) {
    if (joinedNow) await releaseDebugger(tabId, "focus");
    return fail(
      ERR_DEBUGGER_ATTACH,
      `could not enable focus emulation: ${String((e && e.message) || e)}`,
    );
  }
  return ok({ enabled: true });
}

// --- Network capture: WS frames + HTTP requests (§12) -----------------------
//
// start joins the tab's debugger session as owner "capture", turns on `Network.*` delivery, and
// opens the buffers `handleDebuggerEvent` fills — WS frames and HTTP requests; read_ws_frames
// drains the frames, list_network_requests / get_network_request read the requests; stop disables
// the domain and releases the owner. The capture carries PAGE DATA (a messenger's conversation),
// so start rides the SAME gate as execute_js — the checkbox here, and a js_audit row on the
// service side (src/ext/commands.py) before the send. The readers and stop carry no code and no
// new authorisation, so none writes a row.

// start_ws_capture {tabId} -> {ok}. Gated by the single JS & Debugger checkbox, guards the
// target scheme; a second start on a capturing tab is `precondition_failed`. If
// `Network.enable` fails, the owner is released again (detaching a session this call attached).
async function startWsCapture(params) {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(ERR_JS_DISABLED, "JS & Debugger is disabled in this copy's options");
  }
  const tabId = params.tabId;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`);
  }
  // A discarded tab cannot be attached — `chrome.debugger.attach` fails on it with the
  // opaque manifest error — so refuse honestly with `tab_discarded` before the attach.
  const discarded = discardedFail(tab, tabId);
  if (discarded) return discarded;
  // Edge-guard the target scheme like every other debugger verb (§12): never attach to a
  // chrome://, file:// or other privileged surface.
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "start_ws_capture target is not an http/https tab");
  }
  if (wsCaptureTabs.has(tabId)) {
    return fail(ERR_PRECONDITION_FAILED, "a capture is already running on this tab");
  }
  // Claim the tab's capture slot BEFORE the first await, so a concurrent second start sees it and
  // refuses instead of releasing the owner this call takes. Events only arrive after Network.enable.
  const rec = {
    url: null,
    frames: [],
    dropped: 0,
    bytes: 0,
    requests: new Map(),
    requestsDropped: 0,
  };
  wsCaptureTabs.set(tabId, rec);
  if (!(await acquireDebugger(tabId, "capture"))) {
    if (wsCaptureTabs.get(tabId) === rec) wsCaptureTabs.delete(tabId);
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.enable", {});
  } catch (e) {
    if (wsCaptureTabs.get(tabId) === rec) wsCaptureTabs.delete(tabId);
    await releaseDebugger(tabId, "capture");
    return fail(
      ERR_DEBUGGER_ATTACH,
      `could not enable Network domain: ${String((e && e.message) || e)}`,
    );
  }
  return ok({ ok: true });
}

// read_ws_frames {tabId, maxBytes?} -> {ok, frames, dropped, url, remaining}. DRAINING: the
// returned frames are removed from the buffer, so a repeat read yields only NEW frames. The
// drain is bounded by `maxBytes` of summed text payload — frames past the budget stay in the
// buffer as the TAIL (never dropped), reported via `remaining` so the agent knows to read
// again. At least one frame is always returned, so a single frame larger than the budget
// cannot wedge the buffer. `dropped` (overflow evictions since the last read) is returned and
// reset. A tab with no active capture is `precondition_failed` — a distinct fact from an
// empty buffer.
function readWsFrames(params) {
  const tabId = params.tabId;
  const rec = wsCaptureTabs.get(tabId);
  if (!rec) {
    return fail(ERR_PRECONDITION_FAILED, "no active ws capture on this tab");
  }
  // maxBytes <= 0 / non-numeric means "no cap" here; the service validates it to a positive
  // integer before the round trip, so this is only the extension's own belt-and-suspenders.
  const limit =
    typeof params.maxBytes === "number" && params.maxBytes > 0 ? params.maxBytes : Infinity;
  const frames = [];
  let used = 0;
  while (rec.frames.length > 0) {
    // Reuse the weight cached at push (`_w`) instead of re-encoding the payload here.
    const weight = rec.frames[0]._w;
    // Stop BEFORE exceeding the budget — but always take at least the first frame, so an
    // oversized single frame still makes progress instead of pinning the buffer forever.
    if (frames.length > 0 && used + weight > limit) break;
    // Drain the frame, stripping the internal `_w` cache from the OUTBOUND copy so it never
    // reaches the agent — the returned shape stays exactly {dir, opcode, ts, ...}. `_w` is
    // destructured off only to omit it; the rest (`outbound`) is what ships.
    const { _w, ...outbound } = rec.frames.shift();
    frames.push(outbound);
    rec.bytes -= weight;
    used += weight;
  }
  const dropped = rec.dropped;
  rec.dropped = 0;
  return ok({ frames, dropped, url: rec.url, remaining: rec.frames.length });
}

// stop_ws_capture {tabId} -> {ok}. Pure idempotent teardown: best-effort `Network.disable`
// (in try — a tab mid-teardown must not stop the cleanup), drop the capture buffers, release the
// "capture" owner (the session detaches only if no other feature holds it). A tab with no capture
// is an idempotent success — there is nothing to gate here (no checkbox, no scheme guard):
// teardown must always be able to run, including after the checkbox was turned off mid-capture.
async function stopWsCapture(params) {
  const tabId = params.tabId;
  if (!wsCaptureTabs.has(tabId)) {
    return ok({ ok: true });
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.disable", {});
  } catch {
    // fall through to the release
  }
  wsCaptureTabs.delete(tabId);
  await releaseDebugger(tabId, "capture");
  return ok({ ok: true });
}

// The UTF-8 length of `value` serialised as JSON — the weight a row adds to a reply.
function jsonWeight(value) {
  return wsTextEncoder.encode(JSON.stringify(value)).length;
}

// list_network_requests {tabId, urlContains?, maxBytes?} -> {requests, total, omitted, dropped}.
// A NON-draining read of the capture's request buffer: the same rows come back on the next call.
// Rows carry no headers and a url cut to NET_ROW_URL_MAX characters; `urlContains` filters by a
// case-insensitive substring of the full url. The NEWEST matching rows that fit `maxBytes` (their
// summed JSON weight) are returned in chronological order; `total` counts every match, `omitted`
// the matches left out by the budget, `dropped` the requests the ring evicted since the start. A
// tab with no capture is `precondition_failed`.
function listNetworkRequests(params) {
  const rec = wsCaptureTabs.get(params.tabId);
  if (!rec) {
    return fail(ERR_PRECONDITION_FAILED, "no active capture on this tab (start_ws_capture first)");
  }
  const limit =
    typeof params.maxBytes === "number" && params.maxBytes > 0 ? params.maxBytes : Infinity;
  const needle =
    typeof params.urlContains === "string" && params.urlContains !== ""
      ? params.urlContains.toLowerCase()
      : null;
  const matches = [...rec.requests.values()].filter(
    (r) => needle === null || String(r.url || "").toLowerCase().includes(needle),
  );
  const rows = [];
  let used = 0;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const r = matches[i];
    const url = String(r.url || "");
    const row = {
      id: r.id,
      method: r.method,
      url: url.length > NET_ROW_URL_MAX ? url.slice(0, NET_ROW_URL_MAX) + "…" : url,
      type: r.type,
      status: r.status,
      mime: r.mime,
      size: r.size,
      failed: r.failed,
      ts: r.ts,
    };
    const weight = jsonWeight(row);
    if (used + weight > limit) break;
    rows.push(row);
    used += weight;
  }
  rows.reverse();
  return ok({
    requests: rows,
    total: matches.length,
    omitted: matches.length - rows.length,
    dropped: rec.requestsDropped,
  });
}

// The decoded byte length of a base64 string.
function base64DecodedSize(b64) {
  const s = String(b64 || "");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

// get_network_request {tabId, requestId, maxBytes?} -> {request, body, truncated?, totalBytes?,
// reason?}. The full record of one captured request plus its response body, fetched with
// `Network.getResponseBody` on the live session. A text body is cut to `maxBytes` UTF-8 bytes
// (`truncated` + `totalBytes`); a base64 (binary) body comes back as `{binary, size}` only; a body
// the browser no longer has (evicted, still loading, a redirect, a failed request) is `null` with
// the browser's `reason`. No capture, or a request id the capture does not hold, is
// `precondition_failed`.
async function getNetworkRequest(params) {
  const tabId = params.tabId;
  const rec = wsCaptureTabs.get(tabId);
  if (!rec) {
    return fail(ERR_PRECONDITION_FAILED, "no active capture on this tab (start_ws_capture first)");
  }
  const entry = rec.requests.get(params.requestId);
  if (!entry) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `request ${params.requestId} is not in this tab's capture (never seen, or evicted)`,
    );
  }
  const request = { ...entry, redirects: [...entry.redirects] };
  let got;
  try {
    got = await chrome.debugger.sendCommand({ tabId }, "Network.getResponseBody", {
      requestId: params.requestId,
    });
  } catch (e) {
    return ok({ request, body: null, reason: String((e && e.message) || e) });
  }
  if (got && got.base64Encoded) {
    return ok({ request, body: { binary: true, size: base64DecodedSize(got.body) } });
  }
  const text = String((got && got.body) || "");
  const limit =
    typeof params.maxBytes === "number" && params.maxBytes > 0 ? params.maxBytes : Infinity;
  const bytes = wsTextEncoder.encode(text);
  if (bytes.length <= limit) {
    return ok({ request, body: text });
  }
  // Cut on a byte boundary and drop a severed trailing UTF-8 sequence rather than end in U+FFFD.
  let cut = limit;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  const body = new TextDecoder().decode(bytes.subarray(0, cut));
  return ok({ request, body, truncated: true, totalBytes: bytes.length });
}

// --- set_viewport: emulate a screen size (§12) -------------------------------

// set_viewport {tabId, width?, height?, deviceScaleFactor?, mobile?} -> {width, height,
// deviceScaleFactor, mobile} | {cleared}. With a width or a height: `Emulation.setDeviceMetricsOverride`
// on the tab's session, held as owner "viewport" (a repeat call re-sends the override; an absent
// dimension or scale factor is 0, CDP's "do not override"). Gated like set_focus_emulation (checkbox,
// existing/loaded/http tab). With neither: `Emulation.clearDeviceMetricsOverride` and release —
// idempotent teardown, NOT behind the checkbox, like stop_ws_capture.
async function setViewport(params) {
  const tabId = params.tabId;
  const width = typeof params.width === "number" ? params.width : null;
  const height = typeof params.height === "number" ? params.height : null;
  if (width === null && height === null) {
    if (holdsDebugger(tabId, "viewport")) {
      try {
        await chrome.debugger.sendCommand({ tabId }, "Emulation.clearDeviceMetricsOverride", {});
      } catch {
        // fall through to the release
      }
      await releaseDebugger(tabId, "viewport");
    }
    return ok({ cleared: true });
  }
  if (!(await debuggerAllowed())) {
    return fail(ERR_JS_DISABLED, "JS & Debugger is disabled in this copy's options");
  }
  const target = await debuggerTarget(tabId, "set_viewport");
  if (target.failure) return target.failure;
  const metrics = {
    width: width === null ? 0 : width,
    height: height === null ? 0 : height,
    deviceScaleFactor:
      typeof params.deviceScaleFactor === "number" ? params.deviceScaleFactor : 0,
    mobile: !!params.mobile,
  };
  const joinedNow = !holdsDebugger(tabId, "viewport");
  if (joinedNow && !(await acquireDebugger(tabId, "viewport"))) {
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Emulation.setDeviceMetricsOverride", metrics);
  } catch (e) {
    if (joinedNow) await releaseDebugger(tabId, "viewport");
    return fail(
      ERR_PRECONDITION_FAILED,
      `could not set the viewport: ${String((e && e.message) || e)}`,
    );
  }
  return ok(metrics);
}

// --- performance trace (§12) -------------------------------------------------

// The categories chrome-devtools-mcp's performance_start_trace records, so the trace carries what
// the DevTools Performance panel shows: "-*", then DevTools' DefaultCategories plus the
// JsSampling and Screenshot optional groups. Sources: chrome-devtools-mcp
// src/tools/performance.ts (commit 1d692d31ae370105afcf4d826dc36f1c4c22e21a), which spreads
// DevTools.TracingDefaultCategories / TracingOptionalCategories from devtools-frontend
// front_end/models/trace/types/TraceEvents.ts (commit 670c8f222bf3cca94e680d1403dcfe5db01315fb).
// A leading "-" excludes, the way puppeteer's tracing.start splits the list.
const TRACE_CATEGORIES = [
  "-*",
  "blink.console",
  "blink.user_timing",
  "loading",
  "devtools.timeline",
  "disabled-by-default-devtools.target-rundown",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.v8-source-rundown-sources",
  "disabled-by-default-devtools.v8-source-rundown",
  "disabled-by-default-layout_shift.debug",
  "disabled-by-default-v8.inspector",
  "disabled-by-default-v8.cpu_profiler.hires",
  "disabled-by-default-lighthouse",
  "v8.execute",
  "v8",
  "cppgc",
  "navigation,rail",
  "disabled-by-default-v8.cpu_profiler",
  "disabled-by-default-devtools.screenshot",
];

// start_trace {tabId} -> {ok}. `Tracing.start` (stream transfer) on the tab's session, held as
// owner "trace". The main frame's id and url are read first (`Page.getFrameTree`) for the event
// stop_trace synthesizes (see withTracingStarted). Gated by the checkbox and the target guards; a
// second start on a tracing tab is `precondition_failed`, and so is a `Tracing.start` the browser
// refuses.
async function startTrace(params) {
  const tabId = params.tabId;
  if (!(await debuggerAllowed())) {
    return fail(ERR_JS_DISABLED, "JS & Debugger is disabled in this copy's options");
  }
  const target = await debuggerTarget(tabId, "start_trace");
  if (target.failure) return target.failure;
  if (traceTabs.has(tabId)) {
    return fail(ERR_PRECONDITION_FAILED, "a trace is already running on this tab");
  }
  // Claim the slot before the first await so a concurrent second start refuses (see startWsCapture).
  const trace = { onComplete: null, onDetach: null, mainFrame: null };
  traceTabs.set(tabId, trace);
  if (!(await acquireDebugger(tabId, "trace"))) {
    if (traceTabs.get(tabId) === trace) traceTabs.delete(tabId);
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    const tree = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree", {});
    const main = tree && tree.frameTree && tree.frameTree.frame;
    if (main && main.id) trace.mainFrame = { frame: main.id, url: main.url || "" };
  } catch {
    // No main frame to name: the trace is saved as recorded.
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, "Tracing.start", {
      transferMode: "ReturnAsStream",
      traceConfig: {
        includedCategories: TRACE_CATEGORIES.filter((c) => !c.startsWith("-")),
        excludedCategories: TRACE_CATEGORIES.filter((c) => c.startsWith("-")).map((c) =>
          c.slice(1),
        ),
      },
    });
  } catch (e) {
    if (traceTabs.get(tabId) === trace) traceTabs.delete(tabId);
    await releaseDebugger(tabId, "trace");
    return fail(
      ERR_PRECONDITION_FAILED,
      `could not start tracing: ${String((e && e.message) || e)}`,
    );
  }
  return ok({ ok: true });
}

// Bytes -> base64, in slices: one String.fromCharCode over a multi-MB buffer overflows the
// argument list.
function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Read a CDP IO stream to its end and close it; answers the concatenated bytes.
async function readTraceStream(tabId, handle) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const got = await chrome.debugger.sendCommand({ tabId }, "IO.read", { handle });
    const data = String((got && got.data) || "");
    let bytes;
    if (got && got.base64Encoded) {
      const bin = atob(data);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = wsTextEncoder.encode(data);
    }
    chunks.push(bytes);
    total += bytes.length;
    if (!got || got.eof) break;
  }
  await chrome.debugger.sendCommand({ tabId }, "IO.close", { handle });
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// Phases whose events set the trace bounds in the DevTools trace engine (MetaHandler, below).
const TRACE_BOUNDS_PHASES = new Set(["B", "E", "X", "I"]);

// Adds the TracingStartedInBrowser event a chrome.debugger trace lacks, so the DevTools trace
// engine reads the file as a page trace (main frame, navigations, Insights) instead of a generic
// one. Chromium emits that event from the browser process (TracingHandler::EmitFrameTree) and
// drops the browser process from an untrusted client's trace — an extension is one — in
// content/browser/devtools/protocol/tracing_handler.cc (commit
// 0d6289318317a0b26fa92403d88146cef518443d). The event here is SYNTHESIZED, and says so in
// `args.synthesized`. It carries only what devtools-frontend's
// front_end/models/trace/handlers/MetaHandler.ts (commit e3a9c0b94a459a526d579d343d1b6eafe8f8ecc7)
// reads from it: `ts` (the trace start; the earliest bounds-phase timestamp, so the bounds stay as
// recorded), `args.data` and, per frame, `frame`, `url`, `processId`, no `parent`, and both
// `isOutermostMainFrame` and `isInPrimaryMainFrame` true. The renderer is the process whose
// CrRendererMain thread has the earliest event naming the main frame; the event sits on that
// thread. It goes FIRST in the file: the engine handles events in file order, and a navigationStart
// counts for the main frame only once the main frame is known. A trace that already has the
// event, has no such renderer, or does not parse is returned as recorded.
function withTracingStarted(bytes, mainFrame) {
  if (!mainFrame) return bytes;
  let doc;
  try {
    doc = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return bytes;
  }
  const events = doc && Array.isArray(doc.traceEvents) ? doc.traceEvents : null;
  if (!events) return bytes;
  const rendererMain = new Set();
  let start = Infinity;
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    if (e.name === "TracingStartedInBrowser") return bytes;
    if (e.ph === "M" && e.name === "thread_name" && e.args && e.args.name === "CrRendererMain") {
      rendererMain.add(`${e.pid}:${e.tid}`);
    }
    if (TRACE_BOUNDS_PHASES.has(e.ph) && typeof e.ts === "number" && e.ts > 0 && e.ts < start) {
      start = e.ts;
    }
  }
  let host = null;
  for (const e of events) {
    if (!e || !e.args || !rendererMain.has(`${e.pid}:${e.tid}`)) continue;
    const a = e.args;
    const frameId = a.frame || (a.data && a.data.frame) || (a.beginData && a.beginData.frame);
    if (frameId === mainFrame.frame && (host === null || e.ts < host.ts)) host = e;
  }
  if (!host || start === Infinity) return bytes;
  events.unshift({
    name: "TracingStartedInBrowser",
    ph: "I",
    cat: "disabled-by-default-devtools.timeline",
    ts: start,
    pid: host.pid,
    tid: host.tid,
    args: {
      data: {
        frames: [
          {
            frame: mainFrame.frame,
            url: mainFrame.url,
            processId: host.pid,
            isOutermostMainFrame: true,
            isInPrimaryMainFrame: true,
          },
        ],
      },
      synthesized: true,
    },
  });
  return wsTextEncoder.encode(JSON.stringify(doc));
}

// stop_trace {tabId, timeoutMs} -> {path, bytes}. `Tracing.end`, wait for
// `Tracing.tracingComplete`, read the trace stream to its end, close it, release "trace", add the
// synthesized TracingStartedInBrowser (withTracingStarted), then
// save the JSON — a file the DevTools Performance panel loads — into the browser's download dir
// through chrome.downloads (a `data:` URL: an MV3 worker has no URL.createObjectURL) and wait for
// the download like download_file. One deadline of `timeoutMs` covers the wait for the trace and
// the download. Teardown, so NOT behind the checkbox; no trace on the tab — never started, or the
// debugger detached mid-trace — is `precondition_failed`.
async function stopTrace(params, nowFn, sleep) {
  const tabId = params.tabId;
  const trace = traceTabs.get(tabId);
  if (!trace || trace.onComplete) {
    return fail(ERR_PRECONDITION_FAILED, "no trace is running on this tab");
  }
  const started = nowFn();
  const completed = new Promise((resolve) => {
    trace.onComplete = (event) => resolve({ event });
    trace.onDetach = () => resolve({ detached: true });
    sleep(params.timeoutMs).then(() => resolve({ timeout: true }));
  });
  let bytes;
  try {
    await chrome.debugger.sendCommand({ tabId }, "Tracing.end", {});
    const outcome = await completed;
    if (outcome.detached) {
      return fail(ERR_PRECONDITION_FAILED, "the debugger detached from the tab mid-trace");
    }
    if (outcome.timeout) {
      return fail(
        ERR_PRECONDITION_FAILED,
        `the trace did not complete within ${params.timeoutMs}ms`,
      );
    }
    bytes = await readTraceStream(tabId, outcome.event.stream);
  } catch (e) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `could not collect the trace: ${String((e && e.message) || e)}`,
    );
  } finally {
    if (traceTabs.get(tabId) === trace) traceTabs.delete(tabId);
    await releaseDebugger(tabId, "trace");
  }
  bytes = withTracingStarted(bytes, trace.mainFrame);
  // The name is fixed rather than caller-supplied: chrome.downloads throws "Invalid filename" on
  // many names, and that throw lands AFTER the trace was read and the session released, so the
  // trace would be lost. The agent moves the file where it needs it, as after download_file.
  const downloadId = await chrome.downloads.download({
    url: "data:application/json;base64," + bytesToBase64(bytes),
    filename: `trace-${tabId}-${started}.json`,
    conflictAction: "uniquify",
    saveAs: false,
  });
  const remaining = Math.max(1, params.timeoutMs - (nowFn() - started));
  const done = await finishDownload(downloadId, remaining, sleep);
  if (done.failure) return done.failure;
  return ok({ path: done.rec.filename, bytes: done.rec.fileSize || done.rec.totalBytes });
}

// --- screenshot: capture a tab's pixels (§6) ---------------------------------
//
// An ORDINARY read verb, the picture twin of get_text: it reads the SAME page get_text reads,
// only as pixels instead of text — no crop ceremony, no privacy audit (get_text already carries
// the same data across the socket as text). HYBRID by the target's focus:
//
//   * ACTIVE tab  — the CHEAP path: `chrome.tabs.captureVisibleTab` snaps the visible frame with
//                   NO debugger, NO js_audit row and WITHOUT taking OS focus. A `selector` crops
//                   the frame in an OffscreenCanvas.
//   * BACKGROUND  — the DEBUGGER path: `Page.captureScreenshot` as a TRANSIENT owner of the tab's
//                   shared debugger session (attached only if there is none, never held). A tab
//                   that already HAS a session takes this path even when active, so an emulated
//                   viewport is what gets shot. It rides the SAME single JS & Debugger checkbox
//                   as execute_js. A `selector` becomes a native CDP `clip`, so the crop happens
//                   in the browser.
//
// Returns `{image, width, height, format}` where `image` is a `data:image/<fmt>;base64,…` URL. The
// SERVICE side is where the pause gate and the byte-size cap live (see screenshot in tools.py); the
// extension applies the usual no_such_tab / tab_discarded / http-https edge guards.

// Only the three formats both capture paths can emit; anything else falls back to webp (the small
// default that keeps the size cap reachable).
function normalizeImageFormat(fmt) {
  return fmt === "jpeg" || fmt === "png" || fmt === "webp" ? fmt : "webp";
}

// The MIME subtype an already-built data-URL declares (`data:image/png;base64,…` -> "png"), so the
// cheap full-frame path reports the format captureVisibleTab ACTUALLY produced rather than assuming
// the requested one.
function formatFromDataUrl(dataUrl, fallback) {
  const m = /^data:image\/([a-z0-9.+-]+)[;,]/i.exec(typeof dataUrl === "string" ? dataUrl : "");
  return m ? m[1].toLowerCase() : fallback;
}

// data-URL -> Blob, without a network fetch (a data: fetch would work in a worker, but decoding the
// base64 here keeps the path synchronous and independent of fetch). The bytes feed createImageBitmap.
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes]);
}

// Blob -> base64 (no data-URL prefix). Used to serialise the cropped frame the OffscreenCanvas
// produced back onto the wire.
async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// Decode a data-URL image just to read its intrinsic pixel size, so `width`/`height` describe
// EXACTLY the bytes returned — honest on every path (a full frame, a canvas crop, a CDP clip) with
// no assumption about scale factors.
async function measureImageDataUrl(dataUrl) {
  const bitmap = await createImageBitmap(dataUrlToBlob(dataUrl));
  const size = { width: bitmap.width, height: bitmap.height };
  if (typeof bitmap.close === "function") bitmap.close();
  return size;
}

// Round `v` to an integer and clamp it into [lo, hi]; a NaN collapses to `lo`.
function clampInt(v, lo, hi) {
  const n = Math.round(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

async function screenshot(params) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const discarded = discardedFail(tab, params.tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "screenshot target is not an http/https tab");
  }
  const format = normalizeImageFormat(params.format);
  const quality = typeof params.quality === "number" ? params.quality : undefined;
  const selector =
    typeof params.selector === "string" && params.selector !== "" ? params.selector : null;

  // A selector crops to the element's bounding box. Resolve the rect with a FIXED injected body
  // (rectInWorld), exactly the way get_text resolves its text — badSelector / matched-nothing are
  // precondition_failed, never a crash.
  let rect = null;
  if (selector) {
    const results = await chrome.scripting.executeScript({
      target: { tabId: params.tabId },
      func: rectInWorld,
      args: [selector],
    });
    const got = ((results || [])[0] || {}).result || {};
    if (got.badSelector) {
      return fail(
        ERR_PRECONDITION_FAILED,
        `invalid CSS selector ${JSON.stringify(selector)}: ${got.message}`,
      );
    }
    if (!got.found) {
      return fail(
        ERR_PRECONDITION_FAILED,
        `selector ${selector} matched no element in tab ${params.tabId}`,
      );
    }
    rect = got;
  }

  // The fork: an active tab is the visible surface captureVisibleTab can snap for free; a
  // background tab is only reachable through the debugger. A tab that already has a debugger
  // session is shot through it even when active: an emulated viewport exists only there.
  if (tab.active === true && !debuggerSessions.has(params.tabId)) {
    return await screenshotCheap(tab, format, quality, rect);
  }
  return await screenshotDebugger(params.tabId, format, quality, rect);
}

// CHEAP path (active tab): captureVisibleTab, then re-encode / crop in an OffscreenCanvas when the
// requested output is not exactly what captureVisibleTab produced.
//
// ⚠️ captureVisibleTab can emit ONLY jpeg/png — a `format:"webp"` request is REJECTED by the Chrome
// runtime ("Value must be one of jpeg, png"). So we NEVER hand it `webp`: it is asked for a codec it
// supports (webp maps to png, the lossless intermediate that survives a re-encode without artefacts),
// and the requested `webp` is produced from that frame through an OffscreenCanvas. Its bytes are only
// returned verbatim when the caller asked for EXACTLY the captured codec AND wants no crop.
async function screenshotCheap(tab, format, quality, rect) {
  // The codec captureVisibleTab is actually asked for. Anything that will pass through the canvas
  // below — a webp output (captureVisibleTab has no webp codec), OR any crop — is captured as PNG,
  // the lossless intermediate that survives the re-encode without artefacts, so a jpeg crop is NOT
  // double-compressed (captured jpeg then re-encoded jpeg). Only a VERBATIM full frame in a codec
  // captureVisibleTab can emit (png/jpeg) asks for that codec directly. quality is a JPEG-only knob
  // here, so it rides to captureVisibleTab only on the verbatim-jpeg path.
  const needsCanvas = !!rect || format === "webp";
  const captureFmt = needsCanvas ? "png" : format;
  const opts = { format: captureFmt };
  if (captureFmt === "jpeg" && typeof quality === "number") opts.quality = quality;
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, opts);

  // TOCTOU guard (§6): `captureVisibleTab(windowId)` snaps the WINDOW's CURRENT active tab, which may
  // have changed since `screenshot`'s `tabs.get` chose the cheap path for THIS tab. Re-read the tab
  // and, if it is no longer active, refuse — the frame we just took belongs to whatever tab is active
  // now, not the one asked for, and returning a stranger's pixels is worse than a retry.
  let live;
  try {
    live = await chrome.tabs.get(tab.id);
  } catch {
    // The tab was closed between the capture and this re-read: honour the verb's declared guard with
    // `no_such_tab` rather than letting the rejection surface as a generic `internal`.
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tab.id}`);
  }
  if (!live.active) {
    return fail(
      ERR_PRECONDITION_FAILED,
      `tab ${tab.id} stopped being the active tab before the screenshot was taken; retry`,
    );
  }

  if (!rect && format === captureFmt) {
    // Whole visible frame in exactly the captured codec — hand captureVisibleTab's own encoding back
    // verbatim (no canvas). The format is read back from the data-URL for honesty.
    const measured = await measureImageDataUrl(dataUrl);
    return ok({
      image: dataUrl,
      width: measured.width,
      height: measured.height,
      format: formatFromDataUrl(dataUrl, format),
    });
  }

  // Otherwise — a webp full frame (captured as png), OR any crop — decode the captured frame and
  // re-encode to `format` through an OffscreenCanvas. With a rect, cut it in DEVICE px (device px =
  // CSS px × devicePixelRatio, since captureVisibleTab returns device pixels); with no rect, take the
  // whole bitmap 1:1. `width`/`height`/`format` are the canvas's own, so they describe the real bytes.
  const bitmap = await createImageBitmap(dataUrlToBlob(dataUrl));
  let sx = 0;
  let sy = 0;
  let sw = bitmap.width;
  let sh = bitmap.height;
  if (rect) {
    const dpr = rect.devicePixelRatio || 1;
    sx = clampInt(rect.x * dpr, 0, bitmap.width);
    sy = clampInt(rect.y * dpr, 0, bitmap.height);
    sw = clampInt(rect.width * dpr, 1, bitmap.width - sx);
    sh = clampInt(rect.height * dpr, 1, bitmap.height - sy);
  }
  const canvas = new OffscreenCanvas(sw, sh);
  const cctx = canvas.getContext("2d");
  cctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  if (typeof bitmap.close === "function") bitmap.close();
  const blobOpts = { type: `image/${format}` };
  // quality is meaningless for PNG (lossless) — pass it only to a lossy target codec (jpeg/webp).
  if (format !== "png" && typeof quality === "number") blobOpts.quality = quality;
  const blob = await canvas.convertToBlob(blobOpts);
  const base64 = await blobToBase64(blob);
  return ok({ image: `data:image/${format};base64,${base64}`, width: sw, height: sh, format });
}

// DEBUGGER path (a background tab, or any tab with a debugger session): one Page.captureScreenshot
// as a TRANSIENT owner of the tab's shared session — it attaches only when there is no session,
// rides a held one (focus, capture, viewport, trace) without detaching it, and never holds it.
async function screenshotDebugger(tabId, format, quality, rect) {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(
      ERR_JS_DISABLED,
      "a background-tab screenshot needs the JS & Debugger checkbox enabled in this copy's options",
    );
  }
  const owner = transientOwner();
  if (!(await acquireDebugger(tabId, owner))) {
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    const args = { format, fromSurface: true };
    if (typeof quality === "number") args.quality = quality;
    if (rect) {
      // The CDP clip takes CSS pixels (rectInWorld's own units) relative to the DOCUMENT, so the
      // viewport-relative box is shifted by the page scroll; scale:1 leaves the surface's own
      // device-pixel ratio to decide the output resolution.
      args.clip = {
        x: rect.x + (rect.pageLeft || 0),
        y: rect.y + (rect.pageTop || 0),
        width: rect.width,
        height: rect.height,
        scale: 1,
      };
    }
    const shot = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", args);
    const base64 = (shot && shot.data) || "";
    const image = `data:image/${format};base64,${base64}`;
    const measured = await measureImageDataUrl(image);
    return ok({ image, width: measured.width, height: measured.height, format });
  } catch (e) {
    // The attach succeeded but the capture failed (tab crashed / navigated away). Report a page
    // precondition, not `debugger_attach` — the attach was fine — and release below.
    return fail(ERR_PRECONDITION_FAILED, `could not capture screenshot: ${String((e && e.message) || e)}`);
  } finally {
    await releaseDebugger(tabId, owner);
  }
}

// execute_js_debugger {tabId, code} — the CSP-bypass twin of execute_js (§12). Where execute_js
// runs the code with `chrome.scripting.executeScript` (indirect eval in the page's MAIN world,
// which the page's CSP `script-src` `'unsafe-eval'` can forbid), this runs it through a TRANSIENT
// owner of the tab's chrome.debugger session -> Runtime.evaluate — the DevTools-console path, which
// is NOT subject to the page CSP. Lifecycle mirrors screenshotDebugger (acquire, one command,
// release in a finally) — the session is NEVER held. Runs in the page's default (MAIN) execution context only;
// there is no `world` choice on this verb. Gated by the SAME JS & Debugger checkbox and audited
// the SAME way (§12) as execute_js.
async function executeJsDebugger(params) {
  const stored = await chrome.storage.local.get(ALLOW_EXECUTE_JS_KEY);
  const allowed = !!(stored && stored[ALLOW_EXECUTE_JS_KEY]);
  if (!allowed) {
    return fail(ERR_JS_DISABLED, "execute_js_debugger is disabled in this copy's options");
  }
  const tabId = params.tabId;
  // Existence first (a thrown tabs.get is no_such_tab), then the discarded check (the
  // debugger cannot attach to an unloaded tab), then the http/https edge guard — the same order and
  // the same edge invariants execute_js and every other debugger verb enforce (§12).
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${tabId}`);
  }
  const discarded = discardedFail(tab, tabId);
  if (discarded) return discarded;
  if (!isHttpUrl(tab.url)) {
    return fail(ERR_PRECONDITION_FAILED, "execute_js_debugger target is not an http/https tab");
  }
  // A TRANSIENT owner of the tab's shared session: attaches only when there is none, rides a held
  // one without detaching it, and is released in the finally.
  const owner = transientOwner();
  if (!(await acquireDebugger(tabId, owner))) {
    return fail(ERR_DEBUGGER_ATTACH, ATTACH_FAILED);
  }
  try {
    // Runtime.evaluate params (CDP 1.3, per the DevTools-protocol EvaluateRequest reference — each is
    // an independent optional field):
    //   returnByValue:true  — hand back the value structured-cloned, not a RemoteObject handle.
    //   awaitPromise:true   — if the expression evaluates to a promise, resolve it and return the
    //                         settled value (top-level await / a returned promise just works).
    //   userGesture:true    — evaluate as if triggered by a user gesture (gesture-gated APIs work),
    //                         matching how the DevTools console runs a typed expression.
    //   replMode:true       — REPL semantics: the last statement's completion value is returned and
    //                         top-level `let`/`const`/`await` parse, exactly like the console. A bare
    //                         top-level `return` is a SyntaxError (as in the console) — use an
    //                         expression, not `return`.
    //   timeout             — deadline in ms: without it a non-terminating snippet (an infinite loop,
    //                         or an unresolved promise under awaitPromise) would hang sendCommand
    //                         forever, the finally would never run, and the transient owner would
    //                         keep the debugger attached to the tab for good. V8
    //                         TERMINATES at the deadline and returns exceptionDetails instead, so the
    //                         finally always releases. The service ALWAYS sends a concrete positive
    //                         deadline (the caller's clamped timeout_ms, or CMD_TIMEOUT_MS by
    //                         default); the present-and-positive guard is a safety net for a direct
    //                         call that omits it.
    const evalParams = {
      expression: String(params.code == null ? "" : params.code),
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      replMode: true,
    };
    const evalTimeoutMs = Number(params.timeoutMs);
    if (Number.isFinite(evalTimeoutMs) && evalTimeoutMs > 0) {
      evalParams.timeout = evalTimeoutMs;
    }
    const res = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", evalParams);
    if (res && res.exceptionDetails) {
      // The code THREW (or rejected): surface it as a page precondition, not debugger_attach — the
      // attach was fine. Prefer the thrown value's description, fall back to the CDP text.
      const ex = res.exceptionDetails;
      const desc =
        (ex.exception && ex.exception.description) || ex.text || "error";
      return fail(ERR_PRECONDITION_FAILED, `evaluation threw: ${desc}`);
    }
    const remote = (res && res.result) || {};
    // returnByValue puts the cloned value under `value` when the result is serializable. Use
    // hasOwnProperty so a genuine `null`/`undefined` value is returned as-is and not mistaken for
    // a non-serializable result.
    if (Object.prototype.hasOwnProperty.call(remote, "value")) {
      return ok({ value: remote.value });
    }
    // Non-serializable result (a DOM node, a function, a Window …): returnByValue leaves `value`
    // unset and describes the handle instead. Mirror execute_js's `{__unserializable, preview}`
    // shape so the agent sees a named diagnostic rather than a silent null.
    return ok({
      value: {
        __unserializable: remote.className || remote.subtype || remote.type,
        preview: remote.description || "",
      },
    });
  } catch (e) {
    // The attach succeeded but the sendCommand failed (tab crashed / navigated away, CDP-level
    // error). Report a page precondition, not debugger_attach — the attach was fine.
    return fail(
      ERR_PRECONDITION_FAILED,
      `could not evaluate: ${String((e && e.message) || e)}`,
    );
  } finally {
    await releaseDebugger(tabId, owner);
  }
}

// --- wake_tab: wake a discarded tab -----------------------------------------
//
// wake_tab {tabId, timeoutMs} -> {wasDiscarded}. The cure for `tab_discarded`: the tab is asleep
// (discarded or never loaded, see `isAsleep`), so every injecting/attaching verb
// answers the opaque "Extension manifest must request permission…". `chrome.tabs.reload`
// re-materialises a discarded tab, and then we WAIT for it to finish loading (`status:complete`)
// so the caller can inject the moment wake_tab returns — the whole point is to leave the tab
// ready, not merely re-issued.
//
// A FIXED action (a reload), not arbitrary code — so no execute_js checkbox and no js_audit row,
// exactly like navigate_tab. `wasDiscarded` is read BEFORE the reload (which clears the flag) so
// the caller can tell a real wake from a plain reload of an already-live tab. NOTE: wake_tab
// ALWAYS reloads — on a live tab (e.g. one that self-woke between a failed verb and this call)
// that is a FULL reload which loses page state, NOT a no-op — so call it in answer to
// `tab_discarded`, when a reload is acceptable.
//
// The wait reuses the same machinery as wait_for / navigate_tab {waitUntil}: `clampWaitMs` caps
// the deadline to WAIT_MAX_TIMEOUT_MS, and `pollUntil` polls `status` every WAIT_POLL_MS until
// complete or the deadline. A tab that VANISHES mid-wait ends as `no_such_tab` (pollUntil's own
// rule); reaching the deadline without `complete` is NOT an error — the reload WAS issued, so we
// still answer ok with `wasDiscarded` (the tab is awake even if the page is still loading).
async function wakeTab(params, nowFn, sleep) {
  let tab;
  try {
    tab = await chrome.tabs.get(params.tabId);
  } catch {
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const wasDiscarded = isAsleep(tab);
  const budget = clampWaitMs(params.timeoutMs);
  if (budget === null) {
    return fail(ERR_PRECONDITION_FAILED, "wake_tab timeoutMs must be a positive integer");
  }
  try {
    await chrome.tabs.reload(params.tabId);
  } catch {
    // The tab vanished between the get and the reload — a genuine no_such_tab.
    return fail(ERR_NO_SUCH_TAB, `no such tab: ${params.tabId}`);
  }
  const started = nowFn();
  const deadline = started + budget;
  // ONE poll interval before the first check, deliberately: right after `reload` the tab can
  // still report the PRE-reload `status:complete` for a tick — accepting that would answer
  // "loaded" before the reload has even started. Costs one interval (bounded by the deadline).
  await sleep(Math.min(WAIT_POLL_MS, budget));
  const outcome = await pollUntil(
    async () => {
      const live = await chrome.tabs.get(params.tabId);
      return !!(live && live.status === "complete");
    },
    deadline,
    nowFn,
    sleep,
    params.tabId,
  );
  // Only a vanished tab is an error; a deadline reached without `complete` still leaves the tab
  // awake, so we report success either way (see the header comment).
  if (outcome.error) return fail(outcome.error, outcome.message);
  return ok({ wasDiscarded });
}
