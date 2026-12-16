import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createVoice } from "../pages/offscreen.js";
import { VOICE_EVENT_TARGET } from "../src/tack-bridge.js";

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.close = vi.fn();
    FakeSocket.all.push(this);
  }
  send(d) {
    this.sent.push(d);
  }
  // What the service sends to the client.
  say(obj) {
    this.onmessage({ data: JSON.stringify(obj) });
  }
}

class FakeNode {
  constructor() {
    this.port = { postMessage: vi.fn(), onmessage: null };
    this.disconnect = vi.fn();
    FakeNode.last = this;
  }
  connect(n) {
    return n;
  }
}

function fakeEnv() {
  FakeSocket.all = [];
  const tracks = [{ stop: vi.fn() }];
  const ctx = {
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createGain: () => ({ gain: {}, connect: (n) => n }),
    createMediaStreamSource: () => ({ connect: (n) => n, disconnect: vi.fn() }),
    destination: {},
  };
  const env = {
    permissionState: vi.fn(async () => "granted"),
    getUserMedia: vi.fn(async () => ({ getTracks: () => tracks })),
    AudioContext: function () {
      return ctx;
    },
    AudioWorkletNode: FakeNode,
    WebSocket: FakeSocket,
    workletUrl: "voice-worklet.js",
    sendMessage: vi.fn(async () => {}),
  };
  return { env, ctx, tracks };
}

const START = { url: "wss://svc/api/voice", secret: "s3", tabId: 7 };
const pcm = (n) => new Uint8Array([n]).buffer;
const sock = () => FakeSocket.all.at(-1);

async function started(opts = {}) {
  const f = fakeEnv();
  const voice = createVoice(f.env);
  expect(await voice.start({ ...START, ...opts })).toEqual({ ok: true });
  return { ...f, voice };
}

