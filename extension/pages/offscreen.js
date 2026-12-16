// Offscreen dictation recorder for Tack notes. The page being annotated may be plain http,
// where getUserMedia is not available at all; this hidden extension document has a secure
// origin of its own. The service worker creates it for `start` and closes it after `stop`;
// offscreen documents get only chrome.runtime, so all of it is messaging.
//
// The microphone goes through an AudioWorklet (voice-worklet.js) that resamples it to
// 16 kHz PCM16; the frames stream over a WebSocket to the service's `/api/voice`, and the
// words that come back are pushed to the worker as they change.
//
// It cannot show the microphone prompt: without a grant `start` answers
// `{ok:false, permission:true}` and the worker opens pages/mic.html to ask once.
//
// The factory is exported for unit tests; the listener is wired only in a document.

import { OFFSCREEN_TARGET, VOICE_EVENT_TARGET } from "../src/tack-bridge.js";
import { Transcript, VOICE_RATE } from "./voice-dsp.js";

// How long the context may take to resume and load the worklet once the microphone is open.
const AUDIO_START_BOUND_MS = 5000;
// How long a stop waits for the service's `done`.
const STOP_BOUND_MS = 30000;
const STOP_FRAME = '{"type":"stop"}';

// `p`, or an error named `reason` after `ms`.
function bounded(p, ms, reason) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function reasonOf(e) {
  if (e && e.name === "NotAllowedError") return "доступ к микрофону запрещён";
  return String((e && e.message) || e);
}

// One dictation, from `start` to the service's `done`. `onSaid(text)` gets the whole text
// each time it changes, after a stop too, while the recognizer catches up; `onFail(reason)`
// a failure before a stop. After a stop the failure is the stop's answer instead.
class Dictation {
  constructor(env, { url, secret }, onSaid, onFail) {
    this.env = env;
    this.url = url;
    this.secret = secret;
    this.onSaid = onSaid;
    this.onFail = onFail;
    this.transcript = new Transcript();
    this.said = "";
    // The frames the worklet gave before the socket opened, in order; sent on open, then dropped.
    this.audio = [];
    // The worklet has given its last frame: the socket gets the stop after the audio.
    this.flushed = false;
    this.open = false;
    this.over = false;
    this.stopping = false;
    this.stopAnswer = null;
    this.stopTimer = null;
  }

