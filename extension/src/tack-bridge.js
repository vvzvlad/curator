// Page notes — the service-worker half of the Tack fork (§16 item 26).
//
// «Запустить разметку» in the popup sends `tack_start`: the vendored Tack (vendor/tack/)
// goes into the tab's MAIN world, where SPA history hooks and the frameworks' dev fields
// are visible, and the relay (src/tack-relay.js) into the ISOLATED world beside it. Markup
// stays on for the tab until it is ended (the popup's «Закончить разметку» or the ✕ on the
// page bar): the tab's state `{paused, since}` lives in chrome.storage.session and is
// injected again whenever the tab finishes loading, so following a link in pause brings
// the bar back on the next page.
//
// From then on the page talks to this worker through the relay only: `tack_send` posts a
// note to the service and `tack_delete` removes it, `tack_pause` / `tack_end` keep the
// tab's state in step with the bar, and `tack_voice_*` drive dictation — the offscreen
// document (pages/offscreen.js) streams the microphone to the service's `/api/voice`
// socket and its words come back as `{target: VOICE_EVENT_TARGET}` pushes, which the
// worker forwards to the tab. The service is reached over `/api/*` with the instance
// secret as the Bearer (§6); the secret also goes to the offscreen document, an
// extension page, and never to a website frame.
//
// Dependency-injected via `env` (see service-worker.js `tackEnv`) so vitest can run it.

import { httpBaseFromServiceUrl } from "./service-address.js";

// The only types a website's frame may send to the worker, and it may send nothing else.
export const TACK_PAGE_TYPES = new Set([
  "tack_send",
  "tack_delete",
  "tack_pause",
  "tack_page_state",
  "tack_end",
  "tack_voice_start",
  "tack_voice_stop",
  "tack_voice_cancel",
]);
export const OFFSCREEN_TARGET = "tack-offscreen";
export const VOICE_EVENT_TARGET = "tack-voice-event";
export const OFFSCREEN_URL = "pages/offscreen.html";
export const MIC_PAGE = "pages/mic.html";
export const TACK_TABS_KEY = "tackTabs";

const MAIN_FILES = ["vendor/tack/tack-src.js", "vendor/tack/tack.js"];
const RELAY_FILES = ["src/tack-relay.js"];

// A frame of a website (a content script such as the relay) rather than one of the
// extension's own pages: it has a tab, and its URL is not under the extension's origin.
// The options page also lives in a tab, which is why the URL decides.
export function isContentScript(sender, extensionBase) {
  return Boolean(sender && sender.tab) && !String(sender.url || "").startsWith(extensionBase);
}

// The offscreen document: an extension page that is not in a tab.
export function isOffscreenDocument(sender, extensionBase) {
  return Boolean(sender) && !sender.tab && String(sender.url || "").startsWith(extensionBase);
}

// Injected into MAIN (top-level and closure-free, AGENTS.md). Switches an already-present
// Tack back on with the tab's state instead of loading it twice. true = Tack was there.
export function tackBridgeOn(state) {
  if (!window.__tack) return false;
  window.__tack.on(state);
  return true;
}

// Injected into MAIN (top-level and closure-free): takes the bar off the page.
export function tackOff() {
  if (window.__tack) window.__tack.off();
}

export async function activateTack(env, tabId, state) {
  const target = { tabId };
  // First, so that a Tack already on the page never talks to a relay left from before an
  // extension reload (tack-relay.js: a dead copy unhooks itself, the live one answers).
  await env.executeScript({ target, world: "ISOLATED", files: RELAY_FILES });
  const [probe] = await env.executeScript({
    target,
    world: "MAIN",
    func: tackBridgeOn,
    args: [state],
  });
  const present = Boolean(probe && probe.result);
  if (!present) await env.executeScript({ target, world: "MAIN", files: MAIN_FILES });
  if (!present) {
    await env.executeScript({ target, world: "MAIN", func: tackBridgeOn, args: [state] });
  }
  return { ok: true };
}

// --- per-tab markup state ----------------------------------------------------
// `{[tabId]: {paused, since}}` in storage.session. Events from the popup, the page and
// the tab itself all read-modify-write it, so the writes go through one chain.
let tabsChain = Promise.resolve();

