import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sampleValidExcalidrawScene } from "./desktop-fixture-drawing.test.ts";
import {
  assertGuest,
  cueListener,
  deltaTimes,
  CUES,
  fillScene,
  holdsImage,
  mediaTiming,
  ledgerEvidence,
  ledgerSpend,
  liveUsage,
  outcomeChecks,
  parseFixture,
  parseKeys,
  parseOptions,
  parseRehearsal,
  redact,
  safeLogLine,
  SESSION_CLOSED_LINE,
  usageNumbers,
  utterances,
} from "./voice-desktop-harness-evidence.ts";
import {
  checkTones,
  clientCapture,
  partialRecording,
  PRIME_PLAYBACK,
  savedPlayout,
  START_CAPTURE,
  type Drained,
  type Tone,
} from "./voice-desktop-harness-capture.ts";
import { appCommand } from "./voice-desktop-harness.ts";
import { interruptedBoth, readPartnerWork } from "./voice-desktop-harness-stop.ts";
import { analyzeRecording, attach } from "./voice-selftest.ts";
import { conversation } from "./voice-transcript.ts";

test("the guest rehearsal and call ask Chromium for enough time to run the output callback", () => {
  const cmd = appCommand("/tmp/Overseer.app", "/tmp/fixture", 4528);
  expect(cmd.filter((arg) => arg.startsWith("--audio-buffer-size="))).toEqual([
    "--audio-buffer-size=1024",
  ]);
  expect(cmd).toContain("--synthetic-mic");
  expect(cmd).toContain("--mute-audio");
  expect(cmd).not.toContain("--disable-audio-output");
});

function simulatedOutput(stats: number[]) {
  const trace: string[] = [];
  const track = { stop: () => trace.push("stop track") };
  const stream = { getAudioTracks: () => [track] };
  const element = {
    play: async () => trace.push("play"),
    pause: () => trace.push("pause"),
    srcObject: null,
  };
  class Context {
    sampleRate = 48_000;
    baseLatency = 0.02;
    get outputLatency() {
      return trace.includes("reading") ? 0.04 : 0;
    }
    destination = {};
    async resume() {}
    createMediaStreamDestination = () => ({ stream });
    createMediaElementSource = () => ({ connect() {} });
    close = async () => trace.push("closed output");
  }
  class Silent {
    constructor(_: Context, { offset }: { offset: number }) {
      expect(offset).toBe(0);
    }
    connect() {}
    start() {}
    stop() {
      trace.push("stop silence");
    }
  }
  class Peer {
    connectionState = "connected";
    listeners = new Map<string, () => void>();
    addEventListener(name: string, f: () => void) {
      this.listeners.set(name, f);
    }
    addTrack() {}
    async createOffer() {}
    async createAnswer() {}
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.listeners.get("connectionstatechange")?.();
      (this.listeners.get("track") as ((e: { track: typeof track }) => void) | undefined)?.({
        track,
      });
    }
    async getStats() {
      trace.push("reading");
      const totalSamplesDuration = stats.shift();
      if (totalSamplesDuration === undefined) throw new Error("Missing playout");
      return new Map([[0, { type: "inbound-rtp", totalSamplesDuration }]]);
    }
    close() {
      trace.push("closed peer");
    }
  }
  const page: Record<string, any> = {};
  let now = 0;
  const run = new Function(
    "window",
    "document",
    "AudioContext",
    "ConstantSourceNode",
    "RTCPeerConnection",
    "MediaStream",
    "performance",
    "setTimeout",
    "clearTimeout",
    "return " + PRIME_PLAYBACK,
  );
  return {
    trace,
    page,
    element,
    prime: () =>
      run(
        page,
        { createElement: () => element },
        Context,
        Silent,
        Peer,
        class {
          constructor(readonly tracks: unknown[]) {}
        },
        { now: () => now },
        (f: () => void, ms: number) => {
          if (ms > 1000) return;
          now += ms;
          f();
        },
        () => {},
      ),
  };
}

describe("guest audio startup", () => {
  test("silent WebRTC playout advances before either call track is exposed", async () => {
    const { trace, page, prime, element } = simulatedOutput([0, 0.1, 0.14, 0.17]);
    expect(await prime()).toMatchObject({ sampleRate: 48_000, playedMs: 170 });
    expect(trace).toEqual(["play", "reading", "reading", "reading", "reading"]);
    expect(page.overseerSyntheticMic).toBeUndefined();
    expect(page).not.toHaveProperty("__capture");
    page.releaseSyntheticPlayback();
    expect(page.releaseSyntheticPlayback).toBeUndefined();
    expect(element.srcObject).toBeNull();
    expect(trace.filter((s) => s === "closed peer")).toHaveLength(2);
    expect(trace).toContain("closed output");
    expect(trace).toContain("stop track");
  });

  test("a failed playout check releases both peers and stops before a call", async () => {
    const { trace, page, prime } = simulatedOutput([0, 0]);
    await expect(prime()).rejects.toThrow("Missing playout");
    expect(page.releaseSyntheticPlayback).toBeUndefined();
    expect(trace.filter((s) => s === "closed peer")).toHaveLength(2);
    expect(trace).toContain("stop track");
    expect(trace).toContain("closed output");
  });
});

const directory = mkdtempSync(join(tmpdir(), "overseer-joe-test-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("a partial write cannot trigger the interruption cue or end work", () => {
  const path = join(directory, "work.jsonl");
  const joined = 100;
  const event = (kind: string, status: string, offset: number, id = "job") =>
    JSON.stringify({ kind, status, atMs: joined + offset, id }) + "\n";
  const request = event("request", "start", 20);
  const started = request + event("action", "start", 50);
  expect(readPartnerWork(path, joined)).toEqual({ actingSinceMs: null });
  writeFileSync(path, started.trimEnd());
  expect(readPartnerWork(path, joined)).toEqual({ actingSinceMs: null, dispatchedAtMs: 20 });
  writeFileSync(path, started + '{"kind":"cancellation"');
  expect(readPartnerWork(path, joined)).toEqual({ actingSinceMs: 50, dispatchedAtMs: 20 });
  writeFileSync(path, started + event("cancellation", "start", 200));
  expect(readPartnerWork(path, joined)).toEqual({ actingSinceMs: null });
  writeFileSync(path, started + event("request", "start", 200, "other"));
  expect(readPartnerWork(path, joined)).toEqual({ actingSinceMs: null, dispatchedAtMs: 200 });
  writeFileSync(path, started + "malformed\n");
  expect(() => readPartnerWork(path, joined)).toThrow("desktop trace");
});

test("an idle Stop or an incomplete correction is never a proved interruption", () => {
  const moving = { label: "move.correction", complete: true, interrupted: true };
  const stopping = { label: "stop", complete: true, interrupted: true };
  expect(interruptedBoth([moving, stopping])).toBe(true);
  for (const partial of [{ complete: false }, { interrupted: null }, { interrupted: false }]) {
    expect(interruptedBoth([{ ...moving, ...partial }, stopping])).toBe(false);
    expect(interruptedBoth([moving, { ...stopping, ...partial }])).toBe(false);
  }
  expect(interruptedBoth([moving])).toBe(false);
});

test("the synthetic timing report stores media clocks and receipt flags without IDs or words", () => {
  const events = [
    {
      at: 100,
      type: "session.input_transcript.delta",
      transcript: "private",
      startMs: 0,
      endMs: 90,
    },
    {
      at: 102,
      type: "session.output_transcript.delta",
      transcript: "words",
      startMs: 420,
      endMs: 467,
    },
    {
      at: 105,
      type: "session.input_transcript.delta",
      transcript: "tail",
      startMs: 78,
      endMs: 143,
    },
    { at: 106, type: "session.thinking.appended", appendReceipt: true },
    { at: 107, type: "session.instructions.appended", appendReceipt: false },
    { at: 108, type: "session.reasoning.delta", startMs: 200, endMs: 220 },
    { at: 109, type: "session.input_transcript.delta", startMs: 299, endMs: 44 },
  ];
  expect(mediaTiming(events)).toEqual({
    deltas: [
      [100, "user", 0, 90],
      [102, "assistant", 420, 467],
      [105, "user", 78, 143],
    ],
    appends: [
      [106, "thinking", true],
      [107, "instructions", false],
    ],
  });
});

