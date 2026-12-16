import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createChromeMock, FakeWebSocket, settle as drain } from "./chrome-mock.js";
import { RECONNECT_ALARM, TICK_ALARM, CONNECTION_STATE_KEY } from "../src/constants.js";

// The service worker is an ENTRY module: importing it registers the chrome listeners
// and runs its start-up work (alarms, socket). So every test imports it FRESH
// (vi.resetModules) against a fresh chrome mock + globals.

const CONFIG = { title: "Prox", serviceUrl: "wss://host.example/" };

// An enrolled instance: a 32-byte secret in storage.local + the approved enroll fact.
// The SW only opens a socket once there is something to say (§6), so socket-level tests
// seed this so the connection actually connects. serviceUrl comes from CONFIG (the
// instance.json bootstrap fallback resolves the address).
const SECRET_HEX = "01".repeat(32);
const ENROLLED_SEED = {
  instanceSecret: SECRET_HEX,
  enrollState: { requestPending: false, approved: true, quarantined: false, lastVerdict: null },
};

// Let the module's top-level async work settle. The storage mock resolves on real
// macrotasks, so a few timer turns are needed — not just microtasks.
async function settle(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function routedFetch(routes = {}) {
  const calls = [];
  const fn = vi.fn(async (url, opts) => {
    calls.push({ url: String(url), opts });
    const u = String(url);
    if (u.endsWith("instance.json")) {
      if (routes.instanceThrows) throw new Error("instance.json is not JSON");
      return { ok: true, json: async () => ({ ...CONFIG }) };
    }
    if (u.includes("/api/page_notes")) {
      return { ok: true, status: 201, text: async () => JSON.stringify({ id: 11 }) };
    }
    throw new Error("unrouted fetch " + u);
  });
  return { fn, calls };
}

async function loadServiceWorker({ alarms, seedLocal, fetchRoutes, notEnrolled, WebSocketImpl } = {}) {
  vi.resetModules();
  globalThis.chrome = createChromeMock({ alarms });
  // Enroll by default so the socket opens; a test wanting the not-enrolled gate passes
  // notEnrolled:true. Explicit seedLocal is merged on top.
  if (!notEnrolled) await chrome.storage.local.set({ ...ENROLLED_SEED });
  if (seedLocal) await chrome.storage.local.set(seedLocal);
  globalThis.WebSocket = WebSocketImpl || FakeWebSocket;
  const { fn, calls } = routedFetch(fetchRoutes);
  globalThis.fetch = fn;
  const mod = await import("../src/service-worker.js");
  await settle();
  return { mod, fetchCalls: calls, fetchFn: fn };
}

let errorSpy;
beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
});

// --- alarms: create ONLY what is missing (§6) --------------------------------
describe("alarm registration", () => {
  it("creates both periodic alarms on a cold start with none registered", async () => {
    await loadServiceWorker();
    expect(chrome.alarms._alarms[RECONNECT_ALARM]).toEqual({ periodInMinutes: 1 });
    expect(chrome.alarms._alarms[TICK_ALARM]).toEqual({ periodInMinutes: 1 });
  });

  it("does NOT re-create an alarm that already exists (phase is not reset)", async () => {
    // The failure this guards: a self-navigating tab (§5, the Grafana playlist) wakes
    // the worker every ~35–55 s and it dies in between. chrome.alarms.create on an
    // EXISTING alarm restarts its period, so every cold start pushes the next fire a
    // full 60 s out and the tick never happens — the watched tab ages unrecorded. Drop
    // the alarms.get check and `_created` is non-empty here.
    // The seeded objects carry a marker: `_created` being empty is a NEGATIVE assertion
    // that would also hold if ensureAlarms never ran, so the surviving marker is the
    // positive half — it proves the registration path executed and chose to leave the
    // existing alarms (and their phase) alone.
    await loadServiceWorker({
      alarms: {
        [RECONNECT_ALARM]: { periodInMinutes: 1, __seeded: "reconnect" },
        [TICK_ALARM]: { periodInMinutes: 1, __seeded: "tick" },
      },
    });
    expect(chrome.alarms._created).toEqual([]);
    expect(chrome.alarms._alarms[RECONNECT_ALARM].__seeded).toBe("reconnect");
    expect(chrome.alarms._alarms[TICK_ALARM].__seeded).toBe("tick");
  });

  it("creates only the MISSING one when a single alarm survived", async () => {
    await loadServiceWorker({ alarms: { [TICK_ALARM]: { periodInMinutes: 1 } } });
    expect(chrome.alarms._created).toEqual([RECONNECT_ALARM]);
  });
});