function updateTabs(env, mutate) {
  const run = async () => {
    const tabs = await env.readTabs();
    const result = mutate(tabs);
    await env.writeTabs(tabs);
    return result;
  };
  const next = tabsChain.then(run, run);
  tabsChain = next.catch(() => {});
  return next;
}

// «Запустить разметку»: a tab that already has a state keeps it.
export async function startTack(env, tabId) {
  const { created, state } = await updateTabs(env, (tabs) => {
    const created = !tabs[tabId];
    if (created) tabs[tabId] = { paused: false, since: Date.now() };
    return { created, state: tabs[tabId] };
  });
  try {
    return await activateTack(env, tabId, state);
  } catch (e) {
    // A tab that cannot be scripted must not stay marked: it would be retried on every load.
    if (created) await dropTab(env, tabId);
    throw e;
  }
}

// «Закончить разметку»: the state goes first, so a page load racing with the removal does
// not bring the bar back.
export async function endTack(env, tabId) {
  await dropTab(env, tabId);
  try {
    await env.executeScript({ target: { tabId }, world: "MAIN", func: tackOff });
  } catch {
    // A tab that cannot be scripted (closed, chrome://) has no bar to take off.
  }
  return { ok: true };
}

export async function tackState(env, tabId) {
  return { on: Boolean((await env.readTabs())[tabId]) };
}

// The page asks what its tab's state is now (a page restored from the back/forward cache).
async function pageState(env, tabId) {
  const state = (await env.readTabs())[tabId];
  if (!state) return { ok: true, on: false };
  return { ok: true, on: true, paused: state.paused, since: state.since };
}

export function dropTab(env, tabId) {
  return updateTabs(env, (tabs) => {
    delete tabs[tabId];
  });
}

// A tab with a state finished loading: its page lost the bar, put it back.
export async function resumeTack(env, tabId) {
  const state = (await env.readTabs())[tabId];
  if (state) await activateTack(env, tabId, state);
}

async function pauseTack(env, tabId, paused) {
  await updateTabs(env, (tabs) => {
    if (tabs[tabId]) tabs[tabId].paused = paused === true;
  });
  return { ok: true };
}

// The server's own sentence about a refusal: a JSON body names it in `detail`, `message`
// or `error`, a plain-text body is the sentence itself.
export function refusalText(status, text) {
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (body && typeof body === "object") {
    for (const key of ["detail", "message", "error"]) {
      if (typeof body[key] === "string" && body[key]) return "HTTP " + status + ": " + body[key];
    }
  }
  const t = String(text || "").trim();
  return "HTTP " + status + (t ? ": " + t.slice(0, 300) : "");
}

// Tack waits 10 s for a send (tack.js `ask`); the worker gives up on the service earlier,
// so Tack hears «not sent» from the worker instead of timing out while a fetch it no
// longer waits for is still running.
const API_MS = 8000;

async function credential(env) {
  const cred = await env.credential();
  if (!cred || !cred.serviceUrl || !cred.secret) {
    throw new Error("этот браузер не зарегистрирован в curator — откройте настройки расширения");
  }
  return cred;
}

async function callApi(env, method, path, payload) {
  const cred = await credential(env);
  const headers = { Authorization: "Bearer " + cred.secret };
  const init = { method, headers, signal: AbortSignal.timeout(API_MS) };
  if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  let resp, text;
  try {
    resp = await env.fetchFn(httpBaseFromServiceUrl(cred.serviceUrl) + path, init);
    text = await resp.text(); // the signal covers the body too
  } catch (e) {
    if (e && e.name === "TimeoutError") {
      throw new Error("сервис curator не ответил за " + API_MS / 1000 + " с");
    }
    throw e;
  }
  if (!resp.ok) throw Object.assign(new Error(refusalText(resp.status, text)), { status: resp.status });
  return text;
}

export async function sendNotes(env, m) {
  const text = await callApi(env, "POST", "/api/page_notes", {
    url: m.url,
    title: m.title,
    md: m.md,
    count: m.count,
  });
  return { ok: true, id: JSON.parse(text).id };
}

