import { describe, expect, test } from "bun:test";
import { parseVoiceBubblePresentation } from "./voice-bubble-presentation.ts";

const presentation = {
  epoch: 3,
  activity: "listening" as const,
  text: "Listening…",
  audio: { low: 0, mid: 0.25, high: 0.5, overall: 1 },
};

describe("voice bubble presentation fencing", () => {
  test("accepts only the active lifecycle epoch", () => {
    const standby = { ...presentation, activity: "standby" as const };
    expect(parseVoiceBubblePresentation(standby, 3, true)).toEqual(standby);
    expect(parseVoiceBubblePresentation(standby, 4, true)).toBeUndefined();
    expect(parseVoiceBubblePresentation(presentation, 3, true)).toEqual(presentation);
    expect(parseVoiceBubblePresentation(presentation, 4, true)).toBeUndefined();
    expect(parseVoiceBubblePresentation(presentation, 3, false)).toBeUndefined();
  });

  test("rejects malformed and unbounded presentation values", () => {
    expect(
      parseVoiceBubblePresentation({ ...presentation, text: "x".repeat(2049) }, 3, true),
    ).toBeUndefined();
    expect(
      parseVoiceBubblePresentation(
        { ...presentation, audio: { ...presentation.audio, overall: 1.1 } },
        3,
        true,
      ),
    ).toBeUndefined();
  });
});
