// Tack relay (§16 item 26). Injected by the service worker into the ISOLATED world of the
// top frame, next to the Tack fork in the page's MAIN world (vendor/tack/tack.js). Tack has
// no extension API there, so it posts its requests on window; this relay forwards Tack's
// own request types to the service worker and posts each answer back under the request id.
//
// The page shares that window, so only Tack's own types pass, each rebuilt into a fixed
// service-worker message: nothing the page posts can name another worker message (such as
// set_agent_enabled), and the worker serves this frame tack_* types only (tack-bridge.js).
//
// The way back is `window.postMessage({tackVoice: event})`: live dictation events the
// worker pushes to the tab, taken only from the extension itself (never from a page or
// another extension).
//
// Injected again on every page load of a marked tab and on every «Запустить разметку», so
// a second copy replaces the first copy's listeners instead of adding to them. A copy left
// behind by a reloaded extension has lost its runtime (`chrome.runtime.id` is gone); it
// unhooks itself and stays silent, so the live copy's answer is the one Tack gets.
//
// A recording the page started and has not stopped or cancelled is remembered
// (`window.__tackLive`, on the isolated world's window so a re-injected copy knows it
// too); when the page goes away with one running, the relay cancels it itself — Tack in a
// closing page gets no chance to — so the microphone does not stay on.
(function () {
  var TYPES = {
    send: "tack_send",
    delete: "tack_delete",
    pause: "tack_pause",
    state: "tack_page_state",
    end: "tack_end",
    "voice-start": "tack_voice_start",
    "voice-stop": "tack_voice_stop",
    "voice-cancel": "tack_voice_cancel",
  };

  function onMessage(e) {
    var d = e.data;
    if (e.source !== window || !d || typeof d.id !== "string") return;
    if (!Object.prototype.hasOwnProperty.call(TYPES, d.tack)) return;
    if (!chrome.runtime || !chrome.runtime.id) {
      window.removeEventListener("message", onMessage);
      return;
    }
    var msg = { type: TYPES[d.tack] };
    if (d.tack === "send") {
      var p = d.payload || {};
      msg.url = p.url;
      msg.title = p.title;
      msg.md = p.md;
      msg.count = p.count;
    } else if (d.tack === "delete") {
      msg.id = (d.payload || {}).id;
    } else if (d.tack === "pause") {
      msg.paused = (d.payload || {}).paused;
    }
    var reply = function (r) {
      window.postMessage({ tackReply: r, id: d.id }, "*");
    };
    if (d.tack === "voice-stop" || d.tack === "voice-cancel") window.__tackLive = false;
    chrome.runtime.sendMessage(msg).then(
      function (r) {
        if (d.tack === "voice-start" && r && r.ok) window.__tackLive = true;
        reply(r || { ok: false, error: "расширение не ответило" });
      },
      function (err) {
        reply({ ok: false, error: String((err && err.message) || err) });
      },
    );
  }

  function onPush(message, sender) {
    if (!message || !message.tackVoice) return;
    if (sender.tab || sender.id !== chrome.runtime.id) return;
    // A failure ends the dictation: nothing is left for a later pagehide to cancel.
    if (message.tackVoice.error) window.__tackLive = false;
    window.postMessage({ tackVoice: message.tackVoice }, "*");
  }

  function onPageHide() {
    if (!window.__tackLive || !chrome.runtime || !chrome.runtime.id) return;
    window.__tackLive = false;
    chrome.runtime.sendMessage({ type: "tack_voice_cancel" }).catch(function () {});
  }

  if (window.__tackRelay) window.removeEventListener("message", window.__tackRelay);
  if (window.__tackRelayHide) window.removeEventListener("pagehide", window.__tackRelayHide);
  if (window.__tackRelayPush) chrome.runtime.onMessage.removeListener(window.__tackRelayPush);
  window.__tackRelay = onMessage;
  window.__tackRelayHide = onPageHide;
  window.__tackRelayPush = onPush;
  window.addEventListener("message", onMessage);
  window.addEventListener("pagehide", onPageHide);
  chrome.runtime.onMessage.addListener(onPush);
})();