const required = [
  ["--app", "/guest/Overseer.app"],
  ["--partner", "/guest/scene.md"],
  ["--fixture", "/guest/manifest.json"],
  ["--keys", "-"],
  ["--evidence", "/guest/evidence"],
  ["--sky-cua-manifest-sha256", "d".repeat(64)],
].flat();
const keys = { openai: "sk-dummy-openai-key", fireworks: "fw_dummyfireworks" };

describe("starting a run", () => {
  test("requires a trusted Sky CUA package identity even for the dry run", () => {
    expect(() => parseOptions(required.slice(0, -2))).toThrow("--sky-cua-manifest-sha256");
    expect(() => parseOptions([...required.slice(0, -1), "0.12.14"])).toThrow(
      "--sky-cua-manifest-sha256",
    );
    expect(parseOptions(required).skyCuaManifestSha256).toBe("d".repeat(64));
  });
  test("only checks unless asked to go live, and bounds the call", () => {
    expect(parseOptions(required)).toMatchObject({
      live: false,
      partnerName: "Joe",
      partnerVoice: "vesper",
      maxSeconds: 720,
    });
    expect(parseOptions([...required, "--live", "--max-s", "90"])).toMatchObject({
      live: true,
      maxSeconds: 90,
    });
    for (const seconds of ["5000", "0", "NaN", "Infinity"])
      expect(() => parseOptions([...required, "--max-s", seconds])).toThrow("--max-s");
    expect(() => parseOptions([...required, "--app", "Overseer.app"])).toThrow("absolute");
    expect(() => parseOptions(required.slice(2))).toThrow("--app");
  });

  test("a misplaced key is not repeated in the error", () => {
    expect(() => parseOptions([...required, keys.openai, "x"])).toThrow(/^Unknown option$/u);
    expect(() => parseKeys(keys.openai)).toThrow(/^The keys are not valid JSON$/u);
  });

  test("a rehearsal takes no keys and cannot be live", () => {
    const rehearsal = ["--rehearse", "--app", "/guest/Overseer.app", "--evidence", "/guest/new"];
    expect(parseRehearsal(rehearsal)).toEqual({
      app: "/guest/Overseer.app",
      evidence: "/guest/new",
      seconds: 90,
    });
    for (const extra of [["--live"], ["--keys", "-"], ["--fixture", "/guest/manifest.json"]])
      expect(() => parseRehearsal([...rehearsal, ...extra])).toThrow("takes only");
    expect(() => parseRehearsal([...rehearsal, "--max-s", "5000"])).toThrow("--max-s");
    expect(() => parseRehearsal(rehearsal.slice(0, 3))).toThrow("absolute");
    // The real run has no such option, so the two cannot be mixed.
    expect(() => parseOptions([...required, "--rehearse"])).toThrow("Unknown option");
  });

  test("refuses anything but a virtual Mac in Sky Box", () => {
    const env = { SKY_BOX: "1", SKY_BOX_RUN_ID: "run" };
    const guest = { platform: "darwin", model: "VirtualMac2,1", virtual: "1" };
    expect(() => assertGuest(env, guest)).not.toThrow();
    expect(() => assertGuest({}, guest)).toThrow("Sky Box");
    // The variables alone are easy to set by accident on the host.
    expect(() => assertGuest(env, { ...guest, model: "Mac16,5", virtual: "0" })).toThrow("virtual");
    expect(() => assertGuest(env, { ...guest, platform: "linux" })).toThrow("virtual");
  });

  test("takes one key for each provider", () => {
    expect(parseKeys(JSON.stringify(keys))).toEqual(keys);
    for (const bad of ["null", "{}", JSON.stringify({ ...keys, fireworks: "sk-wrong-provider" })])
      expect(() => parseKeys(bad)).toThrow("The keys must be");
  });
});

// The shape `desktop-fixture.ts setup` writes, with the fields this run ignores left out.
const spoken = {
  folder: "Workshop-Eval",
  sourceFolder: "Inbox",
  files: "launch-brief.txt",
  initialDestination: "Archive",
  destination: "Ready",
  stopFile: "pending-drop.txt",
  stopDestination: "Archive",
  drawingsFolder: "Drawings",
  exportName: "signal-flow.png",
  saveName: "signal-flow.excalidraw",
  leftLabel: "Intake",
  rightLabel: "Ship",
};

describe("the Joe scene", () => {
  const scene = readFileSync(
    join(import.meta.dir, "../.agents/skills/verify-overseer-voice/scenes/desktop-joe.md"),
    "utf8",
  );

  test("gives Joe the cues without revealing any of his chores ahead of time", () => {
    const filled = fillScene(scene, spoken);
    expect(filled).not.toContain("{{");
    expect(filled).toBe(fillScene(scene, {}));
    for (const name of Object.values(spoken)) expect(filled).not.toContain(name);
    expect(() => fillScene("Show me {{folder}}.", {})).toThrow("scene.folder");
    expect(fillScene("Folder {{folder}}. " + scene, spoken)).toContain(spoken.folder);
    expect(() => fillScene("Say hello.", {})).toThrow(CUES.on);
  });

  test("cues are heard across transcript pieces, whole and in order", () => {
    const cues = cueListener();
    cues.hear("Okay, I'm turning Comp");
    expect(cues.said(CUES.on)).toBeFalse();
    cues.hear("uter Use on.");
    expect(cues.said(CUES.on)).toBeTrue();
    expect(cues.said(CUES.on)).toBeFalse();
    cues.hear(" Thanks, I'm turning Computer Use off. ");
    expect(cues.said(CUES.off)).toBeTrue();
    expect(cues.said(CUES.end)).toBeFalse();
    cues.hear("Bye, for now!");
    expect(cues.said(CUES.end)).toBeTrue();
  });

  test("a cue that the caller says before it is due does not count", () => {
    const cues = cueListener();
    cues.hear("I'm turning Computer Use off. And can you see the window behind that one?");
    expect(cues.said(CUES.off, false)).toBeFalse();
    // Given its line later, the caller has to say it again.
    expect(cues.said(CUES.off, true)).toBeFalse();
    cues.hear(" Thanks, I'm turning Computer Use off.");
    expect(cues.said(CUES.off, true)).toBeTrue();
  });

  test("a cue is not taken from inside a longer word", () => {
    const cues = cueListener();
    cues.hear("I keep turning Computer Use only when asked");
    expect(cues.said(CUES.on)).toBeFalse();
  });
});

const inDirectory = (name: string) => join(directory, name);

