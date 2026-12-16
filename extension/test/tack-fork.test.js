import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

// The page side of the page-notes toolbar in vendor/tack/tack.js: the bar, pause, ending,
// sending a note on Save, deleting, and dictation. Tack runs in a happy-dom page the way the
// extension injects it, and a fake relay on that page answers its window.postMessage requests
// (src/tack-relay.js is tested on its own) and pushes dictated words.
//
// happy-dom: the page's script runs in its own global (`window.eval("window")` is not the
// `window` object here), so the fake relay answers from inside it, where `source: window`
// is the global Tack compares against. Tack's shadow root is closed; attachShadow is
// forced open to reach the bar and the popup.
const TACK = readFileSync(fileURLToPath(new URL("../vendor/tack/tack.js", import.meta.url)), "utf8");
const NOANSWER = "Расширение curator не отвечает — запустите разметку заново из меню расширения";

let open = [];
afterEach(async () => {
  await Promise.all(open.map((w) => w.happyDOM.close()));
  open = [];
});

// answers: Tack request type -> reply object, or "hold" (the test answers through
// `held[type]`); a type left out is never answered (a dead relay). The object is read at
// request time, so a test may change it. maxTimeout caps every timer of the page, Tack's
// request deadlines included (happy-dom setting).
function page(answers = {}, { maxTimeout, on = {}, stored } = {}) {
  const window = new Window({
    url: "http://localhost:5299/page",
    settings: maxTimeout ? { timer: { maxTimeout } } : {},
  });
  open.push(window);
  window.document.title = "Page title";
  window.document.body.innerHTML = '<h1>T</h1><div id="a" class="card">Hello</div><div id="b">World</div>';
  let shadow = null;
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (o) {
    shadow = attach.call(this, { ...o, mode: "open" });
    return shadow;
  };
  const posted = [];
  const held = {};
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || !d.tack) return;
    posted.push({ type: d.tack, payload: d.payload });
    const reply = (r) => {
      window.__msg = { tackReply: r, id: d.id };
      window.eval("window.dispatchEvent(new MessageEvent('message', { data: window.__msg, source: window }))");
    };
    const a = answers[d.tack];
    if (a === "hold") held[d.tack] = reply;
    else if (a) setTimeout(() => reply(a), 0);
  });
  if (stored) window.localStorage.setItem("tack_notes", JSON.stringify({ v: 3, notes: stored }));
  window.eval(TACK);
  window.__tack.on(on);

  const buttons = (root) => [...(root || shadow).querySelectorAll("button")];
  const named = (root, re) => buttons(root).find((b) => re.test(b.textContent));
  const pop = () => shadow.querySelector(".pop");
  const key = (k, target) =>
    (target || window.document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true }));
  return {
    window,
    posted,
    held,
    types: () => posted.map((p) => p.type),
    sends: () => posted.filter((p) => p.type === "send").map((p) => p.payload),
    push: (v) => {
      window.__msg = { tackVoice: v };
      window.eval("window.dispatchEvent(new MessageEvent('message', { data: window.__msg, source: window }))");
    },
    key,
    bar: () => shadow && shadow.querySelector(".bar"),
    shadow: () => shadow,
    barBtn: (re) => named(shadow.querySelector(".bar"), re),
    toast: () => (shadow.querySelector(".tst") || {}).textContent || "",
    pop,
    named: (re) => pop() && named(pop(), re),
    mic: () => pop() && named(pop(), /^(🎤|● Стоп|…)$/),
    save: () => pop() && named(pop(), /^Отправить/),
    close: () => pop() && named(pop(), /^✕$/),
    ta: () => pop() && pop().querySelector("textarea"),
    marks: () => [...shadow.querySelectorAll(".mk")],
    notes: () => window.__tack.list(),
  };
}

async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for " + cond);
    await new Promise((r) => setTimeout(r, 2));
  }
}
const tick = () => new Promise((r) => setTimeout(r, 10));

// Types a comment into the popup of #a and presses Save.
function saveNote(p, text, sel = "#a") {
  p.window.__tack.open(sel);
  p.ta().value = text;
  p.save().click();
}

