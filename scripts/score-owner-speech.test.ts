import { expect, test } from "bun:test";
import { scoreSpeech } from "./score-owner-speech.ts";

const header = "phase,atMs,detectedAtMs\n";
const utterances = Array.from({ length: 120 }, (_, i) => ({
  startMs: 2000 * i,
  endMs: 2000 * i + 1000,
  language: i % 2 ? ("en" as const) : ("es" as const),
}));
const trial = {
  route: "earpiece",
  utterances,
  playout: [[120000, 240000]] as [number, number][],
  results: { onOwner: 1, total: 10 },
};
test("separates gate populations, times decisions and counts only playback outside owner speech", () => {
  const csv = utterances
    .map(({ startMs: s, endMs: e }, i) => {
      if (i < 2 || (i >= 60 && i < 75)) return "";
      const late = i < 53 ? 200 : 400;
      return "start," + s + "," + (s + late) + "\nend," + (e - 300) + "," + (e + 200) + "\n";
    })
    .join("");
  const input = header + csv + "start,239200,239260\nend,239400,239900\n";
  const report = scoreSpeech(trial, input);
  expect(report).toContain("Alone missed | 2/60 | ≤2/60 | within");
  expect(report).toContain("Alone start late, ms p50 / p90 | 200 / 400");
  expect(report).toContain("All ends early, ms p50 / p90 | 300 / 300 | p90 ≤300 | within");
  expect(report).toContain("1.00 (1 in 60.0 s) | ≤1 | within");
  expect(report).toContain("Overlap missed | 15/60 (25.0%) | ≤25% | within");
  expect(report).toContain("Results over owner | 1/10 | ≤10% | within");
  expect(scoreSpeech({ ...trial, route: "loudspeaker" }, header)).toContain(
    "60/60 (100.0%) | no limit | measured",
  );
});

test("recovery includes already active speech and cannot drop an owner never noticed", () => {
  const partial = {
    ...trial,
    results: undefined,
    playout: [
      [0, 250],
      [2000, 2400],
    ] as [number, number][],
  };
  const report = scoreSpeech(partial, header + "start,0,60\nend,900,1400\n");
  expect(report).toContain("118 / 0 | ≥60 each, English and Spanish | outside");
  expect(report).toContain("0 / miss / miss (2 trials) | all ≤500 | outside");
  expect(report).toContain("requires delivery replay | ≤10% | unverified");
  expect(() => scoreSpeech(trial, header + "start,0,60\n")).toThrow("Missing end");
});