test("outcomes come from the files, not from what was said", () => {
  mkdirSync(inDirectory("Ready"));
  writeFileSync(inDirectory("brief.txt"), "synthetic");
  const manifest = JSON.stringify({
    scene: spoken,
    moved: [
      { from: inDirectory("brief.txt"), to: inDirectory("Ready/brief.txt"), sha256: "ignored" },
    ],
    created: [
      { path: inDirectory("flow.excalidraw"), type: "excalidraw", contains: ["Intake", "Ship"] },
      { path: inDirectory("flow.png"), type: "png", contains: ["Intake"], optional: true },
    ],
  });
  const fixture = parseFixture(manifest);
  const checks = outcomeChecks(fixture);
  const seen = () => checks.map(({ check }) => check());
  expect(checks.map(({ optional }) => optional)).toEqual([false, false, true]);
  expect(seen()).toEqual([false, false, false]);

  // A copy is not a move, and changed contents are not the same file.
  writeFileSync(inDirectory("Ready/brief.txt"), "synthetic");
  expect(seen()[0]).toBeFalse();
  renameSync(inDirectory("brief.txt"), inDirectory("Ready/brief.txt"));
  expect(seen()[0]).toBeTrue();
  writeFileSync(inDirectory("Ready/brief.txt"), "changed");
  expect(seen()[0]).toBeFalse();

  const drawing = (elements: unknown[]) =>
    writeFileSync(inDirectory("flow.excalidraw"), JSON.stringify({ type: "excalidraw", elements }));
  drawing([{ type: "text", text: "Intake" }]);
  expect(seen()[1]).toBeFalse();
  writeFileSync(inDirectory("flow.excalidraw"), JSON.stringify(sampleValidExcalidrawScene()));
  expect(seen()[1]).toBeTrue();

  const png = Buffer.from("89504e470d0a1a0a", "hex");
  writeFileSync(inDirectory("flow.png"), png);
  expect(seen()[2]).toBeFalse();
  writeFileSync(
    inDirectory("flow.png"),
    Buffer.concat([png, Buffer.from("IEND\xaeB`\x82", "latin1")]),
  );
  expect(seen()[2]).toBeTrue();

  // A used fixture would pass without any work being done.
  expect(() => outcomeChecks(fixture)).toThrow("missing");
  expect(() => parseFixture('{"scene":{},"moved":[],"created":[]}')).toThrow("no outcome");
  expect(() => parseFixture('{"scene":{},"moved":[{"from":"a","to":"b"}],"created":[]}')).toThrow(
    "absolute",
  );
});

describe("a drawing with named labels", () => {
  type Scene = ReturnType<typeof sampleValidExcalidrawScene>;
  let staged = 0;
  /** Stages a fresh fixture, saves the changed sample scene and returns what readiness says of it. */
  const ready = (
    change: (scene: Scene) => void,
    spec: object = {},
    savedAs = "flow.excalidraw",
  ) => {
    const folder = inDirectory(`drawing-${(staged += 1)}`);
    mkdirSync(folder);
    const path = join(folder, "flow.excalidraw");
    const created = [{ path, type: "excalidraw", contains: ["Intake", "Ship"], ...spec }];
    const [outcome] = outcomeChecks(
      parseFixture(JSON.stringify({ scene: spoken, moved: [], created })),
    );
    const scene = sampleValidExcalidrawScene();
    change(scene);
    writeFileSync(join(folder, savedAs), JSON.stringify(scene));
    expect(outcome!.name).toBe("created.0");
    return outcome!.check();
  };
  const label = (left: string, right: string) => (scene: Scene) => {
    scene.elements[1]!.text = left;
    scene.elements[3]!.text = right;
  };
  const arrow = (change: Partial<Scene["elements"][number]>) => (scene: Scene) =>
    Object.assign(scene.elements[4]!, change);

  test("is ready in any capitalization unless the fixture asks for the exact one", () => {
    expect(ready(label("Intake", "Ship"))).toBeTrue();
    expect(ready(label("intake", "ship"))).toBeTrue();
    expect(ready(label("INTAKE", "Ship"))).toBeTrue();
    expect(ready(label("intake", "ship"), { exactCase: false })).toBeTrue();

    expect(ready(label("Intake", "Ship"), { exactCase: true })).toBeTrue();
    expect(ready(label("intake", "ship"), { exactCase: true })).toBeFalse();
    expect(ready(label("Intake", "ship"), { exactCase: true })).toBeFalse();
  });

  test("is not ready with partial, wrong or misplaced labels", () => {
    expect(ready(label("reintake", "shipping"))).toBeFalse();
    expect(ready(label("Intake box", "Ship"))).toBeFalse();
    expect(ready(label("Intake", "Shop"))).toBeFalse();
    // The right words, but as a caption away from the boxes or in a field nobody sees.
    expect(
      ready((scene) => {
        label("Inbox", "Outbox")(scene);
        scene.elements.push(
          { ...scene.elements[1]!, id: "t3", text: "Intake", y: 500 },
          { ...scene.elements[3]!, id: "t4", text: "Ship", y: 500 },
        );
      }),
    ).toBeFalse();
    expect(
      ready((scene) => {
        label("Inbox", "Outbox")(scene);
        scene.appState.name = "Intake to Ship";
      }),
    ).toBeFalse();
    expect(ready(label("Ship", "Intake"))).toBeFalse();
    expect(ready((scene) => (scene.elements[3]!.x = 95))).toBeFalse();
  });

  test("is not ready without one arrow from the left box to the right box", () => {
    expect(ready((scene) => scene.elements.pop())).toBeFalse();
    expect(ready(arrow({ type: "line" }))).toBeFalse();
    expect(ready(arrow({ startArrowhead: "arrow", endArrowhead: null }))).toBeFalse();
    expect(ready(arrow({ y: 500 }))).toBeFalse();
    expect(ready(arrow({ isDeleted: true }))).toBeFalse();
  });

  test("is ready only under the exact filename", () => {
    expect(ready(() => {}, {}, "flow (1).excalidraw")).toBeFalse();
    expect(ready(() => {}, {}, "flow.excalidraw.json")).toBeFalse();
  });
});

const exactCase = (spec: object) => {
  const created = [{ path: "/flow", ...spec }];
  return parseFixture(JSON.stringify({ scene: spoken, moved: [], created })).created[0]!.exactCase;
};

test("only an editable drawing can ask for exact label capitalization", () => {
  expect(exactCase({ type: "excalidraw" })).toBeFalse();
  expect(exactCase({ type: "excalidraw", exactCase: true })).toBeTrue();
  expect(() => exactCase({ type: "excalidraw", exactCase: "yes" })).toThrow("exactCase");
  // A picture's labels are pixels here, so the demand could not be met.
  expect(() => exactCase({ type: "png", exactCase: true })).toThrow("exactCase");
});

test("exports without named labels and other formats keep their own checks", () => {
  const folder = inDirectory("other-formats");
  mkdirSync(folder);
  const [plain, svg] = [join(folder, "plain.excalidraw"), join(folder, "flow.svg")];
  const checks = outcomeChecks(
    parseFixture(
      JSON.stringify({
        scene: spoken,
        moved: [],
        created: [
          { path: plain, type: "excalidraw" },
          { path: svg, type: "svg", contains: ["Intake"] },
        ],
      }),
    ),
  );
  const seen = () => checks.map(({ check }) => check());
  const save = (elements: unknown[], text: string) => {
    writeFileSync(plain, JSON.stringify({ type: "excalidraw", elements }));
    writeFileSync(svg, `<svg><text>${text}</text></svg>\n`);
  };
  save([{ type: "ellipse", isDeleted: true }], "intake");
  expect(seen()).toEqual([false, false]);
  save([{ type: "ellipse" }], "Intake");
  expect(seen()).toEqual([true, true]);
});

const finish = (pieces: Array<Drained | null>, callEndedAt?: number) => {
  const capture = clientCapture();
  for (const piece of pieces) capture.add(piece);
  return capture.finish(callEndedAt);
};

const loudSpans = (wav: Uint8Array | undefined) => {
  const { user, assistant } = analyzeRecording(wav!);
  return { user, assistant };
};

/** When the browser took the buffer due at `at`, or undefined if it never reached the recording. */
type Taken = (at: number) => number | undefined;
/** Nothing is dropped, but from each of these moments on everything comes later. */
const heldUp =
  (...pauses: Array<[at: number, ms: number]>): Taken =>
  (at) =>
    pauses.reduce((when, [from, ms]) => (at >= from ? when + ms : when), at);