describe("Tack: Save sends the note", () => {
  it("sends this one note (md, count 1), stores the server id and says so", async () => {
    const p = page({ send: { ok: true, id: 7 } });
    saveNote(p, "make it red");
    expect(p.pop()).toBeNull();
    await until(() => p.notes()[0]?.sid === 7);
    const [req] = p.sends();
    expect(req).toMatchObject({ url: "http://localhost:5299/page", title: "Page title", count: 1 });
    expect(req.md).toContain("**Note:**\n> make it red");
    expect(req.md).toMatch(/\*\*Viewport:\*\* \d+×\d+/);
    expect(req.md).not.toMatch(/Tack review|How to use|^## /m);
    await until(() => p.toast() === "Отправлено агенту");
    expect(p.marks()[0].className).toBe("mk");
  });

  it("a note keeps the title of the page it was made on, also when it is sent later", async () => {
    const answers = { send: { ok: false, error: "HTTP 423: stopped" } };
    const p = page(answers);
    saveNote(p, "first");
    await until(() => /^Не отправлено/.test(p.toast()));
    p.window.document.title = "Other page";
    answers.send = { ok: true, id: 7 };
    saveNote(p, "second", "#b");
    await until(() => p.notes().every((n) => n.sid));
    expect(p.sends().map((s) => s.title)).toEqual(["Page title", "Page title", "Other page"]);
  });

  it("a note deleted here while its send is in flight is deleted on the service at once, with no «Отправлено агенту»", async () => {
    const p = page({ send: "hold", delete: { ok: true } });
    saveNote(p, "gone soon");
    await until(() => p.held.send);
    p.barBtn(/^Заметки/).click();
    [...p.shadow().querySelector(".nl").querySelectorAll("button")].find((b) => b.textContent === "Удалить").click();
    expect(p.notes()).toHaveLength(0);
    p.held.send({ ok: true, id: 41 });
    await until(() => p.types().includes("delete"));
    expect(p.posted.filter((x) => x.type === "delete")).toEqual([{ type: "delete", payload: { id: 41 } }]);
    await tick();
    expect(p.toast()).not.toBe("Отправлено агенту");
  });

  it("a note deleted while in flight: a failed follow-up delete is told, a failed send is not «осталась»", async () => {
    const answers = { send: "hold", delete: { ok: false, error: "HTTP 503" } };
    const p = page(answers);
    const dropFirst = () => {
      p.barBtn(/^Заметки/).click();
      [...p.shadow().querySelector(".nl").querySelectorAll("button")].find((b) => b.textContent === "Удалить").click();
    };
    saveNote(p, "gone soon");
    await until(() => p.held.send);
    dropFirst();
    p.held.send({ ok: true, id: 41 });
    await until(() => /^Удалённая заметка всё же дошла до агента, удалить её не вышло: HTTP 503$/.test(p.toast()));
    delete p.held.send;
    saveNote(p, "gone too");
    await until(() => p.held.send);
    dropFirst();
    p.held.send({ ok: false, error: "down" });
    await tick();
    expect(p.toast()).not.toMatch(/осталась/);
  });

  it("a refusal keeps the note unsent (red marker) and the next save resends it", async () => {
    const answers = { send: { ok: false, error: "HTTP 423: stopped" } };
    const p = page(answers);
    saveNote(p, "first");
    await until(() => /^Не отправлено: HTTP 423: stopped\. Заметка осталась и уйдёт со следующей$/.test(p.toast()));
    expect(p.notes()[0].sid).toBeUndefined();
    expect(p.marks()[0].className).toBe("mk un");
    answers.send = { ok: true, id: 9 };
    saveNote(p, "second", "#b");
    await until(() => p.notes().every((n) => n.sid));
    expect(p.sends().map((s) => s.md.includes("first") || s.md.includes("second"))).toEqual([true, true, true]);
    expect(p.sends().filter((s) => s.md.includes("first"))).toHaveLength(2);
    expect(p.marks().map((m) => m.className)).toEqual(["mk", "mk"]);
  });

  it("no answer (a dead relay) times out, keeps the note unsent and says how to restart", async () => {
    const p = page({}, { maxTimeout: 100 });
    saveNote(p, "first");
    await until(() => p.toast().startsWith("Не отправлено: " + NOANSWER));
    expect(p.notes()[0].sid).toBeUndefined();
  });

  it("never two requests in flight for one note", async () => {
    const p = page({ send: "hold" });
    saveNote(p, "first");
    await until(() => p.held.send);
    saveNote(p, "second", "#b");
    await tick();
    expect(p.sends().map((s) => /first|second/.exec(s.md)[0])).toEqual(["first", "second"]);
  });

  it("on() on a fresh page sends the notes that are still unsent", async () => {
    const stored = [{ id: "x1", path: "/page", url: "http://localhost:5299/page", ts: 1, selector: "#a", note: "old", tag: "div" }];
    const p = page({ send: { ok: true, id: 3 } }, { stored });
    await until(() => p.notes()[0]?.sid === 3);
    expect(p.sends()).toHaveLength(1);
  });

  it("on({since}) drops the sent notes of an earlier session and keeps the unsent ones", async () => {
    const answers = { send: { ok: true, id: 1 } };
    const p = page(answers);
    saveNote(p, "sent");
    await until(() => p.notes()[0]?.sid);
    answers.send = { ok: false, error: "down" };
    saveNote(p, "unsent", "#b");
    await until(() => /^Не отправлено/.test(p.toast()));
    delete answers.send;
    p.window.__tack.on({ since: Date.now() + 1000 });
    expect(p.notes().map((n) => n.note)).toEqual(["unsent"]);
    expect(p.window.JSON.parse(p.window.localStorage.getItem("tack_notes")).notes).toHaveLength(1);
  });
});

describe("Tack: existing notes can only be deleted", () => {
  async function sent(answers) {
    const p = page({ send: { ok: true, id: 7 }, ...answers });
    saveNote(p, "make it red");
    await until(() => p.notes()[0]?.sid === 7);
    return p;
  }

  it("a marker opens a read-only popup: the text, Удалить and Закрыть, nothing to edit", async () => {
    const p = await sent();
    p.marks()[0].click();
    expect(p.pop().textContent).toContain("make it red");
    expect(p.pop().querySelector("textarea")).toBeNull();
    expect(p.pop().querySelector(".tabs")).toBeNull();
    const names = [...p.pop().querySelectorAll("button")].map((b) => b.textContent);
    expect(names).toEqual(["✕", "Удалить", "Закрыть"]);
  });

  it("deleting a sent note asks the service first and removes it on ok", async () => {
    const p = await sent({ delete: { ok: true } });
    p.marks()[0].click();
    p.named(/^Удалить$/).click();
    await until(() => p.notes().length === 0);
    expect(p.posted.filter((x) => x.type === "delete")).toEqual([{ type: "delete", payload: { id: 7 } }]);
    expect(p.toast()).toBe("Заметка удалена");
    expect(p.marks()).toHaveLength(0);
  });

  it("a failed delete keeps the note", async () => {
    const p = await sent({ delete: { ok: false, error: "HTTP 500" } });
    p.marks()[0].click();
    p.named(/^Удалить$/).click();
    await until(() => /^Не удалось удалить: HTTP 500$/.test(p.toast()));
    expect(p.notes()).toHaveLength(1);
  });

  it("an unsent note is removed without asking anyone", async () => {
    const p = page({ send: { ok: false, error: "down" } });
    saveNote(p, "first");
    await until(() => /^Не отправлено/.test(p.toast()));
    p.marks()[0].click();
    p.named(/^Удалить$/).click();
    expect(p.notes()).toHaveLength(0);
    expect(p.types()).toEqual(["send"]);
  });

  it("«Заметки (N)» is disabled at 0 and opens a list with Удалить per row", async () => {
    const p = page({ send: { ok: true, id: 7 }, delete: { ok: true } });
    expect([p.barBtn(/^Заметки/).textContent, p.barBtn(/^Заметки/).disabled]).toEqual(["Заметки (0)", true]);
    saveNote(p, "make it red");
    await until(() => p.notes()[0]?.sid);
    expect([p.barBtn(/^Заметки/).textContent, p.barBtn(/^Заметки/).disabled]).toEqual(["Заметки (1)", false]);
    p.barBtn(/^Заметки/).click();
    const list = p.shadow().querySelector(".nl");
    expect(list.textContent).toContain("make it red");
    [...list.querySelectorAll("button")].find((b) => b.textContent === "Удалить").click();
    await until(() => p.notes().length === 0);
    expect(p.shadow().querySelector(".nl")).toBeNull();
  });
});

describe("Tack: the bar, pause and ending", () => {
  it("is shown on a fresh page and in the pause state the page was left in", () => {
    const p = page({}, { on: { paused: true } });
    expect(p.bar().querySelector(".st").textContent).toBe("Пауза");
    expect(p.barBtn(/Продолжить/)).toBeTruthy();
    expect(p.types()).toEqual([]);
  });

  it("pause: asks the extension, lets clicks through, hides markers, closes the popup, keeps the bar", async () => {
    const p = page({ send: { ok: true, id: 7 }, pause: { ok: true } });
    saveNote(p, "make it red");
    await until(() => p.notes()[0]?.sid);
    p.window.__tack.open("#b");
    expect(p.pop()).not.toBeNull();
    p.barBtn(/^Пауза$/).click();
    await until(() => p.types().includes("pause"));
    expect(p.posted.at(-1)).toEqual({ type: "pause", payload: { paused: true } });
    expect(p.shadow().querySelector(".cat").style.pointerEvents).toBe("none");
    expect(p.marks()).toHaveLength(0);
    expect(p.shadow().querySelector(".hl")).toBeNull();
    expect(p.pop()).toBeNull();
    expect(p.bar().querySelector(".st").textContent).toBe("Пауза");
    p.barBtn(/^Продолжить$/).click();
    await until(() => p.types().filter((t) => t === "pause").length === 2);
    expect(p.posted.at(-1)).toEqual({ type: "pause", payload: { paused: false } });
    expect(p.shadow().querySelector(".cat").style.pointerEvents).toBe("auto");
    expect(p.marks()).toHaveLength(1);
  });

  it("on({paused}) on an already active Tack applies it without asking", async () => {
    const p = page();
    p.window.__tack.on({ paused: true });
    expect(p.bar().querySelector(".st").textContent).toBe("Пауза");
    await tick();
    expect(p.types()).toEqual([]);
  });

  it("Esc closes the popup first; with nothing open it ends markup", async () => {
    const p = page({ end: { ok: true } });
    p.window.__tack.open("#a");
    p.key("Escape");
    expect(p.pop()).toBeNull();
    expect(p.bar()).not.toBeNull();
    await tick();
    expect(p.types()).toEqual([]);
    p.key("Escape");
    await until(() => p.types().length === 1);
    expect(p.types()).toEqual(["end"]);
    expect(p.window.document.getElementById("tack-host")).toBeNull();
  });

  it("in pause Esc belongs to the page: nothing ends, nothing is asked", async () => {
    const p = page({ end: { ok: true } }, { on: { paused: true } });
    p.key("Escape");
    await tick();
    expect(p.types()).toEqual([]);
    expect(p.bar()).not.toBeNull();
  });

  it("typing in a page field is left alone by Esc while marking", async () => {
    const p = page({ end: { ok: true } });
    p.window.document.body.insertAdjacentHTML("beforeend", "<input id=f>");
    p.key("Escape", p.window.document.getElementById("f"));
    await tick();
    expect(p.types()).toEqual([]);
  });

  it("arrows and Enter typed in the popup stay in the field and do not pick another element", () => {
    const p = page();
    const doc = p.window.document;
    doc.getElementById("b").innerHTML = '<span id="c">World</span>';
    doc.elementsFromPoint = () => [doc.getElementById("c")];
    p.shadow().querySelector(".cat").dispatchEvent(new p.window.MouseEvent("mousemove", { clientX: 5, clientY: 5 }));
    p.window.__tack.open("#a");
    p.ta().value = "two\nlines";
    // the browser retargets a key typed inside the shadow root to the host
    const host = doc.getElementById("tack-host");
    const up = new p.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    host.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(false);
    p.key("Enter", host);
    expect(p.ta().value).toBe("two\nlines");
  });

  it("focus left on a bar button does not stop arrow picking", () => {
    const stored = [{ id: "x1", sid: 9, path: "/page", url: "http://localhost:5299/page", ts: 1, selector: "#a", note: "old", tag: "div" }];
    const p = page({}, { stored });
    const doc = p.window.document;
    doc.getElementById("b").innerHTML = '<span id="c">World</span>';
    doc.elementsFromPoint = () => [doc.getElementById("c")];
    p.shadow().querySelector(".cat").dispatchEvent(new p.window.MouseEvent("mousemove", { clientX: 5, clientY: 5 }));
    const b = p.barBtn(/^Заметки/);
    b.focus();
    expect(p.shadow().activeElement).toBe(b);
    const up = new p.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    doc.getElementById("tack-host").dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
  });

  it("the host hangs on <html>, so a swapped <body> does not take the bar with it", () => {
    const p = page();
    const host = p.window.document.getElementById("tack-host");
    expect(host.parentElement).toBe(p.window.document.documentElement);
    p.window.document.body.innerHTML = "<p>new body</p>";
    expect(p.window.document.getElementById("tack-host")).toBe(host);
  });

  describe("a page restored from the back/forward cache asks for the tab's state", () => {
    const show = (p, persisted) => {
      const ev = new p.window.Event("pageshow");
      ev.persisted = persisted;
      p.window.dispatchEvent(ev);
    };

    it("on:false takes the bar off", async () => {
      const p = page({ state: { ok: true, on: false } });
      show(p, true);
      await until(() => p.window.document.getElementById("tack-host") === null);
      expect(p.types()).toEqual(["state"]);
    });

    it("on:true applies the state as on() does", async () => {
      const p = page({ state: { ok: true, on: true, paused: true, since: 5 } });
      show(p, true);
      await until(() => p.bar().querySelector(".st").textContent === "Пауза");
    });

    it("a page that was not restored from the cache asks nothing; no answer leaves Tack as it is", async () => {
      const p = page({}, { maxTimeout: 20 });
      show(p, false);
      await tick();
      expect(p.types()).toEqual([]);
      show(p, true);
      await until(() => p.types().length === 1);
      await new Promise((r) => setTimeout(r, 60));
      expect(p.bar()).not.toBeNull();
    });
  });

  it("✕ ends markup: the bar is gone and the extension is told", async () => {
    const p = page({ end: { ok: true } });
    p.barBtn(/^✕$/).click();
    await until(() => p.types().length === 1);
    expect(p.types()).toEqual(["end"]);
    expect(p.window.document.getElementById("tack-host")).toBeNull();
  });

  it("off() removes the bar and asks nothing", async () => {
    const p = page();
    p.window.__tack.off();
    await tick();
    expect(p.window.document.getElementById("tack-host")).toBeNull();
    expect(p.types()).toEqual([]);
  });
});

describe("Tack: dictation in the comment tab", () => {
  async function dictating(answers) {
    const p = page({ "voice-start": { ok: true }, "voice-stop": "hold", ...answers });
    p.window.__tack.open("#a");
    p.ta().value = "ab cd";
    p.ta().setSelectionRange(2, 2);
    p.mic().click();
    await until(() => p.mic().textContent === "● Стоп");
    return p;
  }

  it("pushes replace only the dictated range at the caret; stop puts the final text in", async () => {
    const p = await dictating();
    expect(p.ta().readOnly).toBe(true);
    p.push({ said: "make" });
    expect(p.ta().value).toBe("ab make cd");
    p.push({ said: "make it bigger" });
    expect(p.ta().value).toBe("ab make it bigger cd");
    p.mic().click();
    await until(() => p.held["voice-stop"]);
    expect([p.mic().textContent, p.mic().disabled]).toEqual(["…", true]);
    p.held["voice-stop"]({ ok: true, text: "make it bigger, please" });
    await until(() => p.mic().textContent === "🎤");
    expect(p.ta().value).toBe("ab make it bigger, please cd");
    expect(p.ta().readOnly).toBe(false);
    expect(p.ta().selectionStart).toBe("ab make it bigger, please".length);
    expect(p.types()).toEqual(["voice-start", "voice-stop"]);
  });

  it("while the final text is awaited the words keep coming in; an error push then is left to the stop", async () => {
    const p = await dictating();
    p.push({ said: "make" });
    p.mic().click();
    await until(() => p.held["voice-stop"]);
    p.push({ said: "make it" });
    expect(p.ta().value).toBe("ab make it cd");
    p.push({ error: "late" });
    expect([p.mic().textContent, p.toast()]).toEqual(["…", ""]);
    p.held["voice-stop"]({ ok: true, text: "make it bigger" });
    await until(() => p.mic().textContent === "🎤");
    expect(p.ta().value).toBe("ab make it bigger cd");
  });

  it("a failed stop toasts and leaves the field editable with the words so far", async () => {
    const p = await dictating();
    p.push({ said: "make" });
    p.mic().click();
    await until(() => p.held["voice-stop"]);
    p.held["voice-stop"]({ ok: false, error: "HTTP 502" });
    await until(() => p.toast() === "Диктовка не удалась: HTTP 502");
    expect(p.ta().value).toBe("ab make cd");
    expect([p.ta().readOnly, p.mic().textContent, p.mic().disabled]).toEqual([false, "🎤", false]);
  });

  it("an error push ends the dictation the same way", async () => {
    const p = await dictating();
    p.push({ said: "make" });
    p.push({ error: "no speech service" });
    expect(p.toast()).toBe("Диктовка не удалась: no speech service");
    expect(p.ta().value).toBe("ab make cd");
    expect([p.ta().readOnly, p.mic().textContent]).toEqual([false, "🎤"]);
    p.push({ said: "late" });
    expect(p.ta().value).toBe("ab make cd");
  });

  it("Save during dictation stops it, waits for the final text and sends with it", async () => {
    const p = await dictating();
    p.save().click();
    await until(() => p.held["voice-stop"]);
    expect(p.pop()).not.toBeNull();
    expect(p.save().disabled).toBe(true);
    p.held["voice-stop"]({ ok: true, text: "make it bigger" });
    await until(() => p.sends().length === 1);
    expect(p.pop()).toBeNull();
    expect(p.notes().map((n) => n.note)).toEqual(["ab make it bigger cd"]);
    expect(p.sends()[0].md).toContain("> ab make it bigger cd");
  });

  it("closing the popup while dictating cancels it", async () => {
    const p = await dictating({ "voice-cancel": { ok: true } });
    p.close().click();
    await until(() => p.types().length === 2);
    expect(p.types()).toEqual(["voice-start", "voice-cancel"]);
  });

  it("a refused start shows why and leaves 🎤 usable", async () => {
    const p = page({ "voice-start": { ok: false, error: "Allow the microphone" } });
    p.window.__tack.open("#a");
    p.mic().click();
    expect(p.mic().disabled).toBe(true);
    await until(() => p.toast() === "Allow the microphone");
    expect([p.mic().textContent, p.mic().disabled, p.ta().readOnly]).toEqual(["🎤", false, false]);
  });

  it("a popup closed while the start is pending cancels the dictation once it starts", async () => {
    const p = page({ "voice-start": "hold", "voice-cancel": { ok: true } });
    p.window.__tack.open("#a");
    p.mic().click();
    await until(() => p.held["voice-start"]);
    p.close().click();
    expect(p.types()).toEqual(["voice-start"]);
    p.held["voice-start"]({ ok: true });
    await until(() => p.types().length === 2);
    expect(p.types()).toEqual(["voice-start", "voice-cancel"]);
  });
});
