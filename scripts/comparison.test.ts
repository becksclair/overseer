import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FIREWORKS_BRAIN_MODEL } from "../packages/brain-operator/src/index.ts";
import { FIREWORKS_ENDPOINT } from "./trial-brain-vision.ts";
import { paired, questions, routeVerified } from "./comparison.ts";
import { brainMeter, Meter } from "./comparison-meter.ts";
import { stock } from "./comparison-stock.ts";
import { scoreAudio } from "./comparison-voice.ts";

test("pair order reverses with identical synthetic turns and explicit bindings", () => {
  expect([...paired(0), ...paired(1)]).toEqual(["brain", "t3", "t3", "brain"]);
  expect(questions(3, 123456).map((t) => t.expectedAnswer)).toEqual(["238", "123456", "3"]);
  const b = {
    voiceSessionId: "synthetic",
    opencodeSessionId: "trial",
    threadGeneration: 1,
    contextEpoch: 1,
    directory: "",
    agent: "t3",
    providerId: stock.instanceId,
    modelId: stock.model,
    variant: JSON.stringify(stock.options),
  };
  expect(routeVerified("t3", b)).toBe(true);
  expect(routeVerified("brain", b)).toBe(false);
  expect(routeVerified("t3", { ...b, variant: "[]" })).toBe(false);
  expect(routeVerified("t3", { ...b, variant: "invalid" })).toBe(false);
  expect(routeVerified("t3", { ...b, variant: "[null]" })).toBe(false);
  expect(routeVerified("t3", { ...b, threadGeneration: 2 })).toBe(false);
  const brain = {
    ...b,
    agent: "brain",
    providerId: "fireworks",
    modelId: FIREWORKS_BRAIN_MODEL,
    variant: JSON.stringify([{ id: "reasoningEffort", value: "high" }]),
  };
  expect(routeVerified("brain", brain)).toBe(true);
  expect(
    routeVerified("brain", { ...brain, variant: brain.variant.replace("high", "medium") }),
  ).toBe(false);
});