// --- §6 get_connection_state: REAL values -----------------------------------
describe("get_connection_state (§6)", () => {
  function ask() {
    const listener = chrome.runtime.onMessage.listeners[0];
    return new Promise((resolve) => {
      listener({ type: "get_connection_state" }, {}, resolve);
    });
  }

  it("reports connected + lastSeenAt after a hello_ack, and no reject reason", async () => {
    const { mod } = await loadServiceWorker();
    const before = Date.now();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({ type: "hello_ack", ok: true });
    await settle(2);

    const state = await ask();
    expect(state.connected).toBe(true);
    expect(state.rejectReason).toBe(null);
    // A real timestamp, not the old hardcoded null.
    expect(state.lastSeenAt).toBeGreaterThanOrEqual(before);
  });

  it("reports the hello rejection code and connected:false", async () => {
    const { mod } = await loadServiceWorker();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({
      type: "hello_ack",
      ok: false,
      error: { code: "duplicate_instance" },
    });
    await settle(2);

    const state = await ask();
    expect(state.connected).toBe(false);
    expect(state.rejectReason).toBe("duplicate_instance");
    expect(state.lastSeenAt).not.toBe(null);
    // Persisted in storage.session so a RESURRECTED worker still reports it (§6):
    // the facts must outlive this worker, or every cold start reads "never seen".
    const got = await chrome.storage.session.get(CONNECTION_STATE_KEY);
    expect(got[CONNECTION_STATE_KEY].rejectReason).toBe("duplicate_instance");
  });

  it("a worker that has not connected yet still reports the PERSISTED facts", async () => {
    const { mod } = await loadServiceWorker();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({ type: "hello_ack", ok: true });
    await settle(2);
    const seenAt = (await ask()).lastSeenAt;
    // Positive control: without this the assertion below degenerates to null === null
    // and passes even when nothing was ever seen or persisted.
    expect(typeof seenAt).toBe("number");

    // A NEW worker over the SAME session storage: nothing observed in memory yet.
    const session = chrome.storage.session;
    vi.resetModules();
    const carriedOver = await session.get(CONNECTION_STATE_KEY);
    globalThis.chrome = createChromeMock();
    await chrome.storage.session.set({ [CONNECTION_STATE_KEY]: carriedOver[CONNECTION_STATE_KEY] });
    globalThis.WebSocket = FakeWebSocket;
    globalThis.fetch = routedFetch().fn;
    const fresh = await import("../src/service-worker.js");
    await settle();

    const state = await new Promise((resolve) =>
      chrome.runtime.onMessage.listeners[0]({ type: "get_connection_state" }, {}, resolve),
    );
    expect(fresh.connection.helloAcked).toBe(false); // honestly not acked yet
    expect(state.connected).toBe(false);
    expect(state.lastSeenAt).toBe(seenAt); // but the last sighting survived
  });

  it("persists a sighting from a NON-ack frame too (a ping after the ack)", async () => {
    // Persisting only inside the hello_ack branch throws away everything the worker saw
    // afterwards: it dies, comes back, and reports the ack-time lastSeenAt — and
    // get_connection_state's lastSeenAt is then wrong by the whole interval since the ack.
    const { mod } = await loadServiceWorker();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({ type: "hello_ack", ok: true });
    await settle(2);
    const atAck = (await chrome.storage.session.get(CONNECTION_STATE_KEY))[CONNECTION_STATE_KEY]
      .lastSeenAt;

    await new Promise((r) => setTimeout(r, 5)); // time passes, then a heartbeat lands
    mod.connection.ws._serverSend({ type: "ping" });
    await settle(2);

    const persisted = (await chrome.storage.session.get(CONNECTION_STATE_KEY))[
      CONNECTION_STATE_KEY
    ];
    expect(persisted.lastSeenAt).toBeGreaterThan(atAck);
  });

  it("does NOT write storage on `command` frames (the hot path of a bulk verb)", async () => {
    // A storage write in front of every command dispatch buys nothing: the 15 s ping
    // keeps the persisted value fresh right through a burst of commands. In-memory
    // lastSeenAt still moves for every frame.
    const { mod } = await loadServiceWorker();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({ type: "hello_ack", ok: true });
    // A successful ack now also promotes/records durable enroll facts (async
    // storage.local writes) before its trailing session persist — let ALL of that
    // settle so the spy below only sees writes the command frames would cause.
    await settle(8);

    const writes = vi.spyOn(chrome.storage.session, "set");
    for (let i = 0; i < 20; i += 1) {
      mod.connection.ws._serverSend({
        type: "command",
        id: "c" + i,
        sessionId: "nope", // stale_session: answered without touching the browser
        command: "get_tab",
        params: { tabId: 1 },
      });
    }
    await settle(4);
    expect(writes).not.toHaveBeenCalled();

    // ...but a heartbeat still records the sighting.
    mod.connection.ws._serverSend({ type: "ping" });
    await settle(2);
    expect(writes).toHaveBeenCalled();
  });

  it("a closed socket is no longer 'connected'", async () => {
    const { mod } = await loadServiceWorker();
    mod.connection.ws._open();
    mod.connection.ws._serverSend({ type: "hello_ack", ok: true });
    await settle(2);
    // Positive control FIRST: `connected === false` after the close is also the value
    // when the ack never landed, so the assertion only means something once we have
    // seen it be true.
    expect((await ask()).connected).toBe(true);

    mod.connection.ws.close();
    expect((await ask()).connected).toBe(false);
  });
});

