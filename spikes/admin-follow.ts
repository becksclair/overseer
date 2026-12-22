/** Offline replay only. No capture, device discovery, motor API or control credentials. */
import { createOwnerTracker, type OwnerFrame } from "../packages/camera-vision/src/owner-track.ts";

const stats = (values: number[]) => {
  if (!values.every(Number.isFinite)) throw Error("Invalid measurement");
  values.sort((a, b) => a - b);
  const percentile = (p: number) => values[Math.ceil(p * values.length) - 1]!;
  return { median: percentile(0.5), p95: percentile(0.95), worst: percentile(1) };
};

const box = (cx: number, w: number) => ({
  xMin: cx - w / 2,
  xMax: cx + w / 2,
  yMin: 0.25,
  yMax: 0.65,
});

/** Grid positions are fractions of the frame width or height, in a single axis. */
export interface TakeoverSample {
  requested: number;
  acknowledged: number;
  before: number;
  after: number;
  readback: number;
  held: number;
  end: "normal" | "stop" | "manual" | "disconnected";
  restored: boolean;
  commandsAfterCancel: number;
}

export function summarizeTakeovers(samples: TakeoverSample[]) {
  if (!samples.length) throw Error("No measurements");
  if (
    samples.some(
      (s) =>
        s.acknowledged < s.requested ||
        !Number.isSafeInteger(s.commandsAfterCancel) ||
        s.commandsAfterCancel < 0,
    )
  )
    throw Error("Invalid takeover measurement");
  return {
    ackMs: stats(samples.map((s) => s.acknowledged - s.requested)),
    displacement: stats(samples.map((s) => Math.abs(s.after - s.before))),
    positionError: stats(samples.map((s) => Math.abs(s.readback - s.after))),
    drift: stats(samples.map((s) => Math.abs(s.held - s.after))),
    restoreFailures: samples.filter((s) => s.restored !== (s.end === "normal")).length,
    lateCommands: samples.reduce((n, s) => n + s.commandsAfterCancel, 0),
  };
}

export interface Sample {
  captured: number;
  processed: number;
  received: number;
  matched: number;
  command: number;
  firstMotion: number;
  settled: number;
  intended: number;
  peak: number;
  final: number;
}
export function summarize(samples: Sample[]) {
  if (!samples.length) throw Error("No measurements");
  const stages = [
    "captured",
    "processed",
    "received",
    "matched",
    "command",
    "firstMotion",
    "settled",
  ] as const;
  const timings = stages.slice(1).map((stage, i) => {
    const durations = samples.map((s) => s[stage] - s[stages[i]!]);
    if (durations.some((x) => x < 0)) throw Error("Reversed clock");
    return [stage, stats(durations)];
  });
  return {
    samples: samples.length,
    correctionsPerSecond:
      (samples.length * 1000) / (samples.at(-1)!.settled - samples[0]!.captured),
    stageMs: Object.fromEntries(timings),
    totalMs: stats(samples.map((s) => s.settled - s.captured)),
    overshoot: stats(
      samples.map((s) => Math.max(0, Math.sign(s.intended) * (s.peak - s.intended))),
    ),
    residual: stats(samples.map((s) => Math.abs(s.final - s.intended))),
  };
}

/** Generate repeatable input for testing the measurement pipeline, not tuning hardware. */
export async function replay(delay: number, zoom: number, inverted: boolean) {
  let time = 0;
  let visible = false;
  let observedX = 0;
  const tracker = createOwnerTracker({
    now: () => time,
    show(o) {
      visible = !!o.box;
      if (o.box) observedX = (o.box.xMin + o.box.xMax) / 2;
    },
    send: async () => true,
  });
  const samples: Sample[] = [];
  let reacquisitions = 0;
  let transfers = 0;
  let missed = 0;
  for (let i = 0; i < 120; i++) {
    const captured = i * 66;
    const processed = captured + delay;
    const received = processed + 5;
    const matched = received + 10 + (i % 6);
    time = matched;
    const x = 0.5 + 0.3 * Math.sin((i * Math.PI) / 45);
    const other = 1 - x;
    const owner = box(x, 0.12);
    const hidden = i >= 65 && i < 75;
    const crossing = Math.abs(other - x) < 0.16;
    const boxes = hidden ? [] : [owner, box(other, 0.2)];
    if (i % 2) boxes.reverse();
    const frame: OwnerFrame = {
      boxes,
      atMs: captured,
      capturedAtMs: captured,
      generation: 1,
      sequence: i + 1,
    };
    const before = visible;
    if (tracker.locate(frame)) {
      if (tracker.needsVerification(frame)) {
        tracker.beginVerification(frame);
        await tracker.verified(frame, boxes.indexOf(owner));
      } else await tracker.track(frame);
    }
    const eligible = !hidden && !crossing && matched - captured < 250;
    if (visible && (!eligible || Math.abs(observedX - x) > 1e-6)) transfers++;
    if (eligible && !visible) missed++;
    if (!visible) continue;
    if (!before) reacquisitions++;
    const intended = ((inverted ? -1 : 1) * (x - 0.5)) / zoom;
    const command = matched + 4,
      firstMotion = command + 30;
    samples.push({
      captured,
      processed,
      received,
      matched,
      command,
      firstMotion,
      settled: firstMotion + 80,
      intended,
      peak: intended * 1.05,
      final: intended * 0.99,
    });
  }
  tracker.stop();
  return { transfers, missed, reacquisitions, stats: samples.length ? summarize(samples) : null };
}

if (import.meta.main) {
  const takeovers: TakeoverSample[] = [];
  for (const before of [0, 0.25, 0.45]) {
    for (const end of ["normal", "stop", "manual", "disconnected"] as const) {
      takeovers.push({
        requested: 0,
        acknowledged: 50,
        before,
        after: before + 0.002,
        readback: before,
        held: before + 0.003,
        end,
        restored: end === "normal",
        commandsAfterCancel: 0,
      });
    }
  }
  console.log(JSON.stringify({ synthetic: true, takeovers: summarizeTakeovers(takeovers) }));
  for (const [name, delay] of [
    ["normal", 15],
    ["night", 60],
    ["SR", 120],
    ["stale", 300],
  ] as const) {
    for (const zoom of [1, 2])
      for (const inverted of [false, true]) {
        const result = await replay(delay, zoom, inverted);
        console.log(JSON.stringify({ synthetic: true, name, zoom, inverted, ...result }));
      }
  }
}
