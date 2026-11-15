// Curator admin console logic. Served from /admin/app.js under script-src 'self' (there is
// NO inline script). It renders the /admin JSON API through same-origin fetch.
//
// Enrolment is one step (§6): a browser that submits the registration code enrols itself
// under the id typed in its own settings, so there is nothing here to approve. A REFUSED
// attempt is not visible here — it is reported in that browser's settings.
//
// SECURITY: every value rendered here is written with element.textContent
// — this file assigns raw markup to no element — so a value like `<img src=x onerror=…>`
// renders as literal text, never as markup. That still matters for the id column: an id is
// bounded to [A-Za-z0-9._-] server-side, but the rule is enforced there, not here.
//
// The page CSP also forbids the `style` attribute (`style-src 'self'`, no 'unsafe-inline'),
// so NOTHING here writes a style: visual state is a class toggle, and the countdown bar is a
// <progress> whose `value`/`max` are content attributes.
//
// UI language is Russian, and the word "окно" is not part of it: `enroll window` is the
// API's noun. The operator opens and closes РЕГИСТРАЦИЮ; the element ids still say
// "window" because they are the API's names and templates/admin.html is keyed on them.
"use strict";

// --- small DOM helpers (textContent only) ------------------------------------
function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) {
    node.textContent = String(text); // text node only: untrusted values stay inert markup
  }
  return node;
}

function byId(id) {
  return document.getElementById(id);
}

// Russian plural for a count: 1 браузер / 2 браузера / 5 браузеров.
function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

// --- error slots -------------------------------------------------------------
// A refusal is shown NEXT TO the action that caused it (`setSlot` on the block's own
// <p class="inline-error">). The page-wide #error box carries only what belongs to no
// button — the initial load failing — so a message never has to be hunted for at the top of
// the page after pressing something at the bottom of it.
function showError(message) {
  const box = byId("error");
  box.textContent = String(message);
  box.hidden = false;
}

function clearError() {
  const box = byId("error");
  box.textContent = "";
  box.hidden = true;
}

function setSlot(node, message) {
  if (node === null) return;
  node.textContent = String(message);
  node.hidden = false;
}

function clearSlot(node) {
  if (node === null) return;
  node.textContent = "";
  node.hidden = true;
}

// --- fetch wrappers (same-origin, cookie-authenticated) ----------------------
// credentials:'same-origin' sends the session cookie; the browser adds Origin +
// Sec-Fetch-Site on mutating requests, which the server's CSRF gate checks.
// Builds the Error a failed response is reported with — used by BOTH wrappers below, so a
// read (apiGet) shows the operator the same words a write (apiSend) does.
//
// The error TEXT is read from both shapes, and that is not a nicety. `_http_exception`
// (src/app.py) renders a dict `detail` as JSON and every OTHER `detail` — i.e. nearly all
// of them — as plain text. Reading only `res.json().error` would swallow every string
// detail and show a bare status code.
const ERROR_DETAIL_MAX = 300; // one-line error box: enough for a sentence, not a page

async function responseError(method, path, res) {
  // The body is read ONCE, as text, and parsed from that string. Calling res.json() first
  // and res.text() as a fallback cannot work: json() consumes the body even when the parse
  // fails, so the fallback would only ever throw "body already read" and the plain-text
  // detail would stay invisible — the exact bug this replaces.
  let raw = "";
  try {
    raw = await res.text();
  } catch (_e) { /* body unreadable (network cut mid-response): keep the status code */ }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (_e) { /* plain-text detail: the raw body IS the message */ }
  // Only a STRING `error` field is a message. Testing `parsed.error` alone was wrong in
  // both directions: valid JSON WITHOUT that key (or a bare scalar like `409`) took the
  // JSON branch and reported `undefined`, while pairing the text branch with `!parsed`
  // dropped the body for exactly those responses. Anything that is not a string `error`
  // means the words are in the raw body, so fall back to it — and to the status code only
  // when there are no words at all.
  const message =
    parsed && typeof parsed.error === "string" && parsed.error.trim() ? parsed.error : raw;
  // Collapse the whitespace (the server wraps long details across source lines) and cap
  // it — this lands in a single-line error box.
  const text = message.trim().replace(/\s+/g, " ");
  let detail = res.status;
  if (text) {
    detail = text.length > ERROR_DETAIL_MAX ? text.slice(0, ERROR_DETAIL_MAX) + "…" : text;
  }
  return new Error(method + " " + path + " -> " + detail);
}

