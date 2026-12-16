// MV3 service worker entry (type: module). Wires chrome events to the activity
// map (§5) and drives the /ext connection (§6), which executes service commands
// through the §6 dispatcher (src/commands.js).
//
// The SW may die and be resurrected at any time; nothing here caches state in
// worker memory across an await that it could not rebuild — the activity map is
// in chrome.storage.session and the connection is re-established by the alarm.

import {
  onCreated,
  onActivated,
  onFocusChanged,
  onTick,
  onDocumentChange,
  onReplaced,
  onRemoved,
} from "./activity-map.js";
import { buildSnapshot } from "./snapshot.js";
import { chromeEnv, Connection } from "./connection.js";
import {
  detachAllDebuggers,
  handleDebuggerDetach,
  handleDebuggerEvent,
  setAgentSwitchOn,
} from "./commands.js";
import {
  TACK_PAGE_TYPES,
  VOICE_EVENT_TARGET,
  chromeTackEnv,
  dropTab,
  endTack,
  forwardVoiceEvent,
  handleTackPageMessage,
  isContentScript,
  isOffscreenDocument,
  resumeTack,
  startTack,
  tackState,
} from "./tack-bridge.js";
import { TICK_MS, RECONNECT_ALARM, TICK_ALARM } from "./constants.js";

const now = () => Date.now();

// Map mutations are fire-and-forget from a listener's view. The chain itself is
// poison-proof (a rejected link cannot break later links), but the per-call
// promise still needs a .catch — otherwise a storage failure becomes an unhandled
// rejection that silently drops the mutation and hides the fault.
const logFail = (p) => {
  if (p && typeof p.catch === "function") {
    p.catch((e) => console.error("[ext] activity map op failed:", e));
  }
};

// The Connection defaults its commandHandler to the real §6 dispatcher
// (src/commands.js): a `command` frame is executed against chrome.tabs/windows/
// scripting + the activity map and answered with a `response` frame.
const connection = new Connection(chromeEnv(), { buildSnapshot });

const logTackFail = (what, p) =>
  p.catch((e) => console.error("[ext] tack " + what + " failed:", e));

// Page notes env (§16 item 26): the `/api/*` Bearer is the RAW instance secret (the server
// hashes it) and the address is the operator setting in storage.local.
function tackEnv() {
  return chromeTackEnv(
    chrome,
    async () => {
      await connection.init();
      return {
        serviceUrl: await connection._resolveAddress(),
        secret: await connection._apiSecret(),
      };
    },
    (...a) => fetch(...a),
  );
}

// --- tab / window activity events (§5 table) -------------------------------

chrome.tabs.onCreated.addListener((tab) => {
  logFail(onCreated(tab.id, now()));
});

chrome.tabs.onActivated.addListener((info) => {
  logFail(onActivated(info.tabId, info.windowId, now()));
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  logFail(onFocusChanged(windowId, now()));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Only a URL change can be a document change; the map link decides whether it
  // is a real origin+path change (activity) or query/fragment churn (not).
  if (changeInfo.url) logFail(onDocumentChange(tabId, changeInfo.url, now()));
  // A marked tab lost its bar with the old document: put it back.
  if (changeInfo.status === "complete") logTackFail("re-injection", resumeTack(tackEnv(), tabId));
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  logFail(onReplaced(addedTabId, removedTabId, now()));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  logFail(onRemoved(tabId));
  logTackFail("state drop", dropTab(tackEnv(), tabId));
});

// --- chrome.debugger detach cleanup (§12, set_focus_emulation) --------------
// Registered ONCE here so the per-tab debugger sessions in commands.js stay honest when the
// debugger detaches for a reason outside the verbs — the human closed the tab (`target_closed`)
// or opened DevTools on it (`canceled_by_user`). The handler drops the session and every
// feature's state on the tab; without it a stale session would make a later verb skip its
// attach and the sendCommand throw. `onDetach` is optional
// in some builds/tests, so guard the registration.
if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source, _reason) => handleDebuggerDetach(source));
}

// --- chrome.debugger event sink (§12, wave 21: WebSocket-frame capture) ------
// Registered ONCE here so the `Network.*` events an active capture relies on reach its buffer
// in commands.js, and `Tracing.tracingComplete` reaches a stop_trace waiting for it. Only tabs
// with a live capture record or a running trace are serviced; every other event is ignored
// inside the handler. `onEvent` is optional in some builds/tests, so guard it like
// onDetach above.
if (chrome.debugger && chrome.debugger.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) =>
    handleDebuggerEvent(source, method, params),
  );
}

// --- alarms: reconnect + tick ----------------------------------------------

// ensureSocket() reads instance.json and touches storage: a malformed bundle config
// rejects it. Log the reason — a floating promise would surface as an unhandled
// rejection with no context, once per alarm, and the real fault (a broken
// instance.json) would never be named.
const ensureSocket = () =>
  connection.ensureSocket().catch((e) =>
    console.error("[ext] ensureSocket failed (check instance.json):", e),
  );

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    ensureSocket();
  } else if (alarm.name === TICK_ALARM) {
    logFail(onTick(now()));
  }
});