test("incomplete charges survive restart and another process cannot borrow a reservation", () => {
  const dir = mkdtempSync(join(tmpdir(), "meter-"));
  const file = join(dir, "meter.sqlite");
  try {
    const first = new Meter(file);
    const retry = first.reserve("live");
    retry(-1);
    retry(Number.NaN);
    retry(2_500_001);
    first.close();
    const second = new Meter(file);
    expect(second.micros).toBe(2_500_000);
    const settle = second.reserve("live");
    second.reserve("live");
    const concurrent = new Meter(file);
    expect(() => concurrent.reserve("live")).toThrow("Budget");
    settle(25000);
    settle(1);
    expect(concurrent.micros).toBe(5_025_000);
    concurrent.reserve("live");
    second.close();
    concurrent.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("native streaming telemetry never substitutes a T3 poll or leaks content", async () => {
  const meter = new Meter(":memory:");
  let attempt = 0;
  const wire = brainMeter(meter, (async () => {
    if (!attempt++) throw new Error("offline");
    const delta = { content: "synthetic" };
    return new Response(
      "data: " +
        JSON.stringify({
          choices: [{ delta }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }) +
        "\n\n",
    );
  }) as unknown as typeof fetch);
  const start = performance.now();
  const body = JSON.stringify({
    model: FIREWORKS_BRAIN_MODEL,
    stream: true,
    reasoning_effort: "high",
    max_tokens: 8192,
  });
  const send = (b: string) => wire.fetcher(FIREWORKS_ENDPOINT, { method: "POST", body: b });
  expect((await wire.telemetry(0, start)).firstProviderTokenMs).toBeNull();
  await expect(send(body.replace("high", "medium"))).rejects.toThrow("Unexpected");
  expect(meter.micros).toBe(0);
  await expect(send(body)).rejects.toThrow("offline");
  await (await send(body)).text();
  const proof = await wire.telemetry(1, start);
  expect(proof.providerCalls).toBe(1);
  expect(proof.firstProviderTokenMs).toBeNumber();
  expect(proof.firstProviderAnswerMs).toBeNumber();
  expect(JSON.stringify(proof)).not.toContain("synthetic");
  expect(meter.micros).toBe(200168);
  meter.close();
});

test("only an isolated, recognized count after the callback earns an audio timing", () => {
  const silence = Buffer.alloc(1024).toString("base64");
  const sound = Buffer.alloc(1024, 23).toString("base64");
  const blocks = Array.from({ length: 100 }, (_, i) => ({
    at: i * 32,
    pcm: i >= 30 && i < 40 ? sound : silence,
  }));
  expect(scoreAudio(blocks, 0, 1, () => "One.")).toMatchObject({
    outcome: "matched",
    heardMs: 960,
  });
  expect(scoreAudio(blocks, 0, 1, () => "One. One.").outcome).toBe("mismatch");
  expect(scoreAudio(blocks, 0, 1, () => "Three.").outcome).toBe("mismatch");
  expect(scoreAudio(blocks.slice(0, 55), 0, 1, () => "One.").outcome).toBe("unverified");
  expect(scoreAudio(blocks, 960, 1, () => "One.").outcome).toBe("unverified");
  expect(scoreAudio(blocks, 1600, 1, () => "One.").outcome).toBe("unverified");
});

test("a correct final zero cannot hide a prior answer or a wait cue", () => {
  const silence = Buffer.alloc(1024).toString("base64");
  const sound = Buffer.alloc(1024, 23).toString("base64");
  const blocks = Array.from({ length: 100 }, (_, i) => ({
    at: i * 32,
    pcm: i < 5 || (i >= 30 && i < 40) ? sound : silence,
  }));
  for (const whole of ["One. Zero.", "Zero. Zero.", "Hmm. Zero."]) {
    const result = scoreAudio(blocks, 0, 0, (pcm) =>
      pcm.length === blocks.length * 1024 ? whole : "Zero.",
    );
    expect(result).toEqual({
      outcome: "mismatch",
      earlierAudio: true,
      wholeExact: false,
      finalCountMs: 960,
    });
  }
  // Even when the whole-window recognizer misses the first utterance.
  expect(scoreAudio(blocks, 0, 0, () => "0")).toEqual({
    outcome: "unverified",
    earlierAudio: true,
    wholeExact: true,
    finalCountMs: 960,
  });
  // A shorter gap joins the two sounds under the 300 ms segmentation rule.
  const joined = blocks.map((b, i) => ({ at: b.at, pcm: i >= 19 && i < 24 ? sound : b.pcm }));
  expect(scoreAudio(joined, 0, 0, () => "Zero.")).toEqual({
    outcome: "unverified",
    earlierAudio: true,
    internalPause: true,
  });
  expect(scoreAudio(blocks, 320, 0, () => "zero")).toMatchObject({
    outcome: "matched",
    heardMs: 960,
  });
  expect(scoreAudio(blocks, 320, 0, () => "one").outcome).toBe("mismatch");
  expect(
    scoreAudio(blocks, 320, 0, () => {
      throw new Error("offline ASR unavailable");
    }),
  ).toMatchObject({ outcome: "unverified" });
  let attempts = 0;
  expect(
    scoreAudio(blocks, 320, 0, () => {
      if (++attempts > 1) throw new Error("whole answer timeout");
      return "zero";
    }),
  ).toEqual({ outcome: "unverified", finalCountMs: 960, earlierAudio: false, wholeExact: false });
  expect(scoreAudio(blocks, 1600, 0, () => "0").outcome).toBe("unverified");
});

test("an inherited memory setting blocks even a disposable trial before sign-in", () => {
  for (const name of [
    "HINDSIGHT_TEST",
    "OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN",
    "OVERSEER_HINDSIGHT_DEV_BASE_URL",
    "OVERSEER_HINDSIGHT_MCP_URL",
    "COLLECTIVE_TOKEN",
    "T3_CAPTURE_SOURCE",
  ]) {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "comparison.ts"), "--live", "text"],
      {
        env: {
          HOME: "/nonexistent",
          OVERSEER_FIREWORKS_KEY_FILE: "unused",
          [name]: "synthetic-marker",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString()).toContain("comparison-stock.ts");
    expect(result.stderr.toString()).not.toContain("synthetic-marker");
  }
});