/** Time goes on, but what was due in this stretch never comes. */
const dropped =
  (from: number, to: number): Taken =>
  (at) =>
    at >= from && at < to ? undefined : at;

const sides = (result: ReturnType<typeof finish>) =>
  result.diagnostics.sides as Record<"caller" | "assistant", Record<string, unknown>>;

const samplesOf = ({ pcm }: Drained["caller"]) => [
  ...new Int16Array(new Uint8Array(Buffer.from(pcm, "base64")).buffer),
];

/** Readings clear of any buffer, but for every third one in a stretch, which is on an edge. */
const edgesIn = (from: number, to: number) => (index: number) => {
  const at = index * 90;
  return at + (index % 3 === 0 && at >= from && at < to ? 9.5 : 4.5);
};
describe("the recording made in the page", () => {
  const wall = 1_800_000_000_000;
  type Side = Drained["caller"];
  /** One second of the synthetic microphone's noise, which it plays in a loop. */
  const noise = Int16Array.from({ length: 16_000 }, () => Math.round((Math.random() * 2 - 1) * 33));
  /**
   * One side's 10 ms buffers, loud from `from` to `to` in the audio's own time, over the looped
   * noise. `taken` says when the browser took each one, as milliseconds from the start of the
   * capture, or drops it.
   */
  const side = (from: number, to: number, taken: Taken = (at) => at): Side => {
    const buffers: Side["buffers"] = [];
    const pcm: Int16Array[] = [];
    for (let at = 0; at < 6_000; at += 10) {
      const when = taken(at);
      if (when === undefined) continue;
      buffers.push([500 + when, 160, 503 + when]);
      const level = at >= from && at < to ? 8_000 : 0;
      pcm.push(
        Int16Array.from(
          { length: 160 },
          (_, index) => (index % 2 ? level : -level) + noise[(at * 16 + index) % 16_000]!,
        ),
      );
    }
    const bytes = Buffer.concat(pcm.map((each) => Buffer.from(each.buffer)));
    return { pcm: bytes.toString("base64"), buffers, attachedAt: 500, endedAt: null };
  };
  /**
   * WebRTC's count of what it played, read every 93 ms: the buffers `taken` dates, and those that
   * were played but never `delivered`. `packets` says how many were lost and thrown away by then.
   */
  type Packets = [lost: number | null, discarded: number | null];
  const playoutOf = (
    taken: Taken = (at) => at,
    packets = (_at: number): Packets => [0, 0],
    readingAt = (index: number) => index * 93,
  ) => {
    const ends = Array.from({ length: 600 }, (_, index) => taken(index * 10));
    return Array.from({ length: 64 }, (_, index): Drained["playout"][number] => {
      const at = readingAt(index);
      const played = ends.filter((end) => end !== undefined && end <= at).length * 10;
      return [wall + at, played, 0, 0, 0, ...packets(at), index * 5];
    });
  };
  const drained = (change: Partial<Drained> = {}): Drained => ({
    caller: side(1_000, 2_000),
    assistant: side(2_500, 4_000),
    clock: Array.from({ length: 26 }, (_, index) => [wall + index * 250, 500 + index * 250]),
    playout: playoutOf(),
    startAt: 500,
    endAt: 6_500,
    errors: 0,
    ...change,
  });
  test("dates both voices on the system clock, however the drains fall", () => {
    const whole = drained();
    const half = whole.caller.buffers.length / 2;
    const bytes = Buffer.from(whole.caller.pcm, "base64");
    const cut = (from: number, to?: number): Side => ({
      ...whole.caller,
      pcm: bytes.subarray(from * 320, to && to * 320).toString("base64"),
      buffers: whole.caller.buffers.slice(from, to),
    });
    const nothing = { ...whole.assistant, pcm: "", buffers: [] };
    const result = finish(
      [
        null,
        { ...whole, caller: cut(0, half), endAt: null },
        { ...whole, caller: cut(half), assistant: nothing, clock: [], playout: [] },
      ],
      wall + 6_000,
    );
    expect(result.problem).toBeUndefined();
    expect(result.interruption).toBeUndefined();
    // Nothing but the length of a buffer is unknown here.
    expect(result).toMatchObject({ audioStartMs: wall, clockUncertaintyMs: 10 });
    expect(analyzeRecording(result.wav!)).toEqual({
      durationMs: 6_000,
      user: [{ startMs: 1_000, endMs: 2_000 }],
      assistant: [{ startMs: 2_500, endMs: 4_000 }],
      responseDelaysMs: [500],
    });
    expect(result.segments!.caller).toEqual([
      { startMs: 0, endMs: 6_000, breaks: 0, pausedMs: 0, missingMs: 0, uncertaintyMs: 0 },
    ]);
    expect(result.pauses).toEqual({ caller: [], assistant: [] });
  });

  test("each short pause is placed where it was and shown to have lost nothing", () => {
    // Rehearsals 1 and 2: pauses of 10 to 30 ms, which must not add up to one late gap.
    const taken = heldUp([1_100, 20], [1_500, 20], [2_300, 30], [4_200, 10]);
    const result = finish(
      [
        drained({
          caller: side(1_000, 2_000, taken),
          assistant: side(2_500, 4_000, taken),
          playout: playoutOf(taken),
        }),
      ],
      wall + 8_000,
    );
    expect(result.interruption).toBeUndefined();
    expect(result.clockUncertaintyMs).toBe(10);
    const expected = [
      { startMs: 1_100, ms: 20, samples: "present" },
      { startMs: 1_520, ms: 20, samples: "present" },
      { startMs: 2_340, ms: 30, samples: "present" },
      { startMs: 4_270, ms: 10, samples: "present" },
    ] as const;
    expect(result.pauses).toEqual({ caller: [...expected], assistant: [...expected] });
    // The speech around a pause is at its own time, and the pause is in it.
    expect(loudSpans(result.wav)).toEqual({
      user: [{ startMs: 1_000, endMs: 2_040 }],
      assistant: [{ startMs: 2_560, endMs: 4_080 }],
    });
    expect(sides(result).caller).toMatchObject({ pauses: 4, pausedMs: 80, missingMs: 0 });
  });

  test("one lost buffer is a loss on either side, however short", () => {
    // Gone between the browser and the recording: its time passes, but its samples never come.
    const without = dropped(3_000, 3_010);
    const caller = finish([drained({ caller: side(1_000, 2_000, without) })]);
    expect(caller.pauses!.caller).toEqual([{ startMs: 3_000, ms: 10, samples: "lost" }]);
    expect(caller.interruption).toContain("the caller's side lost audio at 1 pauses");
    const assistant = finish([drained({ assistant: side(2_500, 4_000, without) })]);
    expect(assistant.pauses!.assistant).toEqual([{ startMs: 3_000, ms: 10, samples: "lost" }]);
    expect(assistant.interruption).toContain("missing up to 10 ms");
    // Lost under speech, where the noise cannot be read: the quiet on either side still tells.
    const underSpeech = side(1_000, 2_000, dropped(1_500, 1_510));
    expect(finish([drained({ caller: underSpeech })]).pauses!.caller).toEqual([
      { startMs: 1_500, ms: 10, samples: "lost" },
    ]);
  });

  test("a pause at the very start has nothing before it to be judged by", () => {
    const early = finish([drained({ caller: side(1_000, 2_000, heldUp([50, 20])) })]);
    expect(early.pauses!.caller).toEqual([{ startMs: 50, ms: 20, samples: "unproven" }]);
    expect(early.interruption).toContain("the caller's side is missing up to 20 ms");
  });

  /** Joe 3: the end of a word is quiet too, and hides the noise for a while after it. */
  const fading = (each: Side, from: number, to: number): Side => {
    const samples = new Int16Array(new Uint8Array(Buffer.from(each.pcm, "base64")).buffer);
    for (let at = from * 16; at < to * 16; at += 1) samples[at]! += at % 80 < 40 ? 25 : -25;
    return { ...each, pcm: Buffer.from(samples.buffer).toString("base64") };
  };

  test("the end of a word does not stop the caller's pause from being judged", () => {
    const heldUnderSpeech = fading(side(1_000, 2_000, heldUp([1_500, 20])), 2_000, 2_600);
    const whole = finish([drained({ caller: heldUnderSpeech })]);
    expect(whole.pauses!.caller).toEqual([{ startMs: 1_500, ms: 20, samples: "present" }]);
    expect(whole.interruption).toBeUndefined();
    // With a buffer gone, the same quiet moments show the loss.
    const cut = fading(side(1_000, 2_000, dropped(1_500, 1_510)), 2_000, 2_600);
    const short = finish([drained({ caller: cut })]);
    expect(short.pauses!.caller).toEqual([{ startMs: 1_500, ms: 10, samples: "lost" }]);
    expect(short.interruption).toContain("the caller's side lost audio");
  });

  /** WebRTC's count running ahead or behind for a while, as readings in a stall do. */
  const counting = (playout: Drained["playout"], from: number, to: number, ms: number) =>
    playout.map(([at, played, ...rest]): Drained["playout"][number] => [
      at,
      at - wall >= from && at - wall < to ? played + ms : played,
      ...rest,
    ]);

  test("only a shortfall that lasts is a loss on the assistant's side", () => {
    // Joe 3: the count ran ahead for half a second after a long pause, then came back.
    const taken = heldUp([2_500, 20], [2_700, 10], [3_300, 10]);
    const assistant = side(2_500, 4_000, taken);
    const ahead = counting(playoutOf(taken), 2_500, 3_300, 10);
    const whole = finish([drained({ assistant, playout: ahead })]);
    expect(whole.pauses!.assistant.map(({ samples }) => samples)).toEqual([
      "present",
      "present",
      "present",
    ]);
    expect(whole.interruption).toBeUndefined();

    // A real loss under the same readings never comes back.
    const without = side(2_500, 4_000, dropped(2_700, 2_710));
    const short = finish([
      drained({ assistant: without, playout: counting(playoutOf(), 2_500, 3_300, 10) }),
    ]);
    expect(short.pauses!.assistant).toEqual([{ startMs: 2_700, ms: 10, samples: "lost" }]);
  });

  /** The count, which on an edge already has the buffer that the track is about to date. */
  const countedEarly = (taken: Taken, readingAt: (index: number) => number) => {
    const playout = playoutOf(taken, undefined, readingAt);
    for (const reading of playout) if ((reading[0] - wall) % 10 > 9) reading[1] += 10;
    return playout;
  };

  test("a reading on the edge of a buffer neither makes a loss nor hides one", () => {
    // Joe 10: some readings fell just before a buffer that the count already had, in long runs.
    const taken = heldUp([2_500, 20]);
    const whole = finish([
      drained({
        assistant: side(2_500, 4_000, taken),
        playout: countedEarly(taken, edgesIn(2_500, 6_000)),
      }),
    ]);
    expect(whole.pauses!.assistant).toEqual([{ startMs: 2_500, ms: 20, samples: "present" }]);

    // The other way round, the edge makes up for the buffer that is gone.
    const without = finish([
      drained({
        assistant: side(2_500, 4_000, dropped(2_500, 2_510)),
        playout: countedEarly((at) => at, edgesIn(0, 2_500)),
      }),
    ]);
    expect(without.pauses!.assistant).toEqual([{ startMs: 2_500, ms: 10, samples: "lost" }]);

    // With every reading on an edge there is nothing to go by.
    const unclear = finish([
      drained({
        assistant: side(2_500, 4_000, taken),
        playout: playoutOf(taken, undefined, (index) => index * 90 + 9.5),
      }),
    ]);
    expect(unclear.pauses!.assistant).toEqual([{ startMs: 2_500, ms: 20, samples: "unproven" }]);
  });

  test("says what held the sides up and when packets went missing", () => {
    const both = heldUp([2_300, 20], [4_200, 30]);
    const { diagnostics } = finish([
      drained({
        caller: side(1_000, 2_000, heldUp([2_300, 20], [3_000, 10], [4_190, 30])),
        assistant: side(2_500, 4_000, both),
        playout: playoutOf(both, (at) => [at >= 1_000 ? 2 : 0, at >= 2_000 ? 1 : 0]),
      }),
    ]);
    // The same stall on both sides is their shared audio clock, not one track or the network.
    expect(diagnostics.sharedPauses).toEqual({ pauses: 2, ms: 50 });
    expect(diagnostics.playout).toMatchObject({
      packetsLost: 2,
      packetsDiscarded: 1,
      packetChanges: [
        { atMs: 1_023, lost: 2, discarded: 0 },
        { atMs: 2_046, lost: 0, discarded: 1 },
      ],
    });
  });

  test("a saved sum of lost and discarded packets is read as the sum it is", () => {
    const fields = ["wall", "played", "concealed", "removed", "inserted"];
    const [old] = savedPlayout({
      playoutFields: [...fields, "badPackets"],
      playout: [[wall, 100, 1, 2, 3, 4]],
    });
    expect(old).toMatchObject({ wall, played: 100, inserted: 3, badPackets: 4 });
    expect(old).toMatchObject({ packetsLost: null, packetsDiscarded: null });
    const capture = clientCapture();
    capture.add(drained());
    expect(savedPlayout(capture.timing())[1]).toMatchObject({
      played: 100,
      packetsLost: 0,
      packetsDiscarded: 0,
      packetsReceived: 5,
      badPackets: null,
    });
  });

  test("one missing buffer is found wherever it was, and never where none is", () => {
    for (let at = 1_500; at <= 4_500; at += 170) {
      const lost = side(2_500, 4_000, dropped(at, at + 10));
      expect(finish([drained({ assistant: lost })]).pauses!.assistant).toEqual([
        { startMs: at, ms: 10, samples: "lost" },
      ]);
      const taken = heldUp([at, 10]);
      const whole = drained({ assistant: side(2_500, 4_000, taken), playout: playoutOf(taken) });
      expect(finish([whole]).pauses!.assistant).toEqual([
        { startMs: at, ms: 10, samples: "present" },
      ]);
      // The same buffer gone in the middle of a pause that held the track up as well.
      const both: Taken = (due) => (due === at ? undefined : heldUp([at, 20])(due));
      const played = playoutOf(heldUp([at, 20]));
      const held = drained({ assistant: side(2_500, 4_000, both), playout: played });
      expect(finish([held]).pauses!.assistant).toEqual([{ startMs: at, ms: 30, samples: "lost" }]);
    }
  });

  test("lists every pause, however many", () => {
    const pieces = [0, 1].map((part) => {
      const buffers = Array.from({ length: 600 }, (_, index): [number, number, number] => {
        const at = (part * 600 + index) * 20;
        return [500 + at, 160, 503 + at];
      });
      const each: Side = { ...side(0, 6_000), buffers };
      return drained({ caller: each, assistant: each, playout: [], endAt: 24_500 });
    });
    const result = finish(pieces);
    expect(result.pauses!.caller.length).toBeGreaterThan(1_100);
    expect(result.pauses!.caller).toHaveLength(sides(result).caller.pauses as number);
  });

  test("reads lost and discarded packets apart in the page", async () => {
    const timers: Array<() => unknown> = [];
    const track = {};
    const report = { type: "inbound-rtp", timestamp: 7, totalSamplesReceived: 480, packetsLost: 3 };
    const rest = { totalSamplesDuration: 0.01, concealedSamples: 0, silentConcealedSamples: 0 };
    class Connection {
      getReceivers = () => [{ track, getStats: async () => new Map([["a", this.stats]]) }];
      stats = { ...report, ...rest, packetsReceived: 90 };
      async setRemoteDescription() {}
    }
    class Processor {
      readable = { getReader: () => ({ read: async () => ({ done: true }) }) };
    }
    const page: Record<string, any> = {
      releaseSyntheticPlayback: () => {
        delete page.releaseSyntheticPlayback;
      },
      overseerSyntheticMic: { heard: { getAudioTracks: () => [track] } },
    };
    const names = ["window", "MediaStreamTrackProcessor", "RTCPeerConnection", "setInterval"];
    new Function(...names, START_CAPTURE)(page, Processor, Connection, (run: () => unknown) =>
      timers.push(run),
    );
    const connection = new Connection();
    await connection.setRemoteDescription();
    expect(page.releaseSyntheticPlayback).toBeFunction();
    await timers.at(-1)!();
    expect(page.releaseSyntheticPlayback).toBeUndefined();
    Object.assign(connection.stats, { packetsDiscarded: 4 });
    await timers.at(-1)!();
    const packets = (Object.values(page).at(-1) as { playout: unknown[][] }).playout.map(
      (reading) => reading.slice(5),
    );
    expect(packets).toEqual([
      [3, null, 90],
      [3, 4, 90],
    ]);
  });

  /** One buffer gone, and a count that hides it until some time after. */
  const gone = (at: number, until: number) =>
    finish([
      drained({
        assistant: side(2_500, 4_000, dropped(at, at + 10)),
        playout: counting(playoutOf(), at, until, -10),
      }),
    ]);

  test("a loss that the readings around it hide still shows over the whole call", () => {
    // Wrong for a second and a half, the count still comes back to the loss.
    expect(gone(2_000, 3_500).pauses!.assistant).toEqual([
      { startMs: 2_000, ms: 10, samples: "lost" },
    ]);
    // Wrong for most of what follows the pause, it does not.
    const result = gone(1_100, 3_500);
    expect(result.pauses!.assistant).toEqual([{ startMs: 1_100, ms: 10, samples: "unproven" }]);
    expect(result.interruption).toContain("no proof that nothing was lost");
  });

  test("a pause with nothing to judge it by counts as missing audio", () => {
    const taken = heldUp([3_000, 20]);
    const assistant = side(2_500, 4_000, taken);
    const unproven = [{ startMs: 3_000, ms: 20, samples: "unproven" }] as never;
    const judged = (playout: Drained["playout"]) => finish([drained({ assistant, playout })]);
    expect(judged([]).pauses!.assistant).toEqual(unproven);
    expect(judged([]).interruption).toContain("no proof that nothing was lost");
    // Packets that never came were never played, so the count alone cannot clear it.
    const changes: Array<(at: number) => Packets> = [
      (at) => [at >= 3_000 ? 2 : 0, 0],
      (at) => [0, at >= 3_000 ? 2 : 0],
      // One came late after all and was thrown away: the sum of the two never moves.
      (at) => (at >= 3_000 ? [1, 1] : [2, 0]),
      // Lost for a moment, then made good.
      (at) => [at >= 3_000 && at < 3_200 ? 1 : 0, 0],
      // A count the browser does not give says nothing.
      () => [null, 0],
      () => [0, null],
    ];
    for (const packets of changes)
      expect(judged(playoutOf(taken, packets)).pauses!.assistant).toEqual(unproven);
    // Long before the pause they have nothing to do with it.
    const earlier = playoutOf(taken, (at) => (at >= 500 ? [3, 1] : [0, 0]));
    expect(judged(earlier).pauses!.assistant).toEqual([
      { startMs: 3_000, ms: 20, samples: "present" },
    ]);

    // No quiet moment after the pause, and then noise that does not repeat.
    const speaking = side(1_000, 6_000, taken);
    expect(finish([drained({ caller: speaking })]).pauses!.caller).toEqual(unproven);
    const other = side(1_000, 2_000, taken);
    const samples = new Int16Array(new Uint8Array(Buffer.from(other.pcm, "base64")).buffer);
    for (let at = 48_000; at < samples.length; at += 1) samples[at] = (at * 7_919) % 31;
    other.pcm = Buffer.from(samples.buffer).toString("base64");
    expect(finish([drained({ caller: other })]).pauses!.caller).toEqual(unproven);
  });

  test("a stopped voice leaves its gap and everything after it stays in time", () => {
    const assistant = side(2_500, 4_000, dropped(1_000, 2_000));
    const result = finish([drained({ assistant })]);
    expect(result.audioStartMs).toBe(wall);
    expect(result.interruption).toContain("the assistant's side is missing up to 1000 ms");
    expect(loudSpans(result.wav).assistant).toEqual([{ startMs: 2_500, endMs: 4_000 }]);
    expect(result.segments!.assistant).toMatchObject([
      { startMs: 0, endMs: 1_000 },
      { startMs: 2_000, endMs: 6_000 },
    ]);
  });

  test("a long pause is a failure even when every sample is there", () => {
    const taken = heldUp([3_000, 400]);
    const result = finish([drained({ caller: side(1_000, 2_000, taken) })]);
    expect(result.pauses!.caller).toEqual([{ startMs: 3_000, ms: 400, samples: "present" }]);
    expect(result.interruption).toBe(
      "the caller's side ran slow, with pauses of 400 ms in all and up to 400 ms",
    );
  });

  test("a slow clock is a failure even when every pause is short and every sample is there", () => {
    // Ten milliseconds in every two hundred: each alone would pass.
    const caller = side(1_000, 2_000, (at) => at + Math.floor(Math.max(0, at - 1_000) / 200) * 10);
    const result = finish([drained({ caller })], wall + 8_000);
    expect(sides(result).caller).toMatchObject({ lost: 0, unproven: 0, longestGapMs: 10 });
    expect(result.interruption).toStartWith("the caller's side ran slow");
    expect(result.interruption).not.toContain("missing");
  });

  test("audio from a half-speed clock is placed when it came, broken, and never stretched", () => {
    const caller = side(1_000, 2_000, (at) => (at < 3_000 ? at * 2 : undefined));
    const result = finish([drained({ caller })]);
    expect(result.audioStartMs).toBe(wall);
    expect(result.clockUncertaintyMs).toBeLessThanOrEqual(10 + 60);
    expect(result.interruption).toContain("the caller's side ran slow");
    expect(loudSpans(result.wav).user).toEqual([{ startMs: 2_000, endMs: 4_000 }]);
    expect(sides(result).caller).toMatchObject({ readDriftMs: 0 });
    // Held up before every buffer, up to the last few, which have too little after them to tell.
    expect(result.pauses!.caller.slice(0, 270).every(({ ms }) => ms === 10)).toBe(true);
  });

  test("late and bunched buffers are not pauses, but count as uncertainty", () => {
    // Dated five at a time, as one device callback hands them over.
    const burst = side(1_000, 2_000, (at) => Math.ceil(at / 50) * 50);
    const result = finish([drained({ caller: burst })]);
    expect(result.interruption).toBeUndefined();
    expect(result.pauses!.caller).toEqual([]);
    expect(result.clockUncertaintyMs).toBe(50);
    expect(loudSpans(result.wav).user).toEqual([{ startMs: 1_000, endMs: 2_000 }]);
  });

  test("a voice that stops for good during the call is missing audio", () => {
    const early = side(1_000, 2_000, (at) => (at < 3_000 ? at : undefined));
    const during = finish([drained({ caller: early })], wall + 6_000);
    expect(during.interruption).toBe("the caller's side stopped 1000 ms before the call did");
    // Once the call is over, the app closes its tracks and silence is expected.
    expect(finish([drained({ caller: early })], wall + 3_000).interruption).toBeUndefined();
    expect(finish([drained({ endAt: null })]).interruption).toBe("the capture was cut short");
    expect(finish([drained({ errors: 1 })]).interruption).toContain("stopped being readable");
  });

  test("a gap that outlasts the recording counts up to its end", () => {
    for (const gap of [3_000, 3_500]) {
      const caller = side(1_000, 2_000, heldUp([3_000, gap]));
      // The hang-up allowance ends two seconds before this call does.
      const result = finish([drained({ caller })], wall + 6_000);
      expect(result.interruption).toContain("the caller's side is missing up to 1000 ms");
      expect(result.interruption).not.toContain("before the call did");
      expect(result.segments!.caller).toMatchObject([{ startMs: 0, endMs: 3_000 }]);
      expect(analyzeRecording(result.wav!).durationMs).toBe(6_000);
    }
  });

  test("keeps when every buffer arrived, and no audio", () => {
    const capture = clientCapture();
    capture.add(drained());
    const kept = capture.timing();
    expect(kept).toMatchObject({ startAt: 500, endAt: 6_500 });
    expect(kept.buffers.caller[1]).toEqual([510, 160, 513]);
    expect(kept.buffers.assistant).toHaveLength(600);
    expect(kept.clock[1]).toEqual([wall + 250, 750]);
    expect(kept.playout[1]).toEqual([wall + 93, 100, 0, 0, 0, 0, 0, 5]);
    expect(kept.playoutFields.slice(5)).toEqual([
      "packetsLost",
      "packetsDiscarded",
      "packetsReceived",
    ]);
    expect(JSON.stringify(kept)).not.toContain(drained().caller.pcm.slice(0, 40));
  });

  test("is on disk after every drain, with each voice in its place and nothing dropped", () => {
    const folder = mkdtempSync(join(directory, "partial-"));
    const partial = partialRecording(folder);
    const whole = drained({
      // Late by less than a move, then held up for 200 ms.
      assistant: side(2_500, 4_000, (at) => at + (at >= 3_000 ? 200 : at % 50 ? 0 : 20)),
    });
    const piece = (from: number, to: number): Drained => {
      const cut = (each: Side): Side => ({
        ...each,
        buffers: each.buffers.slice(from, to),
        pcm: Buffer.from(each.pcm, "base64")
          .subarray(from * 320, to * 320)
          .toString("base64"),
      });
      return { ...whole, caller: cut(whole.caller), assistant: cut(whole.assistant), endAt: null };
    };
    const read = () => {
      const wav = readFileSync(join(folder, "recording-partial.wav"));
      const offsets = JSON.parse(readFileSync(join(folder, "recording-partial.json"), "utf8"));
      expect(wav.length).toBe(44 + wav.readUInt32LE(40));
      return { wav, offsets };
    };
    partial.add(piece(0, 200));
    expect(read().wav.length).toBe(44 + 2_000 * 16 * 4);
    partial.add(null);
    partial.add(piece(200, 600));
    const { wav, offsets } = read();
    expect(partial.failed).toBeFalse();
    const { user, assistant } = analyzeRecording(wav);
    expect(Math.abs(user[0]!.startMs - 1_000)).toBeLessThanOrEqual(60);
    expect(Math.abs(assistant[0]!.startMs - 2_500)).toBeLessThanOrEqual(60);
    expect(Math.abs(assistant.at(-1)!.endMs - 4_200)).toBeLessThanOrEqual(60);
    expect(offsets).toMatchObject({
      partial: true,
      approximateAudioStartMs: wall,
      offsets: { caller: [], assistant: [[48_000, 51_200]] },
    });
    // Every sample, in order, on both sides.
    const channel = (at: number, from: number, size: number) =>
      Array.from({ length: size }, (_, index) => wav.readInt16LE(44 + (from + index) * 4 + at * 2));
    expect(channel(0, 0, 96_000)).toEqual(samplesOf(whole.caller));
    expect([...channel(1, 0, 48_000), ...channel(1, 51_200, 48_000)]).toEqual(
      samplesOf(whole.assistant),
    );
    for (const name of ["recording-partial.wav", "recording-partial.json"])
      expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
    expect(() => partialRecording(folder)).toThrow();
    partial.remove();
    expect(readdirSync(folder)).toEqual([]);
  });

  test("a partial copy that cannot be written costs nothing else", () => {
    const partial = partialRecording(mkdtempSync(join(directory, "partial-")));
    const far = side(1_000, 2_000);
    far.buffers[300]![0] = 1e12;
    partial.add(drained({ caller: far }));
    expect(partial.failed).toBeTrue();
    partial.add(drained());
  });

  test("says when the page itself stalled", () => {
    const stalled = drained();
    stalled.clock.splice(10, 3);
    expect(finish([stalled]).diagnostics).toMatchObject({
      clock: { longestPageStallMs: 750, pageStalls: [{ atMs: 2_250, ms: 750 }] },
      playout: { playedMs: 5_860, concealedMs: 0, packetsLost: 0, packetChanges: [] },
    });
  });

  test("gives no time when the clocks disagree", () => {
    const stepped = drained();
    stepped.clock.at(-1)![0] += 900;
    const result = finish([stepped]);
    expect(result).toMatchObject({ audioStartMs: null, clockUncertaintyMs: null });
    expect(result.problem).toContain("disagree");
    expect(result.diagnostics).toMatchObject({ clock: { largestErrorMs: 900 } });
    expect(result.wav?.byteLength).toBeGreaterThan(44);

    // Buffers dated by some other clock than the page's.
    const foreign = drained();
    for (const times of foreign.caller.buffers) times[2] += 70_000;
    expect(finish([foreign]).problem).toContain("not dated on the page's clock");
    expect(finish([drained({ clock: [[wall, 500]] })]).problem).toBe("Too few clock readings");
  });

  test("a rehearsal finds each tone by its time, length and side", () => {
    const { audioStartMs, wav } = finish([drained({ assistant: side(2_500, 3_500) })]);
    const heard = analyzeRecording(wav!);
    const tones: Tone[] = [
      { cycle: 1, side: "caller", at: wall + 990, drawnAt: wall + 998, clearedAt: wall + 1_998 },
      { cycle: 2, side: "assistant", at: wall + 2_450, drawnAt: null, clearedAt: null },
    ];
    expect(checkTones(tones, audioStartMs!, heard)).toEqual({
      ok: true,
      tones: [
        { ...tones[0]!, lateMs: 10, lengthMs: 1_000, ok: true },
        { ...tones[1]!, lateMs: 50, lengthMs: 1_000, ok: true },
      ],
    });
    const passes = (changed: typeof tones) => checkTones(changed, audioStartMs!, heard).ok;
    expect(passes([])).toBe(false);
    expect(passes(tones.slice(1))).toBe(false);
    expect(passes([tones[0]!, { ...tones[1]!, at: wall + 1_500 }])).toBe(false);
    expect(passes([tones[0]!, { ...tones[1]!, side: "caller" }])).toBe(false);
    const cut = { ...heard, assistant: [{ startMs: 2_500, endMs: 3_000 }] };
    expect(checkTones(tones, audioStartMs!, cut).ok).toBe(false);
  });

  test("says what went missing", () => {
    expect(finish([]).problem).toContain("Nothing was captured");
    const { assistant } = drained();
    const absent = { ...assistant, pcm: "", buffers: [], attachedAt: null };
    expect(finish([drained({ assistant: absent })]).problem).toContain("assistant's voice never");
    const quiet = finish([drained({ caller: side(0, 0) })]);
    expect(quiet.problem).toBe("The caller's side was captured silent");
    expect(quiet.wav).toBeUndefined();
  });
});