describe("offscreen dictation (pages/offscreen.js)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends the auth first, then the frames captured before the socket opened, then the live ones", async () => {
    await started();
    FakeNode.last.port.onmessage({ data: pcm(1) });
    FakeNode.last.port.onmessage({ data: pcm(2) });
    expect(sock().url).toBe(START.url);
    expect(sock().binaryType).toBe("arraybuffer");
    sock().onopen();
    expect(sock().sent[0]).toBe('{"type":"auth","secret":"s3","rate":16000}');
    expect(sock().sent.slice(1)).toEqual([pcm(1), pcm(2)]);
    FakeNode.last.port.onmessage({ data: pcm(3) });
    expect(sock().sent.at(-1)).toEqual(pcm(3));
  });

  it("the buffer is dropped once the socket is open: a later socket open sends no frame twice", async () => {
    await started();
    FakeNode.last.port.onmessage({ data: pcm(1) });
    sock().onopen();
    sock().onopen();
    expect(sock().sent.filter((f) => typeof f !== "string")).toEqual([pcm(1)]);
  });

  it("pushes the whole text with the tab id each time it changes", async () => {
    const { env } = await started();
    sock().onopen();
    sock().say({ type: "delta", item: "a", text: "при" });
    sock().say({ type: "delta", item: "a", text: "вет" });
    sock().say({ type: "completed", item: "a", text: "привет" }); // same text: no push
    const events = env.sendMessage.mock.calls.map(([m]) => m);
    expect(events).toEqual([
      { target: VOICE_EVENT_TARGET, tabId: 7, event: { said: "при" } },
      { target: VOICE_EVENT_TARGET, tabId: 7, event: { said: "привет" } },
    ]);
  });

  it("stop flushes the worklet, sends the stop frame after the audio, and answers with the text on done", async () => {
    const { voice, tracks } = await started();
    sock().onopen();
    const answer = voice.stop();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(FakeNode.last.port.postMessage).toHaveBeenCalledWith("flush");
    FakeNode.last.port.onmessage({ data: pcm(9) });
    FakeNode.last.port.onmessage({ data: "flushed" });
    expect(sock().sent.slice(-2)).toEqual([pcm(9), '{"type":"stop"}']);
    const s = sock();
    s.say({ type: "completed", item: "a", text: "всё" });
    s.say({ type: "done" });
    expect(await answer).toEqual({ ok: true, text: "всё" });
    expect(s.close).toHaveBeenCalled();
  });

  it("words that come after the stop are still pushed while the service catches up", async () => {
    const { voice, env } = await started();
    sock().onopen();
    voice.stop();
    sock().say({ type: "delta", item: "a", text: "догоняет" });
    expect(env.sendMessage).toHaveBeenLastCalledWith({ target: VOICE_EVENT_TARGET, tabId: 7, event: { said: "догоняет" } });
  });

  it("a stop that flushed before the socket opened sends the stop right after the buffered audio", async () => {
    const { voice } = await started();
    const answer = voice.stop();
    FakeNode.last.port.onmessage({ data: pcm(5) });
    FakeNode.last.port.onmessage({ data: "flushed" });
    sock().onopen();
    expect(sock().sent.slice(1)).toEqual([pcm(5), '{"type":"stop"}']);
    sock().say({ type: "done" });
    expect(await answer).toEqual({ ok: true, text: "" });
  });

  it("an error frame before the stop is pushed and releases everything", async () => {
    const { env, ctx, tracks } = await started();
    const s = sock();
    s.onopen();
    s.say({ type: "error", message: "упало" });
    expect(env.sendMessage).toHaveBeenCalledWith({ target: VOICE_EVENT_TARGET, tabId: 7, event: { error: "упало" } });
    expect(s.close).toHaveBeenCalled();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
    expect(await createVoice(env).stop()).toEqual({ ok: false, error: "диктовка не идёт" });
  });

  it("a close or a done before the stop is a pushed error", async () => {
    const a = await started();
    sock().onclose();
    expect(a.env.sendMessage.mock.calls[0][0].event.error).toBeTruthy();
    const b = await started();
    sock().say({ type: "done" });
    expect(b.env.sendMessage.mock.calls[0][0].event).toEqual({ error: "сервис закончил диктовку раньше времени" });
  });

  it("a close after the stop without done is the stop's error, not a push", async () => {
    const { voice, env } = await started();
    sock().onopen();
    const answer = voice.stop();
    sock().onclose();
    const r = await answer;
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(env.sendMessage).not.toHaveBeenCalled();
  });

  it("gives up on a stop the service never finishes after 30 s", async () => {
    const { voice, ctx } = await started();
    sock().onopen();
    const answer = voice.stop();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await answer).toEqual({ ok: false, error: "сервис curator не закончил диктовку" });
    expect(ctx.close).toHaveBeenCalled();
  });

  it("cancel releases the tracks, the worklet, the context and the socket at once", async () => {
    const { voice, ctx, tracks } = await started();
    const s = sock();
    s.onopen();
    expect(voice.cancel()).toEqual({ ok: true });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(FakeNode.last.disconnect).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
    expect(s.close).toHaveBeenCalled();
  });

  it("without a grant it answers permission:true and never opens the microphone", async () => {
    const f = fakeEnv();
    f.env.permissionState = async () => "prompt";
    expect(await createVoice(f.env).start(START)).toEqual({ ok: false, permission: true });
    expect(f.env.getUserMedia).not.toHaveBeenCalled();
  });

  it("answers a denied microphone and a worklet that never starts", async () => {
    const f = fakeEnv();
    f.env.getUserMedia = async () => {
      throw Object.assign(new Error("x"), { name: "NotAllowedError" });
    };
    expect(await createVoice(f.env).start(START)).toEqual({ ok: false, error: "доступ к микрофону запрещён" });

    const g = fakeEnv();
    g.ctx.resume = () => new Promise(() => {});
    const pending = createVoice(g.env).start(START);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ ok: false, error: "звук не запустился" });
    expect(g.tracks[0].stop).toHaveBeenCalled();
  });

  it("a second start releases the first dictation", async () => {
    const { voice, ctx, tracks } = await started();
    const first = sock();
    expect(await voice.start(START)).toEqual({ ok: true });
    expect(first.close).toHaveBeenCalled();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
    expect(sock()).not.toBe(first);
  });
});