  // Opens the microphone and starts the capture. The context is made first but held
  // suspended until the microphone is open: a context running while the microphone wakes
  // makes the start slower. The socket opens last, so a failure of it is always after the
  // start's answer.
  async begin() {
    const { env } = this;
    try {
      const ctx = (this.ctx = new env.AudioContext());
      void Promise.resolve(ctx.suspend()).catch(() => {});
      const stream = (this.stream = await env.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      }));
      if (this.over) return this.aborted();
      // A browser may leave `resume` pending for good: bounded, so a start that hangs
      // does not hold the microphone.
      await bounded(
        Promise.all([ctx.resume(), ctx.audioWorklet.addModule(env.workletUrl)]),
        AUDIO_START_BOUND_MS,
        "звук не запустился",
      );
      if (this.over) return this.aborted();
      const node = (this.node = new env.AudioWorkletNode(ctx, "voice-capture", {
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { rate: VOICE_RATE },
      }));
      node.port.onmessage = (e) => this.frame(e.data);
      // The worklet is pulled only while it leads to the destination: through a muted
      // gain, so the microphone is not played back.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      (this.source = ctx.createMediaStreamSource(stream)).connect(node).connect(mute).connect(ctx.destination);
      this.connect();
      return { ok: true };
    } catch (e) {
      this.release();
      return { ok: false, error: reasonOf(e) };
    }
  }

  aborted() {
    this.release();
    return { ok: false, error: "диктовка прервана" };
  }

  connect() {
    const socket = (this.socket = new this.env.WebSocket(this.url));
    socket.binaryType = "arraybuffer";
    socket.onopen = () => this.opened(socket);
    socket.onmessage = (e) => this.heard(e.data);
    socket.onerror = socket.onclose = () => this.fail("соединение с сервисом curator оборвалось");
  }

  // The socket is open: the auth, then all the audio from the first frame, then the stop if
  // the speech has ended.
  opened(socket) {
    this.open = true;
    socket.send(JSON.stringify({ type: "auth", secret: this.secret, rate: VOICE_RATE }));
    for (const pcm of this.audio) socket.send(pcm);
    this.audio = [];
    if (this.flushed) socket.send(STOP_FRAME);
  }

  frame(data) {
    if (this.over) return;
    if (data === "flushed") {
      this.flushed = true;
      if (this.open) this.socket.send(STOP_FRAME);
    } else if (data instanceof ArrayBuffer) {
      if (this.open) this.socket.send(data);
      else this.audio.push(data);
    }
  }

  heard(data) {
    if (this.over || typeof data !== "string") return;
    let f;
    try {
      f = JSON.parse(data);
    } catch {
      return;
    }
    if ((f.type === "delta" || f.type === "completed") && typeof f.item === "string" && typeof f.text === "string") {
      if (f.type === "delta") this.transcript.delta(f.item, f.text);
      else this.transcript.completed(f.item, f.text);
      const text = this.transcript.text();
      if (text !== this.said) {
        this.said = text;
        this.onSaid(text);
      }
    } else if (f.type === "error") {
      this.fail(typeof f.message === "string" ? f.message : "сервис curator не распознал речь");
    } else if (f.type === "done") {
      if (!this.stopping) return this.fail("сервис закончил диктовку раньше времени");
      this.settle({ ok: true, text: this.said });
      this.release();
    }
  }

  // The speech has ended: what the worklet holds goes to the service, then the stop. The
  // promise is the stop's answer, given with the service's `done`.
  stop() {
    this.stopping = true;
    return new Promise((resolve) => {
      this.stopAnswer = resolve;
      this.stopTimer = setTimeout(() => {
        this.settle({ ok: false, error: "сервис curator не закончил диктовку" });
        this.release();
      }, STOP_BOUND_MS);
      // Nothing more reaches the worklet: what it holds is the last of the speech.
      this.stream.getTracks().forEach((t) => t.stop());
      this.source.disconnect();
      this.node.port.postMessage("flush");
    });
  }

  // A failure: a stop in flight gets it as its answer, otherwise the worker is told.
  fail(reason) {
    if (this.over) return;
    if (this.stopAnswer) this.settle({ ok: false, error: reason });
    else this.onFail(reason);
    this.release();
  }

  settle(answer) {
    const resolve = this.stopAnswer;
    this.stopAnswer = null;
    if (resolve) resolve(answer);
  }

  // Everything is let go; the socket's handlers first, so that it tells nothing more.
  release() {
    this.over = true;
    clearTimeout(this.stopTimer);
    this.settle({ ok: false, error: "диктовка прервана" });
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    }
    if (this.node) this.node.port.onmessage = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source?.disconnect();
    this.node?.disconnect();
    void Promise.resolve(this.ctx?.close()).catch(() => {});
  }
}

// env: {permissionState() -> 'granted'|'prompt'|'denied', getUserMedia, AudioContext,
//       AudioWorkletNode, WebSocket, workletUrl, sendMessage}
export function createVoice(env) {
  let live = null;

  function push(tabId, event) {
    // The worker may be gone by now; a push nobody receives rejects.
    void Promise.resolve(env.sendMessage({ target: VOICE_EVENT_TARGET, tabId, event })).catch(() => {});
  }

  async function start({ url, secret, tabId }) {
    // A dictation nobody stopped — its tab closed or reloaded, or Tack gave up waiting for
    // the start answer — belongs to no note: it is released.
    live?.release();
    live = null;
    if ((await env.permissionState()) !== "granted") return { ok: false, permission: true };
    const d = (live = new Dictation(
      env,
      { url, secret },
      (said) => push(tabId, { said }),
      (error) => {
        if (live === d) live = null;
        push(tabId, { error });
      },
    ));
    const answer = await d.begin();
    if (!answer.ok && live === d) live = null;
    return answer;
  }

  async function stop() {
    const d = live;
    if (!d) return { ok: false, error: "диктовка не идёт" };
    live = null;
    return d.stop();
  }

  function cancel() {
    live?.release();
    live = null;
    return { ok: true };
  }

  return { start, stop, cancel };
}

if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime) {
  const voice = createVoice({
    permissionState: async () => (await navigator.permissions.query({ name: "microphone" })).state,
    getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
    AudioContext,
    AudioWorkletNode,
    WebSocket,
    workletUrl: new URL("voice-worklet.js", import.meta.url),
    sendMessage: (m) => chrome.runtime.sendMessage(m),
  });
  const extensionBase = chrome.runtime.getURL("");
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Only the worker drives the recorder; a website frame's messages reach every
    // extension context, this one included.
    if (!msg || msg.target !== OFFSCREEN_TARGET || sender.tab) return false;
    if (!String(sender.url || "").startsWith(extensionBase)) return false;
    if (!Object.hasOwn(voice, msg.type)) return false;
    Promise.resolve(voice[msg.type](msg)).then(sendResponse, (e) =>
      sendResponse({ ok: false, error: String((e && e.message) || e) }),
    );
    return true; // async response
  });
}
