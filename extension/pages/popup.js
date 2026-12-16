// The toolbar popup. At the top, the agent access switch: one click turns the agent's
// access to this browser off (the service worker closes the /ext connection and detaches
// every debugger session) or back on. Below it, «Запустить разметку» and «Закончить
// разметку» turn page-notes markup on and off for the active tab (§16 item 26); the one
// that makes no sense for the tab's state is disabled. The script is external because the
// extension_pages CSP forbids inline scripts.
//
// Pure functions are exported for unit tests; DOM wiring runs only in a document.

export function agentLabel(enabled) {
  return enabled ? "Агент: включён" : "Агент: выключен";
}

// The switch lives in the service worker, which applies it; the popup only shows it and
// asks for the flip. Resolves to the state the worker now holds.
export async function setAgent(chromeApi, enabled) {
  const res = await chromeApi.runtime.sendMessage({ type: "set_agent_enabled", enabled });
  if (!res || !res.ok) throw new Error((res && res.error) || "расширение не ответило");
  return res.enabled;
}

export async function getActiveTab(chromeApi) {
  const tabs = await chromeApi.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0];
}

// Is markup on for this tab? The worker keeps the state.
export async function tackIsOn(chromeApi, tab) {
  const res = await chromeApi.runtime.sendMessage({ type: "tack_state", tabId: tab && tab.id });
  if (!res || typeof res.on !== "boolean") {
    throw new Error((res && res.error) || "расширение не ответило");
  }
  return res.on;
}

// «Запустить разметку» / «Закончить разметку»: the worker injects Tack into this tab (or
// takes it off); the popup closes so the page is what the human sees next. A refusal (a
// chrome:// tab cannot be scripted) stays on screen instead.
export async function tackCommand(chromeApi, win, type) {
  const tab = await getActiveTab(chromeApi);
  const res = await chromeApi.runtime.sendMessage({ type, tabId: tab && tab.id });
  if (!res || !res.ok) throw new Error((res && res.error) || "расширение не ответило");
  win.close();
}

// --- DOM wiring (browser only) ---------------------------------------------
export async function init(doc, chromeApi) {
  const status = doc.getElementById("status");
  const setStatus = (t) => {
    if (status) status.textContent = t;
  };

  const startBtn = doc.getElementById("tack-start");
  const endBtn = doc.getElementById("tack-end");
  if (startBtn && endBtn) {
    startBtn.addEventListener("click", () =>
      tackCommand(chromeApi, doc.defaultView, "tack_start").catch((e) =>
        setStatus("Не удалось запустить разметку на этой вкладке: " + (e && e.message)),
      ),
    );
    endBtn.addEventListener("click", () =>
      tackCommand(chromeApi, doc.defaultView, "tack_end").catch((e) =>
        setStatus("Не удалось закончить разметку: " + (e && e.message)),
      ),
    );
    // Both stay in place; until the worker has said whether markup is on, neither works.
    const showTack = (on) => {
      startBtn.disabled = on;
      endBtn.disabled = !on;
    };
    getActiveTab(chromeApi)
      .then((tab) => tackIsOn(chromeApi, tab))
      .then(showTack)
      .catch((e) => {
        showTack(false);
        setStatus("Не удалось узнать, включена ли разметка: " + (e && e.message));
      });
  }

  const agentBtn = doc.getElementById("agent");
  if (!agentBtn) return;
  let agentOn = null;
  const showAgent = (enabled) => {
    agentOn = enabled;
    agentBtn.textContent = agentLabel(enabled);
    agentBtn.className = enabled ? "ui-button" : "ui-button is-off";
    agentBtn.disabled = false;
  };
  agentBtn.addEventListener("click", async () => {
    if (agentOn === null) return;
    agentBtn.disabled = true;
    try {
      showAgent(await setAgent(chromeApi, !agentOn));
    } catch (e) {
      agentBtn.disabled = false;
      setStatus("Не удалось переключить агента: " + (e && e.message));
    }
  });
  // The button stays disabled until the worker has said which way the switch stands.
  let res = null;
  try {
    res = await chromeApi.runtime.sendMessage({ type: "get_agent_enabled" });
  } catch {
    res = null;
  }
  if (res && typeof res.enabled === "boolean") showAgent(res.enabled);
  else setStatus("Не удалось узнать положение выключателя агента: " + ((res && res.error) || "расширение не ответило"));
}

// Auto-run in the extension page; never at import under vitest (node, no document).
if (typeof document !== "undefined" && document.getElementById("agent")) {
  init(document, chrome).catch((e) => console.error("[popup]", e));
}