// --- §6 enrollment message channel (submit / enrollState) --------------------
describe("enrollment message channel (§6)", () => {
  function ask(message) {
    const listener = chrome.runtime.onMessage.listeners[0];
    return new Promise((resolve) => listener(message, {}, resolve));
  }

  it("get_connection_state carries the durable enrollState (approved when seeded)", async () => {
    await loadServiceWorker();
    const st = await ask({ type: "get_connection_state" });
    expect(st.enrollState).toBe("approved");
    expect(st.hasAddress).toBe(true);
  });

  it("submit_enrollment marks the request pending and acks ok", async () => {
    // A fresh profile: no secret yet. Submitting generates it + flags pending.
    await loadServiceWorker({ notEnrolled: true, seedLocal: { serviceAddress: "wss://host.example" } });
    const res = await ask({ type: "submit_enrollment", code: "WIN-CODE" });
    expect(res.ok).toBe(true);
    await settle(6);
    const facts = (await chrome.storage.local.get("enrollState")).enrollState;
    expect(facts.requestPending).toBe(true);
    expect((await chrome.storage.local.get("instanceSecret")).instanceSecret).toBeTruthy();
  });
});

// --- §16 item 26: what a website frame (the Tack relay) may ask the worker ----
describe("Tack page requests: routed by sender", () => {
  const PAGE = { tab: { id: 3 }, url: "http://localhost:5299/", id: "mock-id" };
  const POPUP = { url: "chrome-extension://mock-id/pages/popup.html", id: "mock-id" };
  function send(message, sender) {
    const listener = chrome.runtime.onMessage.listeners[0];
    let reply;
    const answered = new Promise((resolve) => (reply = resolve));
    const async = listener(message, sender, reply);
    return { async, answered };
  }

  it("tack_send from a website frame posts the notes with the instance Bearer", async () => {
    const { fetchCalls } = await loadServiceWorker();
    const msg = { type: "tack_send", url: "http://localhost:5299/", title: "T", md: "# n", count: 1 };
    const { async, answered } = send(msg, PAGE);
    expect(async).toBe(true);
    expect(await answered).toEqual({ ok: true, id: 11 });
    const post = fetchCalls.find((c) => c.url.includes("/api/page_notes"));
    expect(post.url).toBe("https://host.example/api/page_notes");
    expect(post.opts.headers.Authorization).toBe("Bearer " + SECRET_HEX);
  });

  it("tack_send from an extension page is not taken (page requests come from pages only)", async () => {
    const { fetchCalls } = await loadServiceWorker();
    expect(send({ type: "tack_send", md: "x" }, POPUP).async).toBe(false);
    expect(fetchCalls.some((c) => c.url.includes("/api/page_notes"))).toBe(false);
  });

  // The scripts the worker injects into a tab: [tabId, world, what] per executeScript call.
  function spyInjections() {
    const seen = [];
    const real = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async (inj) => {
      seen.push(inj);
      return real(inj);
    };
    return seen;
  }
  const stored = async () => (await chrome.storage.session.get("tackTabs")).tackTabs;

  it("tack_start from the popup marks the tab, injects into it and keeps the state in storage.session", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 9, url: "http://localhost:5299/" });
    const seen = spyInjections();
    const { async, answered } = send({ type: "tack_start", tabId: 9 }, POPUP);
    expect(async).toBe(true);
    expect(await answered).toEqual({ ok: true });
    expect(seen.map((i) => [i.target.tabId, i.world])).toEqual([
      [9, "ISOLATED"], [9, "MAIN"], [9, "MAIN"], [9, "MAIN"],
    ]);
    expect((await stored())[9]).toEqual({ paused: false, since: expect.any(Number) });
    const { answered: state } = send({ type: "tack_state", tabId: 9 }, POPUP);
    expect(await state).toEqual({ on: true });
    // ...and a website frame cannot trigger an injection, end or state read.
    for (const type of ["tack_start", "tack_state"]) {
      expect(send({ type, tabId: 9 }, PAGE).async).toBe(false);
    }
  });

  it("tack_start on a tab that cannot be scripted answers the error and leaves nothing marked", async () => {
    await loadServiceWorker();
    const { answered } = send({ type: "tack_start", tabId: 77 }, POPUP); // no such tab
    expect(await answered).toEqual({ ok: false, error: "No tab with id: 77." });
    expect(await stored()).toEqual({});
  });

  it("tack_end from the popup drops the state and takes the bar off", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 9, url: "http://localhost:5299/" });
    await send({ type: "tack_start", tabId: 9 }, POPUP).answered;
    const seen = spyInjections();
    expect(await send({ type: "tack_end", tabId: 9 }, POPUP).answered).toEqual({ ok: true });
    expect(await stored()).toEqual({});
    expect(seen.map((i) => [i.world, i.func.name])).toEqual([["MAIN", "tackOff"]]);
    expect(await send({ type: "tack_state", tabId: 9 }, POPUP).answered).toEqual({ on: false });
  });

  it("tack_pause and tack_end from the page change the sender tab's state", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 3, url: "http://localhost:5299/" });
    await send({ type: "tack_start", tabId: 3 }, POPUP).answered;
    expect(await send({ type: "tack_pause", paused: true }, PAGE).answered).toEqual({ ok: true });
    expect((await stored())[3].paused).toBe(true);
    expect(await send({ type: "tack_end" }, PAGE).answered).toEqual({ ok: true });
    expect(await stored()).toEqual({});
  });

  it("a marked tab finishing a load is injected again with its stored state", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 9, url: "http://localhost:5299/" }, { id: 10, url: "http://b/" });
    await send({ type: "tack_start", tabId: 9 }, POPUP).answered;
    await send({ type: "tack_pause", paused: true }, { ...PAGE, tab: { id: 9 } }).answered;
    const seen = spyInjections();
    chrome.tabs.onUpdated._emit(9, { status: "loading" }, {});
    chrome.tabs.onUpdated._emit(10, { status: "complete" }, {}); // not marked
    chrome.tabs.onUpdated._emit(9, { status: "complete" }, {});
    await settle();
    expect(seen.map((i) => i.target.tabId)).toEqual([9, 9, 9, 9]);
    expect(seen[1].args).toEqual([{ paused: true, since: expect.any(Number) }]);
  });

  it("a failed re-injection is logged, not thrown", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 9, url: "http://localhost:5299/" });
    await send({ type: "tack_start", tabId: 9 }, POPUP).answered;
    chrome.__state.tabs.length = 0; // the tab went away under the load event
    chrome.tabs.onUpdated._emit(9, { status: "complete" }, {});
    await settle();
    expect(errorSpy.mock.calls.some((c) => String(c[0]).includes("tack re-injection failed"))).toBe(true);
  });

  it("a closed tab loses its state", async () => {
    await loadServiceWorker();
    chrome.__state.tabs.push({ id: 9, url: "http://localhost:5299/" });
    await send({ type: "tack_start", tabId: 9 }, POPUP).answered;
    chrome.tabs.onRemoved._emit(9);
    await settle();
    expect(await stored()).toEqual({});
  });

  it("tack_delete from a website frame sends DELETE with the instance Bearer", async () => {
    const { fetchCalls } = await loadServiceWorker();
    expect(await send({ type: "tack_delete", id: 11 }, PAGE).answered).toEqual({ ok: true });
    const call = fetchCalls.find((c) => c.opts && c.opts.method === "DELETE");
    expect(call.url).toBe("https://host.example/api/page_notes/11");
    expect(call.opts.headers.Authorization).toBe("Bearer " + SECRET_HEX);
  });

  describe("dictation", () => {
    const OFFSCREEN = { url: "chrome-extension://mock-id/pages/offscreen.html", id: "mock-id" };

    it("start opens the document and gives it the socket address, the secret and the sender's tab", async () => {
      await loadServiceWorker();
      expect(await send({ type: "tack_voice_start" }, PAGE).answered).toEqual({ ok: true });
      expect(chrome.offscreen._open).toBe(true);
      expect(chrome.runtime._sent).toEqual([
        {
          target: "tack-offscreen",
          type: "start",
          url: "wss://host.example/api/voice",
          secret: SECRET_HEX,
          tabId: 3,
        },
      ]);
    });

    it("stop and cancel close the document", async () => {
      await loadServiceWorker();
      chrome.runtime._answer = (m) => (m.type === "stop" ? { ok: true, text: "готово" } : { ok: true });
      await send({ type: "tack_voice_start" }, PAGE).answered;
      expect(await send({ type: "tack_voice_stop" }, PAGE).answered).toEqual({ ok: true, text: "готово" });
      expect(chrome.offscreen._open).toBe(false);
      await send({ type: "tack_voice_start" }, PAGE).answered;
      expect(await send({ type: "tack_voice_cancel" }, PAGE).answered).toEqual({ ok: true });
      expect(chrome.offscreen._open).toBe(false);
      expect(chrome.runtime._sent.map((m) => m.type)).toEqual(["start", "stop", "start", "cancel"]);
    });

    it("a word pushed by the offscreen document reaches the top frame of its tab", async () => {
      await loadServiceWorker();
      chrome.__state.tabs.push({ id: 3, url: "http://localhost:5299/" });
      const { async } = send({ target: "tack-voice-event", tabId: 3, event: { said: "привет" } }, OFFSCREEN);
      expect(async).toBe(false);
      await settle();
      expect(chrome.tabs._pushed).toEqual([
        { tabId: 3, message: { tackVoice: { said: "привет" } }, options: { frameId: 0 } },
      ]);
    });

    it("a failure while forwarding an event is logged, not left unhandled", async () => {
      await loadServiceWorker();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      chrome.__state.tabs.push({ id: 3, url: "http://localhost:5299/" });
      // no document is open, so closing it after the error push throws
      send({ target: "tack-voice-event", tabId: 3, event: { error: "обрыв" } }, OFFSCREEN);
      await settle();
      expect(log.mock.calls.map((c) => c[0])).toContain("[ext] tack voice event failed:");
      log.mockRestore();
    });

    it("is taken from the offscreen document only", async () => {
      await loadServiceWorker();
      chrome.__state.tabs.push({ id: 3, url: "http://localhost:5299/" });
      const event = { target: "tack-voice-event", tabId: 3, event: { said: "x" } };
      send(event, PAGE); // a website frame
      send(event, { url: "chrome-extension://mock-id/pages/options.html", tab: { id: 5 } }); // a tab
      send(event, { url: "http://evil.example/" }); // not the extension
      await settle();
      expect(chrome.tabs._pushed).toEqual([]);
    });

    it("an error push goes to the tab and closes the document; a push to a gone tab is ignored", async () => {
      await loadServiceWorker();
      chrome.__state.tabs.push({ id: 3, url: "http://localhost:5299/" });
      await send({ type: "tack_voice_start" }, PAGE).answered;
      send({ target: "tack-voice-event", tabId: 3, event: { error: "обрыв" } }, OFFSCREEN);
      await settle();
      expect(chrome.tabs._pushed[0].message).toEqual({ tackVoice: { error: "обрыв" } });
      expect(chrome.offscreen._open).toBe(false);

      await send({ type: "tack_voice_start" }, PAGE).answered;
      send({ target: "tack-voice-event", tabId: 99, event: { error: "x" } }, OFFSCREEN);
      await settle();
      expect(chrome.offscreen._open).toBe(false);
    });
  });
});