async function apiGet(path) {
  const res = await fetch(path, { credentials: "same-origin" });
  if (res.status === 401) {
    window.location = "/admin/login";
    throw new Error("unauthenticated");
  }
  if (!res.ok) throw await responseError("GET", path, res);
  return res.json();
}

async function apiSend(method, path, body) {
  const res = await fetch(path, {
    method: method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    window.location = "/admin/login";
    throw new Error("unauthenticated");
  }
  if (!res.ok) throw await responseError(method, path, res);
  return res.json();
}

// --- time formatting ---------------------------------------------------------
// Written out rather than taken from toLocaleDateString: the console must read the same on
// an operator's en-US browser as on a ru one, and the server hands out plain epoch ms.
const MONTHS = [
  "янв", "фев", "мар", "апр", "мая", "июн",
  "июл", "авг", "сен", "окт", "ноя", "дек",
];

const NO_VALUE = "—";

function absoluteDate(ts) {
  if (ts === null || ts === undefined) return NO_VALUE;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return NO_VALUE;
  return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
}

// Whole minutes/hours/days since a SERVER timestamp, measured against this machine's clock.
// The two clocks can drift; at minute granularity a few seconds of skew is invisible, and a
// clock that is behind the server would otherwise produce a negative age — clamped to 0
// ("только что") rather than rendered as a time in the future.
function ageParts(ts, now) {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  return { seconds: seconds, minutes: minutes, hours: hours, days: days };
}

function relativeTime(ts, now) {
  if (ts === null || ts === undefined) return NO_VALUE;
  const age = ageParts(ts, now);
  if (age.minutes < 1) return "только что";
  if (age.minutes < 60) return age.minutes + " мин назад";
  if (age.hours < 24) return age.hours + " ч назад";
  return age.days + " " + plural(age.days, "день", "дня", "дней") + " назад";
}

// The state word for an enrolled browser that is not on the wire right now.
function silenceLabel(ts, now) {
  if (ts === null || ts === undefined) return "ни разу не выходил на связь";
  const age = ageParts(ts, now);
  if (age.minutes < 1) return "молчит меньше минуты";
  if (age.minutes < 60) return "молчит " + age.minutes + " мин";
  if (age.hours < 24) return "молчит " + age.hours + " ч";
  return "молчит " + age.days + " " + plural(age.days, "день", "дня", "дней");
}

// "7:42" — the shape a countdown is read in, not a duration ("462 с").
function countdownText(seconds) {
  const total = Math.max(0, seconds);
  const s = total % 60;
  const m = Math.floor(total / 60);
  return m + ":" + String(s).padStart(2, "0");
}

// --- registration (the enrollment window) ------------------------------------
// The countdown ticks on the CLIENT, from the `seconds_remaining` the server reported: the
// server needs no timer (it compares the stored deadline against `now` on every read), and
// polling once a second just to redraw a number would be a request per second per open
// console.
//
// `total` is the denominator of the drain bar. On a window this console OPENED it is the
// full length, so the bar is the true fraction. On a console loaded MID-window the full
// length is not knowable from the read (`GET /admin/enroll/window` reports what is left,
// not what it started with), so the bar drains from full over whatever remains — it still
// empties at exactly the moment registration closes, which is what the bar is read for.
const enroll = {
  timer: null,     // setInterval handle — always cleared before a new one is started
  deadline: 0,     // client-clock ms when registration closes
  total: 0,        // seconds the bar drains over
  code: null,      // the code the running countdown belongs to
  copiedTimer: null, // the "скопировано" hint's reset timer
};

function stopCountdown() {
  if (enroll.timer !== null) {
    clearInterval(enroll.timer);
    enroll.timer = null;
  }
}

// Exactly one of the three states is on screen at a time.
function showWindowState(state) {
  byId("window-status").hidden = state !== "unknown";
  byId("window-closed").hidden = state !== "closed";
  byId("window-open").hidden = state !== "open";
  byId("window-section").classList.toggle("is-open", state === "open");
}

// The code is grouped in threes so it can be read aloud and typed on another machine. The
// groups are separate elements with a MARGIN between them, never a space character: a space
// would travel with a copied selection, and the extension only trims the ends of what is
// pasted into its field — an inner space would be sent to the server and refused.
function renderCode(code) {
  const box = byId("window-code");
  box.textContent = "";
  box.classList.remove("code-empty");
  if (!code) {
    box.classList.add("code-empty");
    box.appendChild(el("span", NO_VALUE));
    return;
  }
  for (let i = 0; i < code.length; i += 3) {
    box.appendChild(el("span", code.slice(i, i + 3)));
  }
}

function tickCountdown() {
  const left = Math.max(0, Math.ceil((enroll.deadline - Date.now()) / 1000));
  byId("window-countdown").textContent = countdownText(left);
  const bar = byId("window-bar");
  bar.max = enroll.total > 0 ? enroll.total : 1;
  bar.value = Math.min(left, bar.max);
  if (left > 0) return;
  // Reached zero: flip the card ourselves rather than waiting for a read to agree. The
  // deadline is the server's own (it answers `open` by comparing it to now), so the window
  // IS closed at this instant — leaving a live-looking code on screen for another round
  // trip is the one thing this card must not do. The re-read follows, and wins if the
  // clocks disagree.
  stopCountdown();
  enroll.code = null;
  showWindowState("closed");
  renderWindow().catch(() => { /* reported in place by renderWindow */ });
}

function startCountdown(seconds, code) {
  // A re-read of the SAME window keeps its denominator; a new code is a new window.
  if (code !== enroll.code) {
    enroll.code = code;
    enroll.total = seconds;
  }
  enroll.deadline = Date.now() + seconds * 1000;
  stopCountdown();
  tickCountdown();
  // tickCountdown() may have closed the card already (a zero-second read); do not arm a
  // timer for a window that is over.
  if (enroll.code !== null) {
    enroll.timer = window.setInterval(tickCountdown, 1000);
  }
}

async function renderWindow() {
  const status = byId("window-status");
  let w;
  try {
    w = await apiGet("/admin/enroll/window");
  } catch (e) {
    stopCountdown();
    enroll.code = null;
    status.textContent = "Состояние регистрации не прочитать: " + e.message;
    showWindowState("unknown");
    throw e;
  }
  if (w.open) {
    renderCode(w.code);
    showWindowState("open");
    startCountdown(Number(w.seconds_remaining) || 0, w.code || null);
    return;
  }
  stopCountdown();
  enroll.code = null;
  // The button names the length the SERVER is configured for (ENROLL_WINDOW_MIN), so the
  // promise on it is the one the service keeps.
  const minutes = Number(w.window_minutes);
  byId("open-window").textContent =
    minutes > 0
      ? "Открыть регистрацию на " + minutes + " " + plural(minutes, "минуту", "минуты", "минут")
      : "Открыть регистрацию";
  showWindowState("closed");
}

// The default text under the code. Restored after the transient copy feedback, so it has to
// match the copy in templates/admin.html.
const COPY_HINT = "Введите этот код в настройках браузера, который регистрируете.";

async function copyCode() {
  const hint = byId("copy-hint");
  const code = Array.from(byId("window-code").childNodes)
    .map((n) => n.textContent)
    .join("");
  if (enroll.copiedTimer !== null) {
    clearTimeout(enroll.copiedTimer);
    enroll.copiedTimer = null;
  }
  const restore = () => {
    enroll.copiedTimer = null;
    hint.textContent = COPY_HINT;
  };
  try {
    await navigator.clipboard.writeText(code);
    hint.textContent = "Код скопирован.";
  } catch (_e) {
    // Clipboard access needs a secure context; over plain http it simply is not there.
    hint.textContent = "Скопировать не удалось — выделите код и скопируйте вручную.";
  }
  enroll.copiedTimer = window.setTimeout(restore, 4000);
}

// --- instances ---------------------------------------------------------------
const EMPTY_TEXT = "Ни один браузер ещё не зарегистрирован.";

// green = on the wire, amber = enrolled but silent, grey = revoked.
function instanceState(inst, now) {
  if (inst.status === "revoked") return { dot: "grey", text: "отозван" };
  if (inst.status !== "active") return { dot: "grey", text: String(inst.status) };
  if (inst.connected) return { dot: "ok", text: "активен" };
  return { dot: "warn", text: silenceLabel(inst.last_seen_at, now) };
}

// Reading order: the browsers that are on the wire, then the silent ones, then the revoked.
// The server returns the rows by id — an order in which a revoked browser retired last month
// can sit between two live ones.
function fleetRank(inst) {
  if (inst.status === "revoked") return 3;
  return inst.connected ? 1 : 2;
}

function sortedFleet(rows) {
  return rows.slice().sort((a, b) => {
    const byRank = fleetRank(a) - fleetRank(b);
    if (byRank !== 0) return byRank;
    return String(a.id).localeCompare(String(b.id), "ru");
  });
}

function fleetCount(rows) {
  const revoked = rows.filter((r) => r.status === "revoked").length;
  const total = rows.length;
  let text = total + " " + plural(total, "браузер", "браузера", "браузеров");
  if (revoked > 0) {
    text += " · " + revoked + " " + plural(revoked, "отозван", "отозвано", "отозвано");
  }
  return text;
}

// The in-place confirm/refusal for ONE row: a full-width strip under the row it belongs to.
// Only one is ever open — a second click elsewhere replaces it.
function closeRowPanel() {
  const open = document.querySelector("tr.row-panel");
  if (open !== null) open.remove();
}

function openRowPanel(afterRow, text) {
  closeRowPanel();
  const tr = el("tr");
  tr.className = "row-panel";
  const td = el("td");
  td.colSpan = 5;
  const box = el("div");
  box.className = "row-panel-box";
  const p = el("p", text);
  p.className = "row-panel-text";
  box.appendChild(p);
  const errorSlot = el("p");
  errorSlot.className = "inline-error";
  errorSlot.hidden = true;
  td.appendChild(box);
  tr.appendChild(td);
  afterRow.after(tr);
  return { box: box, errorSlot: errorSlot };
}

// Revoke an instance: confirmed in place, one strip under its row.
function confirmRevoke(tr, instanceId) {
  const panel = openRowPanel(
    tr,
    "Отозвать «" + instanceId + "»? Браузер потеряет доступ и вернётся только новой " +
      "регистрацией под тем же именем."
  );
  const confirm = el("button", "Отозвать");
  confirm.type = "button";
  confirm.className = "btn btn-mini btn-danger";
  const cancel = el("button", "Отмена");
  cancel.type = "button";
  cancel.className = "btn btn-mini";
  panel.box.appendChild(confirm);
  panel.box.appendChild(cancel);
  panel.box.appendChild(panel.errorSlot);
  cancel.addEventListener("click", closeRowPanel);
  confirm.addEventListener("click", async () => {
    clearSlot(panel.errorSlot);
    confirm.disabled = true;
    try {
      await apiSend("POST", "/admin/instances/" + encodeURIComponent(instanceId) + "/revoke", {});
    } catch (e) {
      confirm.disabled = false;
      setSlot(panel.errorSlot, e.message);
      return;
    }
    await renderInstances().catch(() => {});
  });
}

function instanceRow(inst, now) {
  const tr = el("tr");
  const isRevoked = inst.status === "revoked";
  if (isRevoked) tr.className = "is-revoked";
  const state = instanceState(inst, now);

  const nameCell = el("td");
  const dot = el("span");
  dot.className = "dot " + state.dot;
  nameCell.appendChild(dot);
  const name = el("span", inst.id);                  // the id IS the name (§6)
  name.className = "name";
  nameCell.appendChild(name);
  tr.appendChild(nameCell);

  tr.appendChild(el("td", state.text));

  const seen = el("td", isRevoked ? NO_VALUE : relativeTime(inst.last_seen_at, now));
  seen.className = "num";
  tr.appendChild(seen);

  const enrolled = el("td", absoluteDate(inst.enrolled_at));
  enrolled.className = "num";
  tr.appendChild(enrolled);

  const actionCell = el("td");
  actionCell.className = "act";
  if (isRevoked) {
    const gone = el(
      "span",
      inst.revoked_at ? "отозван " + absoluteDate(inst.revoked_at) : "отозван"
    );
    gone.className = "gone";
    actionCell.appendChild(gone);
  } else {
    const revokeBtn = el("button", "Отозвать");
    revokeBtn.type = "button";
    revokeBtn.className = "btn btn-mini is-revoke";
    revokeBtn.addEventListener("click", () => {
      confirmRevoke(tr, inst.id);
    });
    actionCell.appendChild(revokeBtn);
  }
  tr.appendChild(actionCell);
  return tr;
}

async function renderInstances() {
  const body = byId("instances-body");
  const empty = byId("instances-empty");
  const count = byId("instances-count");
  let data;
  try {
    data = await apiGet("/admin/instances");
  } catch (e) {
    body.textContent = "";
    count.textContent = "";
    empty.textContent = "Список браузеров не прочитать: " + e.message;
    empty.hidden = false;
    throw e;
  }
  const rows = data.instances || [];
  closeRowPanel();
  body.textContent = "";
  empty.textContent = EMPTY_TEXT;
  empty.hidden = rows.length > 0;
  count.textContent = rows.length > 0 ? fleetCount(rows) : "";
  const now = Date.now();
  for (const inst of sortedFleet(rows)) {
    body.appendChild(instanceRow(inst, now));
  }
}

async function refresh() {
  await Promise.all([renderWindow(), renderInstances()]);
}

// --- wiring ------------------------------------------------------------------
function wireButtons() {
  const windowError = byId("window-error");

  byId("open-window").addEventListener("click", async () => {
    clearSlot(windowError);
    try {
      await apiSend("POST", "/admin/enroll/window", {});
    } catch (e) {
      setSlot(windowError, e.message);
      return;
    }
    await renderWindow().catch(() => { /* reported in place by renderWindow */ });
  });

  byId("close-window").addEventListener("click", async () => {
    clearSlot(windowError);
    try {
      await apiSend("DELETE", "/admin/enroll/window", undefined);
    } catch (e) {
      setSlot(windowError, e.message);
      return;
    }
    await renderWindow().catch(() => { /* reported in place by renderWindow */ });
  });

  byId("copy-code").addEventListener("click", () => {
    copyCode();
  });

  byId("logout").addEventListener("click", async () => {
    stopCountdown();
    try {
      await apiSend("POST", "/admin/logout", {});
    } catch (_e) { /* logout is best-effort */ }
    window.location = "/admin/login";
  });
}

window.addEventListener("DOMContentLoaded", () => {
  wireButtons();
  clearError();
  refresh().catch((e) => showError("Не удалось загрузить состояние консоли. " + e.message));
});