const said = (after: number, transcript: string, type = "session.output_transcript.delta") => ({
  at: 5_000 + after,
  type,
  transcript,
});

describe("what is kept", () => {
  test("keeps when each piece of transcript arrived, without the words", () => {
    const type = "session.output_transcript.delta";
    const times = deltaTimes([
      { at: 1_000, type, transcript: "Hello" },
      { at: 1_040, type: "session.usage.updated" },
      { at: 1_350, type, transcript: " there" },
      { at: 1_400, type: `partner.${type}`, transcript: "Hi" },
    ]);
    expect(times).toEqual({
      [type]: [
        [1_000, 5],
        [1_350, 6],
      ],
      [`partner.${type}`]: [[1_400, 2]],
    });
  });

  test("transcript pieces become utterances that voice:transcript reads the same", () => {
    const events = [
      { at: 5_000, type: "session.started" },
      said(100, "I'm "),
      said(300, "on it."),
      said(400, "Great.", "partner.session.output_transcript.delta"),
      { at: 5_500, type: "session.reasoning.delta" },
      { at: 5_600, type: "session.delegation.created", usage: { seconds: 3 } },
      said(6_000, "Done."),
    ];
    const kept = utterances(events);
    expect(kept).toEqual([
      { at: 0, type: "session.started" },
      { at: 100, endAt: 300, type: events[1]!.type, transcript: "I'm on it." },
      { at: 400, endAt: 400, type: events[3]!.type, transcript: "Great." },
      { at: 600, type: "session.delegation.created" },
      { at: 6_000, endAt: 6_000, type: events[1]!.type, transcript: "Done." },
    ]);
    expect(conversation(kept).map(({ text }) => text)).toContain("I'm on it.");
  });

  test("log lines that can quote the desktop or a key are dropped", () => {
    expect(safeLogLine("overseerd listening on 127.0.0.1:8787", keys)).toBeDefined();
    const usage = "Live usage: 62.5 billable s (active 60, standby 2.5), context 4.0%";
    expect(safeLogLine(usage, keys)).toBe(usage);
    expect(
      liveUsage(`Live usage: 1 billable s (active 1, standby ?), context unknown\n${usage}`),
    ).toEqual({ seconds: 62.5, active_seconds: 60, paused_seconds: 2.5 });
    expect(liveUsage("")).toBeNull();
    expect(safeLogLine("The window says: private words", keys)).toBeUndefined();
    expect(safeLogLine(`${usage} private words: "x"`, keys)).toBeUndefined();
    expect(safeLogLine(SESSION_CLOSED_LINE, keys)).toBe("Live session closed by provider");
    // Anything else on the line makes it another line, which proves nothing.
    expect(safeLogLine(`${SESSION_CLOSED_LINE}: sess_1`, keys)).toBeUndefined();
    expect(safeLogLine(`No ${SESSION_CLOSED_LINE}`, keys)).toBeUndefined();
    expect(safeLogLine("Vision lane request failed private words", keys)).toBe(
      "Vision lane request failed",
    );
    expect(redact(`a ${keys.openai} b ${keys.fireworks} c fw_another-key-here`, keys)).toBe(
      "a [key] b [key] c [key]",
    );
    expect(redact("HTTP 400 for sess_68f0a1b2c3d4e5 in voice_session_events", keys)).toBe(
      "HTTP 400 for [id] in voice_session_events",
    );
    expect(usageNumbers({ seconds: 4, note: "words", bad: Number.NaN })).toEqual({ seconds: 4 });
  });

  test("the ledger gives the model, tokens and event order but no text", () => {
    const path = join(directory, "ledger.sqlite");
    const ledger = new Database(path, { create: true });
    ledger.exec(`
      CREATE TABLE operator_thread_bindings (
        opencode_session_id TEXT, driver TEXT, provider_id TEXT, model_id TEXT, variant TEXT);
      INSERT INTO operator_thread_bindings VALUES
        ('thread', 'brain', 'fireworks', 'model', 'high'), (NULL, 'brain', NULL, NULL, NULL);
      CREATE TABLE usage_events (provider TEXT, model TEXT, input_tokens INTEGER, cached_input_tokens INTEGER,
        cache_write_tokens INTEGER, cost_usd REAL, reported_cost_usd REAL, thread_id TEXT);
      INSERT INTO usage_events VALUES
        ('openai','gpt-6-luna:decisions',100,10,5,0.000010725,NULL,'private words'),
        ('openai','gpt-6-luna:decisions',200,0,0,0.001,0.001,'private words'),
        ('openai','gpt-6-luna:decisions',0,0,0,0,NULL,'private words'),
        ('openai','gpt-6-luna',555,0,0,0.1,NULL,'private words');
      CREATE TABLE brain_transcript_entries (kind TEXT, payload TEXT);
      CREATE TABLE session_events (
        sequence INTEGER, event_type TEXT, created_at TEXT, envelope_json TEXT);
      INSERT INTO session_events VALUES
        (1, 'TaskAccepted', '2026-12-15', '{"taskId":"task","payload":{"title":"private words"}}');
    `);
    const entry = ledger.query("INSERT INTO brain_transcript_entries VALUES ('message', ?)");
    const usage = { input: 100, output: 20, cacheRead: 5 };
    for (const message of [
      { role: "user", content: "private words" },
      { role: "assistant", content: "private words", usage },
      { role: "assistant", usage },
    ])
      entry.run(JSON.stringify({ message }));
    ledger.close();

    const evidence = ledgerEvidence(path);
    expect(evidence.operators).toEqual([
      { driver: "brain", provider: "fireworks", model: "model", variant: "high" },
    ]);
    expect(evidence.brainUsage).toEqual({ requests: 2, input: 200, output: 40, cacheRead: 10 });
    expect(evidence.decisionsUsage).toEqual({
      requests: 3,
      input: 315,
      cacheRead: 10,
      cacheWrite: 5,
      costUsd: 0.001010725,
      reported: 1,
      missing: 1,
    });
    expect(ledgerSpend(path)).toEqual({ requests: 2, unpriced: 0, input: 210, output: 40 });
    expect(evidence.events).toEqual([
      { sequence: 1, type: "TaskAccepted", createdAt: "2026-12-15", taskId: "task" },
    ]);
    expect(JSON.stringify(evidence)).not.toContain("private words");
  });

  test("spots a stored screen capture, raw or encoded", () => {
    const png = Buffer.from("89504e470d0a1a0a00", "hex");
    expect(holdsImage(png)).toBeTrue();
    expect(holdsImage(Buffer.from(`{"image":"${png.toString("base64")}iVBORw0KGgo"}`))).toBeTrue();
    expect(holdsImage(Buffer.from('{"text":"a picture of a box"}'))).toBeFalse();
  });
});

test("buttons are pressed with mouse input, not a script", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, instance) {
      if (instance.upgrade(request)) return undefined;
      const webSocketDebuggerUrl = `ws://127.0.0.1:${instance.port}/page`;
      return Response.json([
        { type: "page", url: "file:///app/renderer.html", webSocketDebuggerUrl },
      ]);
    },
    websocket: {
      message(socket, raw) {
        const { id, ...call } = JSON.parse(String(raw)) as (typeof calls)[number] & { id: number };
        calls.push(call);
        socket.send(JSON.stringify({ id, result: { result: { value: 4 } } }));
      },
    },
  });
  const page = await attach(server.port!);
  await page.click(10, 20);
  expect(await page.evaluate<number>("2 + 2")).toBe(4);
  page.close();
  await server.stop(true);
  expect(calls.map(({ method, params }) => [method, params.type])).toEqual([
    ["Input.dispatchMouseEvent", "mousePressed"],
    ["Input.dispatchMouseEvent", "mouseReleased"],
    ["Runtime.evaluate", undefined],
  ]);
  expect(calls[0]!.params).toMatchObject({ x: 10, y: 20, button: "left" });
});
