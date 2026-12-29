import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { SpeechEdgeDetector } from "./desktop-speech-detector.ts";
import {
  DesktopSpeechEdges,
  monitorDesktopSpeech,
  type DesktopSpeechEdge,
} from "./desktop-speech.ts";

const RATE = 48_000;
type Signal = (seconds: number) => number;

/** Repeatable noise in -1..1, so a threshold never passes by luck. */
function noise(): Signal {
  let state = 1;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return (state / 2_147_483_647) * 2 - 1;
  };
}

const hiss = noise();
const room: Signal = () => hiss(0) * 0.001;
/** A voiced buzz shaped into four syllables a second. */
const voice: Signal = (t) => {
  let buzz = 0;
  for (let harmonic = 1; harmonic <= 12; harmonic += 1)
    buzz += Math.sin(2 * Math.PI * 130 * harmonic * t) / harmonic;
  return buzz * 0.08 * Math.abs(Math.sin(2 * Math.PI * 2 * t));
};
const steady: Signal = (t) => Math.sin(2 * Math.PI * 200 * t) * 0.1;
const mix =
  (...signals: Signal[]): Signal =>
  (t) =>
    signals.reduce((sum, signal) => sum + signal(t), 0);

/** Play the parts back to back through 128-sample blocks, the size an AudioWorklet gets. */
function detect(...parts: Array<[seconds: number, signal: Signal]>) {
  const detector = new SpeechEdgeDetector(RATE);
  const edges: Array<{ phase: string; at: number }> = [];
  let offset = 0;
  for (const [seconds, signal] of parts) {
    const end = offset + Math.round(seconds * RATE);
    for (; offset < end; offset += 128) {
      const block = Float32Array.from({ length: 128 }, (_, i) => signal((offset + i) / RATE));
      detector.push(block, (phase) => edges.push({ phase, at: offset / RATE }));
    }
  }
  return edges;
}

describe("speech detection", () => {
  test("reports one start and one end for an utterance, promptly", () => {
    const edges = detect([1, room], [2, mix(room, voice)], [1, room]);
    expect(edges.map((edge) => edge.phase)).toEqual(["start", "end"]);
    expect(edges[0]!.at - 1).toBeLessThan(0.2);
    expect(edges[1]!.at - 3).toBeGreaterThan(0.15);
    expect(edges[1]!.at - 3).toBeLessThan(0.4);
  });

  test("hears a word that opens on a hiss, such as Stop, from the hiss", () => {
    const breath = noise();
    let last = 0;
    // The difference of two neighbours keeps the hiss high, where an S lives.
    const s: Signal = (t) => {
      const value = breath(t);
      const high = value - last;
      last = value;
      return high * 0.02;
    };
    const edges = detect([1, room], [0.16, mix(room, s)], [0.5, mix(room, voice)], [1, room]);
    expect(edges.map((edge) => edge.phase)).toEqual(["start", "end"]);
    expect(edges[0]!.at - 1).toBeLessThan(0.1);
  });

  test("holds within 70 ms of a voice", () => {
    const edges = detect([1, room], [0.5, mix(room, steady)], [1, room]);
    expect(edges[0]!.at - 1).toBeLessThan(0.07);
  });

  test("holds through a short pause and separates two utterances", () => {
    const speech = mix(room, voice);
    expect(detect([1, room], [1, speech], [0.15, room], [1, speech], [1, room])).toHaveLength(2);
    expect(detect([1, room], [1, speech], [0.8, room], [1, speech], [1, room])).toHaveLength(4);
  });

  test("hears speech that follows digital silence", () => {
    const edges = detect([1, () => 0], [1, voice], [1, () => 0]);
    expect(edges.map((edge) => edge.phase)).toEqual(["start", "end"]);
  });

  const fanNoise = noise();
  const fan: Signal = () => fanNoise(0) * 0.03;
  const clickNoise = noise();
  for (const [name, signal] of [
    ["a quiet room", room],
    ["a steady fan", fan],
    ["mains hum", (t: number) => Math.sin(2 * Math.PI * 60 * t) * 0.03],
    ["typing", (t: number) => (t % 0.12 < 0.015 ? clickNoise(0) * 0.4 : 0)],
    ["knocks", (t: number) => (t % 0.4 < 0.04 ? clickNoise(0) * 0.2 : 0)],
    ["broken samples", () => Number.NaN],
  ] as Array<[string, Signal]>)
    test(`stays silent for ${name}`, () => expect(detect([6, signal])).toEqual([]));

  test("hears speech over a fan", () => {
    const edges = detect([2, fan], [2, mix(fan, voice, voice)], [1, fan]);
    expect(edges.map((edge) => edge.phase)).toEqual(["start", "end"]);
  });

  test("a fan switched on during the call stops counting as speech", () => {
    const edges = detect([1, room], [8, fan]);
    expect(edges.map((edge) => edge.phase)).toEqual(["start", "end"]);
    expect(edges[1]!.at - 1).toBeLessThan(4);
  });
});

