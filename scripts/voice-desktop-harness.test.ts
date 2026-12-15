import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertGuest,
  cueListener,
  CUES,
  fillScene,
  holdsImage,
  ledgerEvidence,
  liveUsage,
  outcomeChecks,
  parseFixture,
  parseKeys,
  parseOptions,
  parseRehearsal,
  redact,
  safeLogLine,
  usageNumbers,
  utterances,
} from "./voice-desktop-harness-evidence.ts";
import {
  checkTones,
  clientCapture,
  type Drained,
  type Tone,
} from "./voice-desktop-harness-capture.ts";
import { analyzeRecording, attach } from "./voice-selftest.ts";
import { conversation } from "./voice-transcript.ts";

const directory = mkdtempSync(join(tmpdir(), "overseer-joe-test-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const required = [
  ["--app", "/guest/Overseer.app"],
  ["--partner", "/guest/scene.md"],
  ["--fixture", "/guest/manifest.json"],
  ["--keys", "-"],
  ["--evidence", "/guest/evidence"],
].flat();
const keys = { openai: "sk-dummy-openai-key", fireworks: "fw_dummyfireworks" };

describe("starting a run", () => {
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

  test("is filled by the fixture and asks for every cue", () => {
    const filled = fillScene(scene, spoken);
    expect(filled).not.toContain("{{");
    expect(filled).toContain("launch-brief.txt from Inbox to Archive");
    expect(() => fillScene(scene, {})).toThrow("scene.folder");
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
  drawing([{ text: "Intake" }, { text: "Ship" }]);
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

const finish = (pieces: Array<Drained | null>, callEndedAt?: number) => {
  const capture = clientCapture();
  for (const piece of pieces) capture.add(piece);
  return capture.finish(callEndedAt);
};

const loudSpans = (wav: Uint8Array | undefined) => {
  const { user, assistant } = analyzeRecording(wav!);
  return { user, assistant };
};

describe("the recording made in the page", () => {
  const wall = 1_800_000_000_000;
  type Side = Drained["caller"];
  /**
   * One side's 10 ms buffers, loud from `from` to `to` in the audio's own time. `taken` says when
   * the browser took each one, as milliseconds from the start of the capture, or drops it.
   */
  const side = (from: number, to: number, taken = (at: number): number | undefined => at): Side => {
    const buffers: Side["buffers"] = [];
    const pcm: Int16Array[] = [];
    for (let at = 0; at < 6_000; at += 10) {
      const when = taken(at);
      if (when === undefined) continue;
      buffers.push([500 + when, 160, 503 + when]);
      const level = at >= from && at < to ? 8_000 : 0;
      pcm.push(Int16Array.from({ length: 160 }, (_, index) => (index % 2 ? level : -level)));
    }
    const bytes = Buffer.concat(pcm.map((each) => Buffer.from(each.buffer)));
    return { pcm: bytes.toString("base64"), buffers, attachedAt: 500, endedAt: null };
  };
  const drained = (change: Partial<Drained> = {}): Drained => ({
    caller: side(1_000, 2_000),
    assistant: side(2_500, 4_000),
    clock: Array.from({ length: 26 }, (_, index) => [wall + index * 250, 500 + index * 250]),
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
        { ...whole, caller: cut(half), assistant: nothing, clock: [] },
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
      { startMs: 0, endMs: 6_000, breaks: 0, missingMs: 0, uncertaintyMs: 0 },
    ]);
  });

  test("a stopped voice leaves its gap and everything after it stays in time", () => {
    const result = finish([
      drained({
        assistant: side(2_500, 4_000, (at) => (at < 1_000 || at >= 2_000 ? at : undefined)),
      }),
    ]);
    expect(result.audioStartMs).toBe(wall);
    expect(result.interruption).toBe("the assistant's side stopped 1 times for 1000 ms in all");
    expect(loudSpans(result.wav).assistant).toEqual([{ startMs: 2_500, endMs: 4_000 }]);
    expect(result.segments!.assistant).toMatchObject([
      { startMs: 0, endMs: 1_000 },
      { startMs: 2_000, endMs: 6_000 },
    ]);
  });

  test("audio from a half-speed clock is placed when it came, broken, and never stretched", () => {
    // Joe 2: the audio clock ran at half speed while the system clock kept time.
    const slow = side(1_000, 2_000, (at) => (at < 3_000 ? at * 2 : undefined));
    const result = finish([drained({ caller: slow })]);
    expect(result.audioStartMs).toBe(wall);
    expect(result.clockUncertaintyMs).toBeLessThanOrEqual(10 + 60);
    expect(result.interruption).toContain("the caller's side stopped");
    const [span] = loudSpans(result.wav).user;
    expect(Math.abs(span!.startMs - 2_000)).toBeLessThanOrEqual(80);
    expect(Math.abs(span!.endMs - 4_000)).toBeLessThanOrEqual(80);
    const [segment, ...rest] = result.segments!.caller;
    expect(rest).toEqual([]);
    expect(segment!.breaks).toBeGreaterThan(40);
    // Half of the time is missing, give or take the last break.
    expect(Math.abs(segment!.missingMs - 3_000)).toBeLessThanOrEqual(80);
    expect(result.diagnostics).toMatchObject({
      sides: { caller: { readDriftMs: 0, fastestReadMs: 3 } },
    });
  });

  test("jitter and bursts are not interruptions, but count as uncertainty", () => {
    // Taken five at a time, as one device callback hands them over.
    const burst = side(1_000, 2_000, (at) => Math.floor(at / 50) * 50);
    const result = finish([drained({ caller: burst })]);
    expect(result.interruption).toBeUndefined();
    expect(result.clockUncertaintyMs).toBe(50);
    expect(loudSpans(result.wav).user).toEqual([{ startMs: 1_000, endMs: 2_000 }]);
  });

  test("a voice that stops for good during the call is missing audio", () => {
    const early = side(1_000, 2_000, (at) => (at < 3_000 ? at : undefined));
    const during = finish([drained({ caller: early })], wall + 6_000);
    expect(during.interruption).toBe("the caller's side stopped 1 times for 1000 ms in all");
    // Once the call is over, the app closes its tracks and silence is expected.
    expect(finish([drained({ caller: early })], wall + 3_000).interruption).toBeUndefined();
    expect(finish([drained({ endAt: null })]).interruption).toBe("the capture was cut short");
    expect(finish([drained({ errors: 1 })]).interruption).toContain("stopped being readable");
  });

  test("a gap that outlasts the recording counts up to its end", () => {
    for (const gap of [3_000, 3_500]) {
      const caller = side(1_000, 2_000, (at) => (at < 3_000 ? at : at + gap));
      // The hang-up allowance ends two seconds before this call does.
      const result = finish([drained({ caller })], wall + 6_000);
      expect(result.interruption).toBe("the caller's side stopped 1 times for 1000 ms in all");
      expect(result.segments!.caller).toMatchObject([{ startMs: 0, endMs: 3_000 }]);
      expect(analyzeRecording(result.wav!).durationMs).toBe(6_000);
    }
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
      { side: "caller", at: wall + 990 },
      { side: "assistant", at: wall + 2_450 },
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
    expect(safeLogLine("Vision lane request failed private words", keys)).toBe(
      "Vision lane request failed",
    );
    expect(redact(`a ${keys.openai} b ${keys.fireworks} c fw_another-key-here`, keys)).toBe(
      "a [key] b [key] c [key]",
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
