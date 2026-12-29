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
  for (const phase of ["start", "end", "quiet", "speaking", "stopped"] as const)
    expect(ownerSpeechSchema.parse({ ...edge, phase })).toEqual({ ...edge, phase });
  for (const route of ["earpiece", "loudspeaker", "wired", "bluetooth", "unknown"] as const)
    expect(ownerSpeechSchema.parse({ ...edge, route }).route).toBe(route);
  for (const change of [
    { route: "personal headset name" },
    { route: 17 },
    { echoCancellation: "device name" },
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