function fencedEdges(send?: (edge: DesktopSpeechEdge) => Promise<{ sent: boolean }>) {
  const sent: DesktopSpeechEdge[] = [];
  const state: { identity: { sessionId: string; connectionEpoch: number } | undefined } = {
    identity: { sessionId: "call", connectionEpoch: 1 },
  };
  const edges = new DesktopSpeechEdges({
    identity: () => state.identity,
    send: (edge) => {
      sent.push(edge);
      return send?.(edge) ?? Promise.resolve({ sent: true });
    },
  });
  return { edges, sent, state };
}

describe("speech edges on the control connection", () => {
  test("sends exactly the agreed fields, once per transition", () => {
    const { edges, sent, state } = fencedEdges();
    state.identity = { sessionId: "call", connectionEpoch: 1, livePersona: "private" } as never;
    for (const phase of ["end", "start", "start", "noise", "end", "end"]) edges.accept(phase);
    const edge = { type: "client.desktop-speech", sessionId: "call", connectionEpoch: 1 };
    expect(sent).toEqual([
      { ...edge, phase: "start" },
      { ...edge, phase: "end" },
    ] as DesktopSpeechEdge[]);
  });

  test("a spoken stop goes out while earlier sends are still pending", () => {
    const { edges, sent } = fencedEdges(() => new Promise(() => {}));
    for (const phase of ["start", "end", "start"]) edges.accept(phase);
    expect(sent.map((edge) => edge.phase)).toEqual(["start", "end", "start"]);
  });

  test("never ends speech on a connection that did not carry its start", () => {
    const { edges, sent, state } = fencedEdges();
    edges.accept("start");
    state.identity = { sessionId: "call", connectionEpoch: 2 };
    edges.accept("end");
    expect(sent).toHaveLength(1);
    edges.accept("start");
    expect(sent[1]).toMatchObject({ phase: "start", connectionEpoch: 2 });
  });

  test("sends nothing without a connection, and no end for a start that was lost", async () => {
    const offline = fencedEdges();
    offline.state.identity = undefined;
    offline.edges.accept("start");
    offline.state.identity = { sessionId: "call", connectionEpoch: 1 };
    offline.edges.accept("end");
    expect(offline.sent).toEqual([]);

    for (const send of [
      async () => ({ sent: false }),
      async () => Promise.reject(new Error("bridge is gone")),
    ]) {
      const refused = fencedEdges(send);
      refused.edges.accept("start");
      await Bun.sleep(0);
      refused.edges.accept("end");
      expect(refused.sent).toHaveLength(1);
    }
  });

  test("sends nothing after the call ends", () => {
    const { edges, sent } = fencedEdges();
    edges.accept("start");
    edges.close();
    edges.accept("end");
    edges.accept("start");
    expect(sent).toHaveLength(1);
  });
});

