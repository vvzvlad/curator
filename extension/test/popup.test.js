import { describe, it, expect, vi } from "vitest";
import { init } from "../pages/popup.js";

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
  for (const id of ["agent", "tack", "status"]) els[id] = fakeEl();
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
    expect(doc.els.status.textContent).toBe("Cannot switch the agent: storage is full");
  });
});

// --- «📌 Разметить страницу» (§16 item 26) ------------------------------------
describe("the page-notes button", () => {
  it("asks the worker to put Tack on THIS tab, then closes the popup", async () => {
    const sendMessage = vi.fn(async (msg) => (msg.type === "tack_activate" ? { ok: true } : null));
    const doc = fakeDoc();
    await init(doc, popupChrome(sendMessage));
    await doc.els.tack._click();
    expect(sendMessage).toHaveBeenCalledWith({ type: "tack_activate", tabId: 31 });
    expect(doc.defaultView.close).toHaveBeenCalled();
  });

  it("a refused injection stays on screen and the popup stays open", async () => {
    const doc = fakeDoc();
    await init(
      doc,
      popupChrome(async (msg) =>
        msg.type === "tack_activate" ? { ok: false, error: "Cannot access a chrome:// URL" } : null,
      ),
    );
    await doc.els.tack._click();
    expect(doc.els.status.textContent).toBe("Cannot put Tack on this tab: Cannot access a chrome:// URL");
    expect(doc.defaultView.close).not.toHaveBeenCalled();
  });
});