// --- the agent access switch (popup) -----------------------------------------
describe("agent access switch", () => {
  const PAGE = { tab: { id: 3 }, url: "http://localhost:5299/", id: "mock-id" };
  const POPUP = { url: "chrome-extension://mock-id/pages/popup.html", id: "mock-id" };
  function ask(message, sender = POPUP) {
    const listener = chrome.runtime.onMessage.listeners[0];
    return new Promise((resolve) => listener(message, sender, resolve));
  }

  // Every socket the worker constructs, so "no reconnect" is a count that stays put.
  function countingSockets() {
    const made = [];
    class CountingWS extends FakeWebSocket {
      constructor(url) {
        super(url);
        made.push(this);
      }
    }
    return { made, CountingWS };
  }

  function command(conn, id, name, params) {
    conn.ws._serverSend({ type: "command", id, sessionId: conn.sessionId, command: name, params });
  }

  it("off closes the socket, detaches every debugger session and no reconnect path reopens it", async () => {
    const { made, CountingWS } = countingSockets();
    const { mod } = await loadServiceWorker({
      seedLocal: { allowExecuteJs: true },
      WebSocketImpl: CountingWS,
    });
    const conn = mod.connection;
    conn.ws._open();
    conn.ws._serverSend({ type: "hello_ack", ok: true });
    await drain();
    // Two held debugger sessions on two tabs, started over the socket the way the service
    // starts them.
    chrome.__state.tabs.push({ id: 5, url: "https://a.example/" }, { id: 6, url: "https://b.example/" });
    command(conn, "f", "set_focus_emulation", { tabId: 5, enabled: true });
    command(conn, "w", "start_ws_capture", { tabId: 6 });
    await drain();
    expect([...chrome.debugger._attached].sort()).toEqual([5, 6]); // positive control
    const live = conn.ws;

    expect(await ask({ type: "set_agent_enabled", enabled: false })).toEqual({ ok: true, enabled: false });

    expect(live.readyState).toBe(3); // CLOSED
    expect(conn.ws).toBe(null);
    expect(chrome.debugger._attached.size).toBe(0); // the "is being debugged" bar is gone
    expect(chrome.action._badgeText).toBe("OFF");
    expect((await ask({ type: "get_connection_state" })).connected).toBe(false);
    // Neither the reconnect alarm nor a forced reconnect (what enroll verdicts use) dials.
    const dialled = made.length;
    chrome.alarms.onAlarm._emit({ name: RECONNECT_ALARM });
    await drain();
    await conn._forceReconnect();
    expect(made.length).toBe(dialled);
    expect(conn.ws).toBe(null);
  });

  it("on reconnects at once and clears the badge", async () => {
    const { made, CountingWS } = countingSockets();
    const { mod } = await loadServiceWorker({
      seedLocal: { agentEnabled: false },
      WebSocketImpl: CountingWS,
    });
    expect(made).toHaveLength(0);

    expect(await ask({ type: "set_agent_enabled", enabled: true })).toEqual({ ok: true, enabled: true });

    expect(made).toHaveLength(1);
    expect(mod.connection.ws).toBe(made[0]);
    expect(chrome.action._badgeText).toBe("");
    expect(await ask({ type: "get_agent_enabled" })).toEqual({ enabled: true });
  });

  it("off survives a worker restart: the cold worker stays off, alarm included", async () => {
    await loadServiceWorker();
    await ask({ type: "set_agent_enabled", enabled: false });
    const carried = { ...chrome.storage.local.data };

    const { made, CountingWS } = countingSockets();
    const { mod } = await loadServiceWorker({ seedLocal: carried, WebSocketImpl: CountingWS });
    chrome.alarms.onAlarm._emit({ name: RECONNECT_ALARM });
    await drain();

    expect(made).toHaveLength(0);
    expect(mod.connection.ws).toBe(null);
    expect(chrome.action._badgeText).toBe("OFF");
    expect(await ask({ type: "get_agent_enabled" })).toEqual({ enabled: false });
  });

  it("an untouched profile is on", async () => {
    const { mod } = await loadServiceWorker();
    expect(mod.connection.ws).not.toBe(null);
    expect(await ask({ type: "get_agent_enabled" })).toEqual({ enabled: true });
    expect(chrome.action._badgeText).toBe("");
  });

  it("page notes keep working while the agent is off", async () => {
    const { mod, fetchCalls } = await loadServiceWorker({ seedLocal: { agentEnabled: false } });
    expect(mod.connection.ws).toBe(null);
    const msg = { type: "tack_send", url: "http://localhost:5299/", title: "T", md: "# n", count: 1 };
    expect(await ask(msg, PAGE)).toEqual({ ok: true, id: 11 });
    expect(fetchCalls.some((c) => c.url === "https://host.example/api/page_notes")).toBe(true);
  });

  it("a website frame cannot flip the switch", async () => {
    const { mod } = await loadServiceWorker();
    const listener = chrome.runtime.onMessage.listeners[0];
    expect(listener({ type: "set_agent_enabled", enabled: false }, PAGE, () => {})).toBe(false);
    await drain();
    expect(mod.connection.ws).not.toBe(null);
    expect((await chrome.storage.local.get("agentEnabled")).agentEnabled).toBeUndefined();
  });
});

