import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alignRecording,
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
  redact,
  safeLogLine,
  usageNumbers,
  utterances,
  type Level,
} from "./voice-desktop-harness-evidence.ts";
import { attach } from "./voice-selftest.ts";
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

describe("placing the recording on the clock", () => {
  const origin = 1_800_000_000_000;
  const caller = [
    { startMs: 3_000, endMs: 5_000 },
    { startMs: 14_000, endMs: 17_500 },
    { startMs: 31_000, endMs: 32_000 },
  ];
  const assistant = [
    { startMs: 600, endMs: 2_200 },
    { startMs: 6_100, endMs: 12_400 },
    { startMs: 19_000, endMs: 26_300 },
    { startMs: 34_000, endMs: 38_000 },
  ];
  /** What the page would have sampled, had the recording started `offset` ms after it did. */
  const sampled = (offset: number, stretch = 1): Level[] =>
    Array.from({ length: 900 }, (_, index) => {
      const at = index * 50;
      const loud = (spans: typeof caller) =>
        spans.some(
          (span) => at >= span.startMs * stretch + offset && at < span.endMs * stretch + offset,
        );
      return {
        at: origin + at,
        caller: loud(caller) ? 0.1 : 0.001,
        assistant: loud(assistant) ? 0.1 : 0,
      };
    });
  const recording = { durationMs: 40_000, user: caller, assistant };

  test("finds the start whichever of the two began first", () => {
    for (const offset of [2_350, 0, -450]) {
      const found = alignRecording(sampled(offset), recording);
      expect(Math.abs(found!.audioStartMs - (origin + offset))).toBeLessThanOrEqual(50);
      expect(found!.score).toBeGreaterThan(0.95);
    }
  });

  test("gives no start when it cannot tell", () => {
    expect(alignRecording([], recording)).toBeUndefined();
    const silence = sampled(0).map(({ at }) => ({ at, caller: 0, assistant: 0 }));
    expect(alignRecording(silence, recording)).toBeUndefined();
    // Paused or cut audio does not keep time with the call.
    expect(alignRecording(sampled(0, 1.1), recording)).toBeUndefined();
    const other = { ...recording, user: assistant, assistant: caller };
    expect(alignRecording(sampled(0), other)).toBeUndefined();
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
