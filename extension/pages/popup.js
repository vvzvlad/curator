// The toolbar popup. At the top, the agent access switch: one click turns the agent's
// access to this browser off (the service worker closes the /ext connection and detaches
// every debugger session) or back on. Below it, «📌 Разметить страницу» puts Tack on the
// active tab for page notes (§16 item 26). The script is external because the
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
  if (!res || !res.ok) throw new Error((res && res.error) || "the extension did not answer");
  return res.enabled;
}

export async function getActiveTab(chromeApi) {
  const tabs = await chromeApi.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0];
}

// «📌 Разметить страницу» (§16 item 26): the worker injects Tack into this tab; the popup
// closes so the page is what the human sees next. A refusal (a chrome:// tab cannot be
// scripted) stays on screen instead.
export async function activateTack(chromeApi, win) {
  const tab = await getActiveTab(chromeApi);
  const res = await chromeApi.runtime.sendMessage({ type: "tack_activate", tabId: tab && tab.id });
  if (!res || !res.ok) throw new Error((res && res.error) || "the extension did not answer");
  win.close();
}

// --- DOM wiring (browser only) ---------------------------------------------
export async function init(doc, chromeApi) {
  const status = doc.getElementById("status");
  const setStatus = (t) => {
    if (status) status.textContent = t;
  };

  const tackBtn = doc.getElementById("tack");
  if (tackBtn) {
    tackBtn.addEventListener("click", () =>
      activateTack(chromeApi, doc.defaultView).catch((e) =>
        setStatus("Cannot put Tack on this tab: " + (e && e.message)),
      ),
    );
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
      setStatus("Cannot switch the agent: " + (e && e.message));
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
  else setStatus("Cannot read the agent switch: " + ((res && res.error) || "the extension did not answer"));
}

// Auto-run in the extension page; never at import under vitest (node, no document).
if (typeof document !== "undefined" && document.getElementById("agent")) {
  init(document, chrome).catch((e) => console.error("[popup]", e));
}