export async function deleteNote(env, id) {
  try {
    await callApi(env, "DELETE", "/api/page_notes/" + encodeURIComponent(id));
  } catch (e) {
    // already gone from the service: that is what the delete wanted
    if (!(e && e.status === 404)) throw e;
  }
  return { ok: true };
}

// The offscreen document cannot show the microphone prompt; when the extension has no
// grant yet, a visible extension page asks once, and the grant covers the whole
// extension origin from then on. The document gets the socket address and the secret
// here, from the worker, because it has no storage of its own to read them from.
export async function voiceStart(env, tabId) {
  const cred = await credential(env);
  await env.ensureOffscreen();
  const r = await env.toOffscreen({
    type: "start",
    url: cred.serviceUrl.replace(/\/+$/, "") + "/api/voice",
    secret: cred.secret,
    tabId,
  });
  if (r && r.ok) return { ok: true };
  if (r && r.permission) {
    await env.openPage(MIC_PAGE);
    return {
      ok: false,
      error: "Разрешите микрофон во вкладке, которая сейчас открылась, и нажмите 🎤 ещё раз",
    };
  }
  return { ok: false, error: (r && r.error) || "запись не ответила" };
}

// The offscreen document answers when the dictation has ended, with the whole text.
export async function voiceStop(env) {
  const r = await env.toOffscreen({ type: "stop" });
  await env.closeOffscreen();
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || "запись не ответила" };
  return { ok: true, text: r.text };
}

// The note popup closed mid-dictation: the document drops it and releases the
// microphone, then it is closed.
export async function voiceCancel(env) {
  await env.toOffscreen({ type: "cancel" });
  await env.closeOffscreen();
  return { ok: true };
}

// A live word (or a failure) from the offscreen document goes to the tab that dictates,
// top frame only: that is where Tack's bar lives. A failure ends the dictation, so the
// document goes too. A tab that is gone has nobody to hear it.
export async function forwardVoiceEvent(env, message) {
  try {
    await env.pushToTab(message.tabId, { tackVoice: message.event });
  } catch {
    // the tab closed
  }
  if (message.event && message.event.error) await env.closeOffscreen();
}

// One page request -> one answer, always `{ok, ...}`: Tack waits for it. `tabId` is the
// sender's tab.
export async function handleTackPageMessage(env, message, tabId) {
  try {
    if (message.type === "tack_send") return await sendNotes(env, message);
    if (message.type === "tack_delete") return await deleteNote(env, message.id);
    if (message.type === "tack_pause") return await pauseTack(env, tabId, message.paused);
    if (message.type === "tack_page_state") return await pageState(env, tabId);
    if (message.type === "tack_end") {
      await dropTab(env, tabId);
      return { ok: true };
    }
    if (message.type === "tack_voice_start") return await voiceStart(env, tabId);
    if (message.type === "tack_voice_cancel") return await voiceCancel(env);
    return await voiceStop(env);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// The real chrome bindings. `credential` comes from the worker's connection: the resolved
// service address and the active instance secret.
export function chromeTackEnv(chromeApi, credential, fetchFn) {
  return {
    executeScript: (injection) => chromeApi.scripting.executeScript(injection),
    credential,
    fetchFn,
    readTabs: async () => (await chromeApi.storage.session.get(TACK_TABS_KEY))[TACK_TABS_KEY] || {},
    writeTabs: (tabs) => chromeApi.storage.session.set({ [TACK_TABS_KEY]: tabs }),
    ensureOffscreen: async () => {
      const open = await chromeApi.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
      if (open.length) return;
      await chromeApi.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA"],
        justification: "Dictate a page comment by voice",
      });
    },
    toOffscreen: (msg) => chromeApi.runtime.sendMessage({ target: OFFSCREEN_TARGET, ...msg }),
    closeOffscreen: () => chromeApi.offscreen.closeDocument(),
    openPage: (path) => chromeApi.tabs.create({ url: chromeApi.runtime.getURL(path) }),
    pushToTab: (tabId, msg) => chromeApi.tabs.sendMessage(tabId, msg, { frameId: 0 }),
  };
}
