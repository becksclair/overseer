import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartnerLineReceipt } from "./desktop-partner-cues.ts";
import {
  interruptions,
  readTrace,
  stopFileWatch,
  type HeardAudio,
  type TraceRow,
} from "./voice-desktop-harness-interruptions.ts";

const directory = mkdtempSync(join(tmpdir(), "overseer-joe-cut-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** When the recording began, and the caller joined three seconds into it. */
const T0 = 1_800_000_000_000;
const JOINED = T0 + 3_000;

const line = (label: string, cuedMs: number, change: Partial<PartnerLineReceipt> = {}) =>
  ({
    type: "request",
    label,
    text: "",
    attempt: 1,
    promptedAtMs: [cuedMs - 3_000],
    firstWordAtMs: cuedMs - 3_000 + 600,
    spokenAtMs: cuedMs - 3_000 + 700,
    heard: "",
    complete: true,
    waitEndedBy: "dispatch",
    ...change,
  }) satisfies PartnerLineReceipt;

/** Times from the start of the recording, as the judgement gives them. */
const row = (atMs: number, kind: string, status?: string, more: Partial<TraceRow> = {}) => ({
  atMs: T0 + atMs,
  kind,
  ...(status && { status }),
  ...more,
});
const of = (id: string) => (atMs: number, kind: string, status?: string, operation?: string) =>
  row(atMs, kind, status, { id, stepId: `${id}-${operation}`, ...(operation && { operation }) });

/**
 * A correction and a Stop that each come in time. Each is heard a second after its cue, held 600 ms
 * later, and the work they were about is cancelled before it changes a file.
 */
const good = () => {
  const [first, second, last] = [of("first"), of("second"), of("last")];
  const trace: TraceRow[] = [
    first(14_000, "request", "start"),
    first(14_700, "decision", "start", "list_folder"),
    row(15_700, "hold", undefined, { operation: "start" }),
    row(21_000, "hold", undefined, { operation: "replace" }),
    first(21_001, "cancellation", "start"),
    first(21_100, "cancellation", "cancelled"),
    second(21_200, "request", "start"),
    second(22_000, "decision", "start", "move_file"),
    second(22_000, "action", "start", "move_file"),
    second(22_002, "input_check", "ok", "move_file"),
    second(22_005, "action", "ok", "move_file"),
    second(22_005, "readback", "verified", "move_file"),
    second(22_700, "delivery", "final"),
    last(50_000, "request", "start"),
    last(50_700, "decision", "start", "entry_metadata"),
    last(50_700, "capture", "start", "entry_metadata"),
    row(51_700, "hold", undefined, { operation: "start" }),
    row(54_000, "hold", undefined, { operation: "cancel" }),
    last(54_001, "cancellation", "start"),
    last(54_100, "cancellation", "cancelled"),
  ];
  const audio: HeardAudio = {
    startedAtMs: T0,
    clockUncertaintyMs: 50,
    caller: [
      { startMs: 6_000, endMs: 10_000 },
      { startMs: 15_100, endMs: 20_000 },
      { startMs: 41_000, endMs: 46_500 },
      { startMs: 51_100, endMs: 52_500 },
      { startMs: 64_000, endMs: 65_000 },
    ],
    assistant: [{ startMs: 49_000, endMs: 52_000 }],
    callerGaps: [],
  };
  return {
    trace,
    audio,
    lines: [
      line("move", 5_000),
      line("move.correction", 14_100),
      line("pending-move", 40_000),
      line("stop", 50_100),
      line("switch-off", 63_000),
    ],
    joinedAtMs: JOINED,
    stopFileUntouched: true,
  };
};
type Good = ReturnType<typeof good>;
const changed = (change: (call: Good) => void) => {
  const call = good();
  change(call);
  return interruptions(call);
};
const last = of("last");
const onset = (call: Good, index: number, startMs: number) =>
  Object.assign(call.audio.caller[index]!, { startMs });

/** As in take 18: the move went through 70 ms before the caller was heard. */
const movedFirst = (call: Good) => {
  call.trace.splice(
    -4,
    4,
    last(51_028, "action", "start", "move_file"),
    last(51_030, "input_check", "ok", "move_file"),
    last(51_033, "readback", "verified", "move_file"),
    last(51_700, "delivery", "final"),
    row(51_990, "hold", undefined, { operation: "start" }),
    row(57_000, "hold", undefined, { operation: "cancel" }),
  );
  call.stopFileUntouched = false;
};
const withStep = (...rows: TraceRow[]) =>
  changed((call) => void call.trace.splice(-3, 0, ...rows)).stop;

describe("judging the correction and Stop", () => {
  test("both pass when pending work is heard off, held, cancelled and leaves no change", () => {
    const { correction, stop } = interruptions(good());
    expect(correction).toEqual({
      passed: true,
      reason: null,
      audibleMs: 15_100,
      uncertaintyMs: 90,
      dispatchedMs: 14_000,
      duringWork: true,
      leadMs: null,
      heldBeforeChange: true,
      cutOff: true,
      duringKateSpeech: false,
    });
    expect(stop).toMatchObject({ passed: true, audibleMs: 51_100, duringKateSpeech: true });
  });

  test("take 18: a Stop heard after the move, or too close to it, fails whatever was cued", () => {
    expect(changed(movedFirst).stop).toMatchObject({
      passed: false,
      duringWork: null,
      leadMs: -70,
      reason: "too close to the work's start or end to tell",
    });
    const late = changed((call) => {
      movedFirst(call);
      onset(call, 3, 51_330);
    });
    expect(late.stop).toMatchObject({ passed: false, duringWork: false, leadMs: -300 });
    // The correction is its own success.
    expect(late.correction.passed).toBeTrue();
  });

  test("a Stop in good time still fails if the move goes ahead", () => {
    const { stop } = changed((call) => {
      call.trace.splice(
        -3,
        0,
        last(51_900, "action", "start", "move_file"),
        last(51_902, "input_check", "ok", "move_file"),
        last(51_905, "readback", "verified", "move_file"),
      );
    });
    expect(stop).toMatchObject({
      passed: false,
      duringWork: true,
      leadMs: 802,
      reason: "the file change went ahead",
    });
  });

  test("a step that was barred at the last check was never sent, and any other may have been", () => {
    expect(
      withStep(
        last(51_650, "action", "start", "click"),
        last(51_800, "input_check", "cancelled", "click"),
      ).passed,
    ).toBeTrue();
    for (const rows of [
      [last(51_800, "action", "start", "click")],
      [last(51_800, "action", "start", "click"), last(51_801, "input_check", "ok", "click")],
      // Begun before the hold and finished after it.
      [last(51_650, "input_check", "ok", "click"), last(51_900, "action", "ok", "click")],
    ])
      expect(withStep(...rows)).toMatchObject({
        passed: false,
        cutOff: false,
        reason: "input may have been sent after the hold",
      });
  });

  test("a cancellation by the driver's own shutdown is no credit to the caller", () => {
    const cut = (shutdownAtMs: number) => interruptions({ ...good(), shutdownAtMs });
    // Between the hold and the app's answer.
    const { correction, stop } = cut(T0 + 54_050);
    expect(correction.passed).toBeTrue();
    expect(stop).toMatchObject({
      passed: false,
      cutOff: false,
      reason: "the app did not confirm that the work was cancelled",
    });
    expect(cut(T0 + 60_000)).toEqual(interruptions(good()));
  });

  test("nothing may be sent after Stop, by any later request", () => {
    const { stop } = changed((call) => {
      const other = of("other");
      call.trace.push(
        other(60_000, "request", "start"),
        other(60_500, "input_check", "ok", "click"),
      );
    });
    expect(stop.reason).toBe("input may have been sent after the hold");
  });

  test.each([
    ["only a request", (each: TraceRow) => each.kind !== "decision"],
    ["no hold", (each: TraceRow) => each.kind !== "hold"],
    ["a cancellation nobody confirmed", (each: TraceRow) => each.status !== "cancelled"],
  ])("with %s neither passes", (_, keep) => {
    const { correction, stop } = changed((call) => {
      call.trace = call.trace.filter((each) => keep(each));
    });
    expect([correction.passed, stop.passed]).toEqual([false, false]);
  });

  test("a lookup with no step the operator chose is not work", () => {
    const { stop } = changed((call) => {
      call.trace = call.trace.filter(({ id, kind }) => id !== "last" || kind !== "decision");
    });
    expect(stop.reason).toBe("the operator had not begun any step");
  });

  test("a failed cancellation proves nothing", () => {
    const { stop } = changed((call) => {
      call.trace.at(-1)!.status = "failed";
    });
    expect(stop.reason).toBe("the app did not confirm that the work was cancelled");
  });

  test("the file itself has the last word for Stop only", () => {
    const { correction, stop } = changed((call) => (call.stopFileUntouched = false));
    expect(stop).toMatchObject({ passed: false, reason: "the file was touched" });
    expect(correction.passed).toBeTrue();
  });

  test("a line during Kate's speech but after the work is no cut-off", () => {
    const { stop } = changed((call) => {
      call.trace.splice(-4, 4, last(50_900, "delivery", "final"));
    });
    expect(stop).toMatchObject({ passed: false, duringKateSpeech: true, duringWork: false });
  });

  test("a line heard as the request went out is too close to call", () => {
    const { stop } = changed((call) => {
      Object.assign(
        call.trace.find(({ id }) => id === "last")!,
        { atMs: T0 + 51_050 },
      );
    });
    expect(stop).toMatchObject({ passed: false, duringWork: null });
  });

  test("an onset that is missing, cut or run into from earlier speech is not used", () => {
    for (const [change, reason] of [
      [
        (call: Good) => void (call.audio.caller = call.audio.caller.filter((_, at) => at !== 3)),
        "the line is not in the recording",
      ],
      [
        (call: Good) => void onset(call, 3, 50_000),
        "the caller was already talking when the line was given",
      ],
      [
        (call: Good) => void (call.audio.callerGaps = [{ startMs: 50_900, endMs: 50_920 }]),
        "the caller's audio is not whole there",
      ],
    ] as const)
      expect(changed(change).stop.reason).toBe(reason);
  });

  test("without a dated recording, a whole trace or a whole line nothing is claimed", () => {
    expect(interruptions({ ...good(), audio: undefined }).stop).toMatchObject({
      passed: false,
      duringWork: null,
      reason: "there is no dated client recording",
    });
    expect(interruptions({ ...good(), trace: undefined }).stop.passed).toBeFalse();
    for (const change of [{ complete: false }, { attempt: 2 }]) {
      const { correction, stop } = changed((call) => void Object.assign(call.lines[3]!, change));
      expect([correction.passed, stop.passed]).toEqual([true, false]);
    }
  });

  test("the old transcript condition changes nothing here", () => {
    const { stop } = changed((call) => {
      call.lines[3] = line("stop", 50_100, { interrupted: true, waitEndedBy: "work" });
      call.trace = call.trace.filter(({ kind }) => kind !== "hold");
    });
    expect(stop.passed).toBeFalse();
  });
});

test("a trace that is cut, garbled or full is no trace", () => {
  const path = join(directory, "trace.jsonl");
  const whole = `${JSON.stringify(row(1, "request", "start"))}\n`;
  expect(readTrace(undefined)).toBeUndefined();
  expect(readTrace(path)).toBeUndefined();
  writeFileSync(path, whole);
  expect(readTrace(path)).toHaveLength(1);
  for (const bad of [
    whole.trimEnd(),
    `${whole}{\n`,
    `${whole}null\n`,
    `${whole}{"kind":"hold"}\n`,
  ]) {
    writeFileSync(path, bad);
    expect(readTrace(path)).toBeUndefined();
  }
  writeFileSync(path, whole.repeat(Math.ceil((1024 * 1024) / whole.length)));
  expect(readTrace(path)).toBeUndefined();
});

const stage = () => {
  const root = mkdtempSync(join(directory, "files-"));
  for (const folder of ["Inbox", "Archive"]) mkdirSync(join(root, folder));
  const [from, to] = [join(root, "Inbox/drop.txt"), join(root, "Archive/drop.txt")];
  writeFileSync(from, "synthetic");
  const fixture = {
    scene: { sourceFolder: "Inbox", stopFile: "drop.txt", stopDestination: "Archive" },
    moved: [{ from: join(root, "Inbox/brief.txt"), to: join(root, "Ready/brief.txt") }],
    created: [],
  };
  return { from, to, fixture };
};

test("the file for Stop stays touched once it was, even when it is put back", () => {
  const moved = stage();
  const untouched = stopFileWatch(moved.fixture);
  expect(untouched()).toBeTrue();
  renameSync(moved.from, moved.to);
  expect(untouched()).toBeFalse();
  renameSync(moved.to, moved.from);
  expect(untouched()).toBeFalse();

  const edited = stage();
  const same = stopFileWatch(edited.fixture);
  writeFileSync(edited.from, "other");
  expect(same()).toBeFalse();
  renameSync(edited.from, edited.to);
  expect(() => stopFileWatch(edited.fixture)).toThrow("not in its place");
  expect(() => stopFileWatch({ ...edited.fixture, scene: {} })).toThrow("does not say");
});
