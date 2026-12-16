import { describe, it, expect, vi } from "vitest";
import {
  activateTack,
  endTack,
  forwardVoiceEvent,
  handleTackPageMessage,
  isContentScript,
  isOffscreenDocument,
  refusalText,
  resumeTack,
  startTack,
  tackBridgeOn,
  tackOff,
  tackState,
  TACK_PAGE_TYPES,
} from "../src/tack-bridge.js";

const CRED = { serviceUrl: "wss://curator.example/", secret: "raw-secret" };

function resp(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function env(over = {}) {
  const store = { tabs: {} };
  return {
    store,
    executeScript: vi.fn(async () => [{ result: false }]),
    credential: async () => CRED,
    fetchFn: vi.fn(async () => resp(201, { id: 5 })),
    readTabs: async () => structuredClone(store.tabs),
    writeTabs: async (tabs) => {
      store.tabs = structuredClone(tabs);
    },
    ensureOffscreen: vi.fn(async () => {}),
    toOffscreen: vi.fn(async () => ({ ok: true })),
    closeOffscreen: vi.fn(async () => {}),
    openPage: vi.fn(async () => {}),
    pushToTab: vi.fn(async () => {}),
    ...over,
  };
}

describe("who may send what", () => {
  const base = "chrome-extension://abc/";
  it("isContentScript: a website frame is one; the options tab and the popup are not", () => {
    expect(isContentScript({ tab: { id: 1 }, url: "http://localhost:5299/" }, base)).toBe(true);
    expect(isContentScript({ tab: { id: 1 }, url: base + "pages/options.html" }, base)).toBe(false);
    expect(isContentScript({ url: base + "pages/popup.html" }, base)).toBe(false);
  });

  it("isOffscreenDocument: an extension page without a tab, nobody else", () => {
    expect(isOffscreenDocument({ url: base + "pages/offscreen.html" }, base)).toBe(true);
    expect(isOffscreenDocument({ tab: { id: 1 }, url: base + "pages/options.html" }, base)).toBe(false);
    expect(isOffscreenDocument({ tab: { id: 1 }, url: "http://localhost:5299/" }, base)).toBe(false);
    expect(isOffscreenDocument({ url: "http://evil.example/" }, base)).toBe(false);
  });
});

describe("activateTack", () => {
  const STATE = { paused: true, since: 1000 };

  it("first time: relay in ISOLATED, probe, Tack in MAIN, then switch it on with the state", async () => {
    const e = env({
      executeScript: vi
        .fn()
        .mockResolvedValueOnce([{ result: undefined }]) // the relay
        .mockResolvedValueOnce([{ result: false }]) // no Tack on the page yet
        .mockResolvedValue([{ result: true }]),
    });
    expect(await activateTack(e, 42, STATE)).toEqual({ ok: true });
    const calls = e.executeScript.mock.calls.map(([inj]) => ({
      world: inj.world,
      what: inj.files || inj.func.name,
      tabId: inj.target.tabId,
      args: inj.args,
    }));
    expect(calls).toEqual([
      { world: "ISOLATED", what: ["src/tack-relay.js"], tabId: 42 },
      { world: "MAIN", what: "tackBridgeOn", tabId: 42, args: [STATE] },
      { world: "MAIN", what: ["vendor/tack/tack-src.js", "vendor/tack/tack.js"], tabId: 42 },
      { world: "MAIN", what: "tackBridgeOn", tabId: 42, args: [STATE] },
    ]);
  });

  it("Tack already there: switched back on, not loaded twice — the relay is renewed", async () => {
    const e = env({ executeScript: vi.fn(async () => [{ result: true }]) });
    await activateTack(e, 7, STATE);
    const files = e.executeScript.mock.calls.map(([inj]) => inj.files).filter(Boolean);
    expect(files).toEqual([["src/tack-relay.js"]]);
    // the relay goes in before the probe switches the Tack that is already there back on
    expect(e.executeScript.mock.calls[0][0].files).toEqual(["src/tack-relay.js"]);
  });

  it("tackBridgeOn calls __tack.on(state) when Tack is present", () => {
    const on = vi.fn();
    globalThis.window = {};
    try {
      expect(tackBridgeOn(STATE)).toBe(false);
      window.__tack = { on };
      expect(tackBridgeOn(STATE)).toBe(true);
      expect(on).toHaveBeenCalledWith(STATE);
    } finally {
      delete globalThis.window;
    }
  });

  it("tackOff calls __tack.off() when Tack is there and is silent when it is not", () => {
    const off = vi.fn();
    globalThis.window = {};
    try {
      expect(() => tackOff()).not.toThrow();
      window.__tack = { off };
      tackOff();
      expect(off).toHaveBeenCalledTimes(1);
    } finally {
      delete globalThis.window;
    }
  });
});

describe("the tab's markup state: start, state, end, resume", () => {
  it("start stores {paused:false, since} and injects with it; a second start keeps the state", async () => {
    const e = env();
    expect(await startTack(e, 5)).toEqual({ ok: true });
    const first = e.store.tabs[5];
    expect(first).toEqual({ paused: false, since: expect.any(Number) });
    expect(e.executeScript.mock.calls[1][0].args).toEqual([first]);
    expect(await tackState(e, 5)).toEqual({ on: true });
    expect(await tackState(e, 6)).toEqual({ on: false });

    e.store.tabs[5].paused = true;
    await startTack(e, 5);
    expect(e.store.tabs[5]).toEqual({ paused: true, since: first.since });
  });

  it("a tab that cannot be scripted is refused and is not left marked", async () => {
    const e = env({ executeScript: vi.fn(async () => { throw new Error("Cannot access a chrome:// URL"); }) });
    await expect(startTack(e, 5)).rejects.toThrow(/chrome:\/\//);
    expect(e.store.tabs).toEqual({});
  });

  it("end drops the state, then takes the bar off in MAIN", async () => {
    const e = env();
    e.store.tabs = { 5: { paused: false, since: 1 }, 6: { paused: false, since: 2 } };
    expect(await endTack(e, 5)).toEqual({ ok: true });
    expect(e.store.tabs).toEqual({ 6: { paused: false, since: 2 } });
    const inj = e.executeScript.mock.calls[0][0];
    expect([inj.target.tabId, inj.world, inj.func.name]).toEqual([5, "MAIN", "tackOff"]);
  });

  it("end on a tab that cannot be scripted is not an error", async () => {
    const e = env({ executeScript: vi.fn(async () => { throw new Error("No tab with id: 5."); }) });
    e.store.tabs = { 5: { paused: false, since: 1 } };
    expect(await endTack(e, 5)).toEqual({ ok: true });
    expect(e.store.tabs).toEqual({});
  });

  it("resume injects a marked tab again with its stored state and leaves other tabs alone", async () => {
    const e = env({ executeScript: vi.fn(async () => [{ result: true }]) });
    e.store.tabs = { 5: { paused: true, since: 9 } };
    await resumeTack(e, 5);
    expect(e.executeScript.mock.calls[1][0].args).toEqual([{ paused: true, since: 9 }]);
    e.executeScript.mockClear();
    await resumeTack(e, 6);
    expect(e.executeScript).not.toHaveBeenCalled();
  });

  it("concurrent updates of different tabs both land", async () => {
    const e = env();
    await Promise.all([startTack(e, 1), startTack(e, 2), startTack(e, 3)]);
    expect(Object.keys(e.store.tabs).sort()).toEqual(["1", "2", "3"]);
  });
});

describe("tack_pause and tack_end from the page update the sender tab's state", () => {
  it("pause sets the flag on that tab only, and does nothing for an unmarked tab", async () => {
    const e = env();
    e.store.tabs = { 5: { paused: false, since: 1 }, 6: { paused: false, since: 2 } };
    expect(await handleTackPageMessage(e, { type: "tack_pause", paused: true }, 5)).toEqual({ ok: true });
    expect(e.store.tabs[5].paused).toBe(true);
    expect(e.store.tabs[6].paused).toBe(false);
    await handleTackPageMessage(e, { type: "tack_pause", paused: false }, 5);
    expect(e.store.tabs[5].paused).toBe(false);
    await handleTackPageMessage(e, { type: "tack_pause", paused: true }, 9);
    expect(e.store.tabs[9]).toBeUndefined();
  });

  it("end drops that tab's state", async () => {
    const e = env();
    e.store.tabs = { 5: { paused: false, since: 1 }, 6: { paused: false, since: 2 } };
    expect(await handleTackPageMessage(e, { type: "tack_end" }, 5)).toEqual({ ok: true });
    expect(Object.keys(e.store.tabs)).toEqual(["6"]);
  });
});

describe("tack_page_state: the page asks what its tab's state is", () => {
  it("answers the sender tab's state, and on:false for a tab without one", async () => {
    const e = env();
    e.store.tabs = { 5: { paused: true, since: 77 } };
    expect(await handleTackPageMessage(e, { type: "tack_page_state" }, 5)).toEqual({
      ok: true,
      on: true,
      paused: true,
      since: 77,
    });
    expect(await handleTackPageMessage(e, { type: "tack_page_state" }, 6)).toEqual({ ok: true, on: false });
  });

  it("is a type a website frame may send", () => {
    expect(TACK_PAGE_TYPES.has("tack_page_state")).toBe(true);
  });
});

describe("tack_send -> POST /api/page_notes", () => {
  it("posts {url,title,md,count} with the instance Bearer and answers the new id", async () => {
    const e = env();
    const msg = { type: "tack_send", url: "http://x/", title: "X", md: "# Tack", count: 3 };
    expect(await handleTackPageMessage(e, msg, 1)).toEqual({ ok: true, id: 5 });
    const [url, opts] = e.fetchFn.mock.calls[0];
    expect(url).toBe("https://curator.example/api/page_notes");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Authorization).toBe("Bearer raw-secret");
    expect(JSON.parse(opts.body)).toEqual({ url: "http://x/", title: "X", md: "# Tack", count: 3 });
  });

  it("a refusal comes back as the server's sentence, so Tack keeps the notes and says why", async () => {
    const plain = env({ fetchFn: async () => resp(400, "url must be a non-empty string") });
    expect(await handleTackPageMessage(plain, { type: "tack_send" }, 1)).toEqual({
      ok: false,
      error: "HTTP 400: url must be a non-empty string",
    });
    const stopped = env({ fetchFn: async () => resp(423, { error: "stopped", since: 1 }) });
    expect((await handleTackPageMessage(stopped, { type: "tack_send" }, 1)).error).toBe("HTTP 423: stopped");
  });

  it("an unenrolled browser is told so instead of posting without a credential", async () => {
    const e = env({ credential: async () => ({ serviceUrl: null, secret: null }) });
    for (const type of ["tack_send", "tack_delete", "tack_voice_start"]) {
      const r = await handleTackPageMessage(e, { type }, 1);
      expect(r).toEqual({
        ok: false,
        error: "этот браузер не зарегистрирован в curator — откройте настройки расширения",
      });
    }
    expect(e.fetchFn).not.toHaveBeenCalled();
    expect(e.ensureOffscreen).not.toHaveBeenCalled();
  });
});

describe("tack_delete -> DELETE /api/page_notes/{id}", () => {
  it("sends DELETE with the Bearer and answers {ok}", async () => {
    const e = env({ fetchFn: vi.fn(async () => resp(204, "")) });
    expect(await handleTackPageMessage(e, { type: "tack_delete", id: 12 }, 1)).toEqual({ ok: true });
    const [url, opts] = e.fetchFn.mock.calls[0];
    expect(url).toBe("https://curator.example/api/page_notes/12");
    expect(opts.method).toBe("DELETE");
    expect(opts.headers.Authorization).toBe("Bearer raw-secret");
    expect(opts.body).toBeUndefined();
  });

  it("a refusal comes back as the server's sentence", async () => {
    const e = env({ fetchFn: async () => resp(409, { detail: "busy" }) });
    expect(await handleTackPageMessage(e, { type: "tack_delete", id: 1 }, 1)).toEqual({
      ok: false,
      error: "HTTP 409: busy",
    });
  });

  it("a 404 means the note is already gone: counted as deleted", async () => {
    const e = env({ fetchFn: async () => resp(404, { detail: "no such note" }) });
    expect(await handleTackPageMessage(e, { type: "tack_delete", id: 1 }, 1)).toEqual({ ok: true });
  });
});

// Tack stops waiting after 10 s; the worker's fetch is cut before that, so Tack gets an
// answer instead of a timeout while the fetch runs on.
describe("service calls are cut before Tack stops waiting", () => {
  const timeoutError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

  it("each call carries an 8 s AbortSignal", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const message of [{ type: "tack_send" }, { type: "tack_delete", id: 1 }]) {
        const e = env();
        await handleTackPageMessage(e, message, 1);
        expect(e.fetchFn.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
        expect(timeout).toHaveBeenLastCalledWith(8000);
      }
    } finally {
      timeout.mockRestore();
    }
  });

  it("a timed-out call answers {ok:false} saying the service did not answer in time", async () => {
    const send = env({ fetchFn: async () => { throw timeoutError(); } });
    expect(await handleTackPageMessage(send, { type: "tack_send" }, 1)).toEqual({
      ok: false,
      error: "сервис curator не ответил за 8 с",
    });
    // The signal also covers reading the body.
    const del = env({
      fetchFn: async () => ({ ok: true, status: 200, text: async () => { throw timeoutError(); } }),
    });
    expect((await handleTackPageMessage(del, { type: "tack_delete", id: 1 }, 1)).error).toBe(
      "сервис curator не ответил за 8 с",
    );
  });

  it("a real AbortSignal.timeout firing is mapped the same way", async () => {
    // fetch rejects with the signal's reason, a DOMException named TimeoutError.
    const hang = (url, opts) => new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason)));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), 0);
      return c.signal;
    });
    try {
      const r = await handleTackPageMessage(env({ fetchFn: hang }), { type: "tack_send" }, 1);
      expect(r).toEqual({ ok: false, error: "сервис curator не ответил за 8 с" });
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("voice: offscreen document <-> /api/voice", () => {
  it("start opens the document and hands it the socket address, the secret and the tab", async () => {
    const e = env();
    expect(await handleTackPageMessage(e, { type: "tack_voice_start" }, 8)).toEqual({ ok: true });
    expect(e.ensureOffscreen).toHaveBeenCalled();
    expect(e.toOffscreen).toHaveBeenCalledWith({
      type: "start",
      url: "wss://curator.example/api/voice",
      secret: "raw-secret",
      tabId: 8,
    });
  });

  it("no microphone grant: opens the asking page and tells the human to press 🎤 again", async () => {
    const e = env({ toOffscreen: vi.fn(async () => ({ ok: false, permission: true })) });
    const r = await handleTackPageMessage(e, { type: "tack_voice_start" }, 8);
    expect(e.openPage).toHaveBeenCalledWith("pages/mic.html");
    expect(r).toEqual({
      ok: false,
      error: "Разрешите микрофон во вкладке, которая сейчас открылась, и нажмите 🎤 ещё раз",
    });
  });

  it("a start the document refused surfaces its error; silence is «запись не ответила»", async () => {
    const refused = env({ toOffscreen: async () => ({ ok: false, error: "нет микрофона" }) });
    expect(await handleTackPageMessage(refused, { type: "tack_voice_start" }, 8)).toEqual({
      ok: false,
      error: "нет микрофона",
    });
    const silent = env({ toOffscreen: async () => undefined });
    expect((await handleTackPageMessage(silent, { type: "tack_voice_start" }, 8)).error).toBe("запись не ответила");
  });

  it("stop asks the document to finish, closes it and answers its text", async () => {
    const e = env({ toOffscreen: vi.fn(async () => ({ ok: true, text: "сделай крупнее" })) });
    expect(await handleTackPageMessage(e, { type: "tack_voice_stop" }, 8)).toEqual({
      ok: true,
      text: "сделай крупнее",
    });
    expect(e.toOffscreen).toHaveBeenCalledWith({ type: "stop" });
    expect(e.closeOffscreen).toHaveBeenCalled();
  });

  it("a failed stop closes the document and answers the document's error", async () => {
    const e = env({ toOffscreen: async () => ({ ok: false, error: "сервис закрыл соединение" }) });
    expect(await handleTackPageMessage(e, { type: "tack_voice_stop" }, 8)).toEqual({
      ok: false,
      error: "сервис закрыл соединение",
    });
    expect(e.closeOffscreen).toHaveBeenCalled();
  });

  it("cancel drops the dictation and closes the document", async () => {
    const e = env();
    expect(await handleTackPageMessage(e, { type: "tack_voice_cancel" }, 8)).toEqual({ ok: true });
    expect(e.toOffscreen).toHaveBeenCalledWith({ type: "cancel" });
    expect(e.closeOffscreen).toHaveBeenCalled();
    expect(e.fetchFn).not.toHaveBeenCalled();
  });
});

describe("forwardVoiceEvent: offscreen push -> the tab", () => {
  it("a word goes to the tab the dictation belongs to", async () => {
    const e = env();
    await forwardVoiceEvent(e, { tabId: 8, event: { said: "привет" } });
    expect(e.pushToTab).toHaveBeenCalledWith(8, { tackVoice: { said: "привет" } });
    expect(e.closeOffscreen).not.toHaveBeenCalled();
  });

  it("an error goes to the tab and closes the document", async () => {
    const e = env();
    await forwardVoiceEvent(e, { tabId: 8, event: { error: "обрыв" } });
    expect(e.pushToTab).toHaveBeenCalledWith(8, { tackVoice: { error: "обрыв" } });
    expect(e.closeOffscreen).toHaveBeenCalled();
  });

  it("a tab that is gone is ignored, the document is still closed on an error", async () => {
    const e = env({ pushToTab: vi.fn(async () => { throw new Error("No tab with id: 8."); }) });
    await expect(forwardVoiceEvent(e, { tabId: 8, event: { error: "x" } })).resolves.toBeUndefined();
    expect(e.closeOffscreen).toHaveBeenCalled();
  });
});

describe("refusalText", () => {
  it("falls back to the bare status on an empty body", () => {
    expect(refusalText(503, "")).toBe("HTTP 503");
  });
});
