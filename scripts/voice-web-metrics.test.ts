import { expect, test } from "bun:test";
import { webMetrics } from "./voice-web-metrics.ts";

test("time to the useful word uses audio deltas across a split token, skipping the busy beat", () => {
  const voiceEvents = ["Let's seee, ", "let’s see. ", "Six", " pounds ", "fif", "ty."].map(
    (transcript, i) => ({
      type: "session.output_transcript.delta",
      transcript,
      startMs: 1000 + 200 * i,
    }),
  );
  const report = {
    voiceEvents,
    isolatedUsage: { calls: [{ totalCostUsd: 0.03, costBasis: { estimated: 1, missing: 0 } }] },
  };
  expect(webMetrics(report, [], { endMs: 800 }, /six pounds fifty/u)).toMatchObject({
    timeToUsefulAnswerMs: 600,
    repeatedFiller: 1,
    appCostUsd: 0.03,
    costBasis: "estimated",
  });
  expect(webMetrics({ voiceEvents }, [], { endMs: 800 }, /risotto/u)).toMatchObject({
    timeToUsefulAnswerMs: null,
    appCostUsd: null,
  });
});

test("distinguish a skipped search from network failures and pagination from a repeated read", () => {
  const search = { name: "public_web_search", args: { query: "menu" } };
  const page = {
    name: "public_web_fetch",
    args: { url: "https://example.com" },
    result: { source: "public_web" },
  };
  const metrics = webMetrics(
    {},
    [
      { ...search, result: { reason: "Skipped parallel search." } },
      search,
      { ...search, result: page.result },
      page,
      { ...page, args: { ...page.args, offset: 200 } },
      page,
    ],
    undefined,
    undefined,
  );
  expect(metrics).toMatchObject({
    searches: 2,
    skippedParallel: 1,
    failed: 1,
    fetches: 3,
    repeatLookups: 1,
  });
});

test("a gap between spoken turns separates words even when the next delta has no leading space", () => {
  const voiceEvents = [
    { type: "session.output_transcript.delta", startMs: 35600, transcript: "It’s" },
    { type: "session.output_transcript.delta", startMs: 37800, transcript: "Six pounds fifty." },
  ];
  expect(
    webMetrics(
      { voiceEvents },
      [{ role: "assistant", startMs: 37800 }],
      { endMs: 21000 },
      /\bsix pounds fifty/u,
    ).timeToUsefulAnswerMs,
  ).toBe(16800);
});

test("count repeated waiting phrases throughout even a failed call", () => {
  const voiceEvents = ["A ver... ", "a veeer, ", "a ver."].map((transcript, i) => ({
    type: "session.output_transcript.delta",
    transcript,
    startMs: i * 1000,
  }));
  expect(webMetrics({ voiceEvents }, [], { endMs: 1500 }, undefined).repeatedFiller).toBe(2);
});
