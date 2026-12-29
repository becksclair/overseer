import { expect, test } from "bun:test";
import { ownerSpeechSchema } from "./owner-speech.ts";

test("owner speech carries only a fenced edge or capture observation and its timing", () => {
  const edge = {
    type: "client.owner-speech",
    sessionId: "call",
    connectionEpoch: 1,
    phase: "end",
    atMs: 1200,
    detectedAtMs: 1500,
  } as const;
  for (const phase of ["start", "end", "quiet", "speaking"] as const)
    expect(ownerSpeechSchema.parse({ ...edge, phase })).toEqual({ ...edge, phase });
  for (const change of [
    { sessionId: "" },
    { connectionEpoch: 0 },
    { phase: "maybe" },
    { atMs: 1501 },
    { atMs: -1 },
    { detectedAtMs: undefined },
    { audio: "data" },
    { text: "words" },
    { owner: true },
  ])
    expect(ownerSpeechSchema.safeParse({ ...edge, ...change }).success).toBe(false);
});
