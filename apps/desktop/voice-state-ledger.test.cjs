const { describe, expect, test } = require("bun:test");
const {
  MAX_VOICE_STATE_TRANSITIONS,
  analyzeVoiceStateLedger,
} = require("./voice-state-ledger.cjs");

describe("voice state transition ledger", () => {
  test("accepts a speaking transition even when polling would miss the short-lived state", () => {
    expect(
      analyzeVoiceStateLedger({
        startedAt: 100,
        endedAt: 140,
        overflow: false,
        transitions: [
          { state: "listening", at: 100 },
          { state: "speaking", at: 120 },
          { state: "listening", at: 121 },
        ],
      }),
    ).toMatchObject({
      pass: true,
      speakingObserved: true,
      completed: true,
      firstSpeakingAt: 120,
    });
  });

  test("fails without speaking, without completion, or after bounded-ledger overflow", () => {
    expect(
      analyzeVoiceStateLedger({
        startedAt: 100,
        endedAt: 140,
        overflow: false,
        transitions: [{ state: "listening", at: 100 }],
      }).pass,
    ).toBe(false);
    expect(
      analyzeVoiceStateLedger({
        startedAt: 100,
        endedAt: 140,
        overflow: false,
        transitions: [
          { state: "speaking", at: 120 },
          { state: "listening", at: 130 },
          { state: "speaking", at: 140 },
        ],
      }).pass,
    ).toBe(false);
    expect(
      analyzeVoiceStateLedger({
        startedAt: 100,
        endedAt: 140,
        overflow: false,
        transitions: [{ state: "speaking", at: 120 }],
      }).pass,
    ).toBe(false);
    expect(
      analyzeVoiceStateLedger({
        startedAt: 100,
        endedAt: 140,
        overflow: true,
        transitions: Array.from({ length: MAX_VOICE_STATE_TRANSITIONS }, (_, index) => ({
          state: index === 1 ? "speaking" : "listening",
          at: 100 + index / 2,
        })),
      }).pass,
    ).toBe(false);
  });
});