function graph(addModule: () => Promise<void>) {
  const nodes: FakeNode[] = [];
  class FakeNode extends EventTarget {
    connected = false;
    port = Object.assign(new EventTarget(), { start() {}, closed: false, close() {} });
    constructor() {
      super();
      this.port.close = () => {
        this.port.closed = true;
      };
      nodes.push(this);
    }
    connect() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
    }
  }
  globalThis.AudioWorkletNode = FakeNode as never;
  const taps = new Set<unknown>();
  const source = {
    context: { currentTime: 9, audioWorklet: { addModule } },
    connect: (node: unknown) => taps.add(node),
    disconnect: (node: unknown) => taps.delete(node),
  } as unknown as AudioNode;
  const sent: string[] = [];
  const reports: unknown[] = [];
  const monitor = monitorDesktopSpeech(source, {} as AudioNode, "worklet.js", {
    identity: () => ({ sessionId: "call", connectionEpoch: 1 }),
    report: async (report) => reports.push(report),
    send: async (edge) => {
      sent.push(edge.phase);
      return { sent: true };
    },
  });
  const say = (phase: string) =>
    nodes[0]!.port.dispatchEvent(
      new MessageEvent("message", { data: { phase, lagMs: 60, audioTime: 7 } }),
    );
  return { monitor, nodes, taps, sent, say, reports };
}

describe("speech monitor", () => {
  const original = globalThis.AudioWorkletNode;
  afterEach(() => {
    globalThis.AudioWorkletNode = original;
  });

  test("taps the open source and releases only its own tap", async () => {
    const { monitor, nodes, taps, sent, say } = graph(async () => {});
    await monitor.ready;
    expect(taps.size).toBe(1);
    say("start");
    monitor.close();
    monitor.close();
    say("end");
    expect(sent).toEqual(["start"]);
    expect(taps.size).toBe(0);
    expect(nodes[0]).toMatchObject({ connected: false, port: { closed: true } });
  });

  test("reports the audio clock time even when the renderer is two seconds behind", async () => {
    const { monitor, reports, sent, say } = graph(async () => {});
    await monitor.ready;
    const clock = spyOn(Date, "now").mockReturnValue(10_000);
    try {
      say("start");
      say("speaking");
      monitor.close();
      say("end");
    } finally {
      clock.mockRestore();
    }
    expect(sent).toEqual(["start"]);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      type: "client.owner-speech",
      sessionId: "call",
      connectionEpoch: 1,
      phase: "start",
      atMs: 7940,
      detectedAtMs: 8000,
    });
  });

  test("a call that ends while the detector loads never starts it", async () => {
    const loading = Promise.withResolvers<void>();
    const { monitor, nodes, taps } = graph(() => loading.promise);
    monitor.close();
    loading.resolve();
    await monitor.ready;
    expect(nodes).toHaveLength(0);
    expect(taps.size).toBe(0);
  });

  test("a detector crash or load failure disarms it", async () => {
    const crashed = graph(async () => {});
    await crashed.monitor.ready;
    crashed.nodes[0]!.dispatchEvent(new Event("processorerror"));
    crashed.say("start");
    expect(crashed.sent).toEqual([]);
    expect(crashed.taps.size).toBe(0);

    const missing = graph(() => Promise.reject(new Error("not found")));
    await expect(missing.monitor.ready).rejects.toThrow("not found");
  });
});

test("the bundled worklet reports edges and liveness only while samples arrive", async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "desktop-speech-worklet.ts")],
    target: "browser",
  });
  const code = await build.outputs[0]!.text();
  expect(code).not.toMatch(/^\s*(import|export)\b/m);

  const posted: unknown[] = [];
  const registered = new Map<string, new () => { process(inputs: Float32Array[][]): boolean }>();
  class Processor {
    port = { postMessage: (message: unknown) => posted.push(message) };
  }
  // Stands in for the audio thread's global scope.
  const scope = {
    currentFrame: 0,
    sampleRate: RATE,
    AudioWorkletProcessor: Processor,
    registerProcessor: (name: string, processor: never) => registered.set(name, processor),
  };
  runInNewContext(code, scope);
  const processor = new (registered.get("overseer-desktop-speech")!)();
  for (let offset = 0; offset < RATE * 4; offset += 128) {
    scope.currentFrame = offset;
    const block = Float32Array.from({ length: 128 }, (_, i) => voice((offset + i) / RATE));
    // The microphone goes away after two seconds: the input then has no channels.
    expect(processor.process(offset < RATE * 2 ? [[block]] : [[]])).toBe(true);
  }
  expect(posted).toMatchObject([
    { phase: "quiet", lagMs: 0 },
    { phase: "start", lagMs: 60 },
    { phase: "speaking", lagMs: 0 },
    { phase: "end", lagMs: 300 },
  ]);
});