// --- instance.json is OPTIONAL now (§6); floating promises stay guarded ------
describe("start-up robustness", () => {
  it("a broken/absent instance.json does NOT crash the worker (it is optional now, §6)", async () => {
    // Enrolled via storage.local, so the address falls back to nothing when
    // instance.json throws — the SW must tolerate it (no ensureSocket-failed spam) and
    // still register its message channel.
    await loadServiceWorker({ fetchRoutes: { instanceThrows: true } });
    const logged = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(logged.some((m) => m.includes("ensureSocket failed"))).toBe(false);
    // Positive control: the worker booted far enough to wire its onMessage channel.
    expect(chrome.runtime.onMessage.listeners.length).toBeGreaterThan(0);
  });

  it("the reconnect ALARM path is guarded (a throwing socket ctor would otherwise reject)", async () => {
    // A WebSocket that throws on construction makes connect() (hence ensureSocket)
    // reject; the alarm handler's .catch must name it rather than leak an unhandled
    // rejection once per fire. Seed a serviceAddress so the enrolled instance actually
    // tries to connect.
    class ThrowingWS {
      constructor() {
        throw new Error("socket ctor boom");
      }
    }
    await loadServiceWorker({
      seedLocal: { serviceAddress: "wss://host.example" },
      WebSocketImpl: ThrowingWS,
    });
    errorSpy.mockClear();
    chrome.alarms.onAlarm._emit({ name: RECONNECT_ALARM });
    await settle(4);
    const logged = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(logged.some((m) => m.includes("ensureSocket failed"))).toBe(true);
  });
});