// Register the alarms on install and on every worker start. Period 60 s (NOT 30 s):
// at 60 s the worker actually dies between ticks and the alarm resurrection is
// exercised (§6).
//
// CREATE ONLY WHAT IS MISSING. chrome.alarms.create on an EXISTING alarm resets its
// phase — the next fire is pushed a full period out. A self-navigating tab (§5, the
// Grafana playlist) wakes the worker every ~35–55 s and the worker dies in between,
// so every cold start would re-arm a 60 s alarm that never gets to fire: the tick
// stops happening at all and the watched tab ages unrecorded.
async function ensureAlarms() {
  for (const name of [RECONNECT_ALARM, TICK_ALARM]) {
    const existing = await chrome.alarms.get(name);
    if (!existing) {
      chrome.alarms.create(name, { periodInMinutes: TICK_MS / 60000 });
    }
  }
}

const ensureAlarmsSafely = () =>
  ensureAlarms().catch((e) => console.error("[ext] alarm registration failed:", e));

chrome.runtime.onInstalled.addListener(ensureAlarmsSafely);
chrome.runtime.onStartup.addListener(ensureAlarmsSafely);

// Connect immediately on worker start; the alarm keeps it alive afterwards.
ensureAlarmsSafely();
ensureSocket();

// --- the agent access switch (popup) ---------------------------------------
// OFF: the /ext socket is closed and stays closed (Connection.ensureSocket is the single
// dialling path and refuses while off), and every debugger session is detached. The
// toolbar badge reads "OFF" so the state shows without opening the popup; every worker
// start paints it from storage, so a browser restart or an extension reload shows it too.
const AGENT_OFF_BADGE = "OFF";
const showAgentBadge = (enabled) =>
  chrome.action.setBadgeText({ text: enabled ? "" : AGENT_OFF_BADGE });

connection
  .agentEnabled()
  .then(showAgentBadge)
  .catch((e) => console.error("[ext] agent switch badge failed:", e));

async function switchAgent(enabled) {
  setAgentSwitchOn(enabled);
  await connection.setAgentEnabled(enabled);
  if (enabled) await ensureSocket();
  else await detachAllDebuggers();
  await showAgentBadge(enabled);
}

// --- internal page <-> SW interface (§6) -----------------------------------
// The popup and the options page talk to the SW via runtime.sendMessage: the agent
// switch, page notes, enrollment and connection state.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  const extensionBase = chrome.runtime.getURL("");
  // A dictation event is taken from the offscreen document alone.
  if (message.target === VOICE_EVENT_TARGET) {
    if (isOffscreenDocument(sender, extensionBase)) logTackFail("voice event", forwardVoiceEvent(tackEnv(), message));
    return false;
  }
  // A website's frame (the Tack relay is a content script there) gets the tack_* page
  // requests and nothing else — never the credential — and those requests are taken from
  // nowhere else.
  if (isContentScript(sender, extensionBase)) {
    if (!TACK_PAGE_TYPES.has(message.type)) return false;
    handleTackPageMessage(tackEnv(), message, sender.tab.id).then(sendResponse);
    return true; // async response
  }
  if (message.type === "get_agent_enabled") {
    connection
      .agentEnabled()
      .then((enabled) => sendResponse({ enabled }))
      .catch((e) => {
        console.error("[ext] get_agent_enabled failed:", e);
        sendResponse({ enabled: null, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "set_agent_enabled") {
    const enabled = message.enabled === true;
    switchAgent(enabled)
      .then(() => sendResponse({ ok: true, enabled }))
      .catch((e) => {
        console.error("[ext] set_agent_enabled failed:", e);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "tack_start") {
    // «Запустить разметку» in the popup: Tack + relay into the tab it was pressed on.
    startTack(tackEnv(), message.tabId)
      .then(sendResponse)
      .catch((e) => {
        console.error("[ext] tack_start failed:", e);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "tack_end") {
    endTack(tackEnv(), message.tabId)
      .then(sendResponse)
      .catch((e) => {
        console.error("[ext] tack_end failed:", e);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "tack_state") {
    tackState(tackEnv(), message.tabId)
      .then(sendResponse)
      .catch((e) => {
        console.error("[ext] tack_state failed:", e);
        sendResponse({ on: null, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "submit_enrollment") {
    // The operator entered a window code in the settings UI and pressed submit (§6):
    // generate the secret if needed, mark the request pending, and send the
    // enroll_request now. Approval is learned later by a successful hello (acc 5).
    connection
      .submitEnrollment(message.code)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => {
        console.error("[ext] submit_enrollment failed:", e);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
    return true; // async response
  }
  if (message.type === "get_connection_state") {
    // Real values (§6): `connected` is ack-gated, `lastSeenAt` is when the service was
    // last heard from, `rejectReason` is the hello_ack rejection code. The last two
    // are read back from storage.session so a worker resurrected between events does
    // not report a healthy instance as never-connected.
    connection
      .getConnectionState()
      .then(sendResponse)
      .catch((e) => {
        console.error("[ext] get_connection_state failed:", e);
        sendResponse({ connected: false, lastSeenAt: null, rejectReason: null });
      });
    return true; // async response
  }
  return false;
});

export { connection };
