import { describe, it, expect, vi } from "vitest";
import { init } from "../pages/popup.js";

const settle = () => new Promise((r) => setTimeout(r, 0));

function fakeEl(tag = "div") {
  return {
    tag,
    textContent: "",
    className: "",
    disabled: false,
    _handlers: {},
    addEventListener(type, fn) {
      this._handlers[type] = fn;
    },
    // Test driver: return whatever the handler returns so an async one can be awaited.
    _click() {
      return this._handlers.click && this._handlers.click();
    },
  };
}

function fakeDoc() {
  const els = {};
  for (const id of ["agent", "tack-start", "tack-end", "status"]) els[id] = fakeEl();
  return { els, getElementById: (id) => els[id], defaultView: { close: vi.fn() } };
}

function popupChrome(sendMessage) {
  return { runtime: { sendMessage }, tabs: { query: async () => [{ id: 31, url: "chrome://x" }] } };
}

// A worker that holds the switch: answers get_agent_enabled and applies set_agent_enabled,
// or refuses every flip with `refuse`.
function switchWorker({ enabled = true, refuse = null } = {}) {
  let state = enabled;
  return vi.fn(async (msg) => {
    if (msg.type === "get_agent_enabled") return { enabled: state };
    if (msg.type === "set_agent_enabled") {
      if (refuse) return { ok: false, error: refuse };
      state = msg.enabled;
      return { ok: true, enabled: state };
    }
    return null;
  });
}

// --- the agent access switch -------------------------------------------------
describe("the agent access switch", () => {
  it("shows the worker's state and flips it in one click each way", async () => {
    const sendMessage = switchWorker();
    const doc = fakeDoc();
    await init(doc, popupChrome(sendMessage));
    expect(doc.els.agent.textContent).toBe("Агент: включён");
    expect(doc.els.agent.disabled).toBe(false);

    await doc.els.agent._click();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: "set_agent_enabled", enabled: false });
    expect(doc.els.agent.textContent).toBe("Агент: выключен");
    expect(doc.els.agent.className).toContain("is-off");

    await doc.els.agent._click();
    expect(sendMessage).toHaveBeenLastCalledWith({ type: "set_agent_enabled", enabled: true });
    expect(doc.els.agent.textContent).toBe("Агент: включён");
    expect(doc.els.agent.className).not.toContain("is-off");
  });

  it("a refused flip keeps the label it had and says why", async () => {
    const doc = fakeDoc();
    await init(doc, popupChrome(switchWorker({ refuse: "storage is full" })));
    await doc.els.agent._click();
    expect(doc.els.agent.textContent).toBe("Агент: включён");
    expect(doc.els.status.textContent).toBe("Не удалось переключить агента: storage is full");
  });
});

// --- «Запустить разметку» / «Закончить разметку» (§16 item 26) -----------------
// A worker that knows whether the tab is marked and answers the start/end commands.
function markupWorker({ on = false, start = { ok: true }, end = { ok: true } } = {}) {
  return vi.fn(async (msg) => {
    if (msg.type === "tack_state") return { on };
    if (msg.type === "tack_start") return start;
    if (msg.type === "tack_end") return end;
    return null;
  });
}

describe("the markup buttons", () => {
  it("an unmarked tab: only «Запустить» works; a marked one: only «Закончить»", async () => {
    for (const on of [false, true]) {
      const sendMessage = markupWorker({ on });
      const doc = fakeDoc();
      await init(doc, popupChrome(sendMessage));
      await settle();
      expect(sendMessage).toHaveBeenCalledWith({ type: "tack_state", tabId: 31 });
      expect(doc.els["tack-start"].disabled).toBe(on);
      expect(doc.els["tack-end"].disabled).toBe(!on);
    }
  });

  it("«Запустить разметку» asks the worker to mark THIS tab, then closes the popup", async () => {
    const sendMessage = markupWorker();
    const doc = fakeDoc();
    await init(doc, popupChrome(sendMessage));
    await doc.els["tack-start"]._click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "tack_start", tabId: 31 });
    expect(doc.defaultView.close).toHaveBeenCalled();
  });

  it("«Закончить разметку» asks the worker to end it on THIS tab, then closes the popup", async () => {
    const sendMessage = markupWorker({ on: true });
    const doc = fakeDoc();
    await init(doc, popupChrome(sendMessage));
    await doc.els["tack-end"]._click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "tack_end", tabId: 31 });
    expect(doc.defaultView.close).toHaveBeenCalled();
  });

  it("a refusal stays on screen in Russian and the popup stays open", async () => {
    const doc = fakeDoc();
    await init(doc, popupChrome(markupWorker({ start: { ok: false, error: "Cannot access a chrome:// URL" } })));
    await doc.els["tack-start"]._click();
    expect(doc.els.status.textContent).toBe(
      "Не удалось запустить разметку на этой вкладке: Cannot access a chrome:// URL",
    );
    expect(doc.defaultView.close).not.toHaveBeenCalled();

    const doc2 = fakeDoc();
    await init(doc2, popupChrome(markupWorker({ on: true, end: { ok: false, error: "нет ответа" } })));
    await doc2.els["tack-end"]._click();
    expect(doc2.els.status.textContent).toBe("Не удалось закончить разметку: нет ответа");
    expect(doc2.defaultView.close).not.toHaveBeenCalled();
  });
});
