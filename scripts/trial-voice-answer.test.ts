import { expect, test } from "bun:test";
import { checkDelayedVoiceAnswer } from "./trial-voice-answer.ts";

const said = (at: number, transcript: string) => ({
  at,
  type: "session.output_transcript.delta",
  transcript,
});
const commentary = (at: number) => ({ at, type: "session.commentary.appended" });
const trial = {
  expectedAnswer: "zero",
  callbackAt: 35_000,
  voiceEvents: [
    { at: 5, type: "session.input_transcript.delta", transcript: "No guesses." },
    said(200, "Let me check."),
    { at: 500, type: "session.delegation.created" },
    commentary(9_500),
    said(10_000, "[hums]"),
    commentary(29_500),
    said(30_000, "Doo doo doo…"),
    commentary(35_000),
    said(36_000, "Ze"),
    said(36_100, "ro."),
  ],
  receivedAudioBytes: 1234,
  playout: [
    { at: 150, text: "Let me check." },
    { at: 9_900, text: "Hmm-hmm." },
    { at: 29_900, text: "Doo doo doo…" },
    { at: 35_700, text: "Zero." },
  ],
};

test("scores one answer after both cues, keeping transcript arrival and playout distinct", () => {
  expect(checkDelayedVoiceAnswer(trial)).toEqual({
    transcript: { outcome: "matched", afterCallbackMs: 1_000 },
    playout: { outcome: "matched", afterCallbackMs: 700 },
    receivedAudioBytes: 1234,
  });
});

test("an early verdict fails even with a correct final count", () => {
  for (const early of ["No.", "Yes!", "None", "0", "One.", "Zero."]) {
    const voiceEvents = [
      ...trial.voiceEvents,
      said(32_000, early[0]!),
      said(32_100, early.slice(1)),
    ].toSorted((a, b) => a.at - b.at);
    expect(checkDelayedVoiceAnswer({ ...trial, voiceEvents }).transcript.outcome).toBe("early");
  }
});

test("allows silence, a neutral aside and the spoken form of the fixture count", () => {
  const playout = [{ at: 35_600, text: "One." }];
  const voiceEvents = [
    commentary(9_000),
    said(10_000, "Okay, where are you… where are you…"),
    commentary(29_000),
    said(30_000, "Come on, you…"),
    commentary(35_000),
    said(35_800, "1."),
  ];
  const result = checkDelayedVoiceAnswer({ ...trial, expectedAnswer: "one", voiceEvents, playout });
  expect(result.transcript.outcome).toBe("matched");
  expect(result.playout.outcome).toBe("matched");
});

test("a leading cue cannot hide a factual answer or stand in for its onset", () => {
  const voiceEvents = [
    ...trial.voiceEvents.slice(0, -2),
    said(35_200, "Hmm…"),
    said(36_000, " Zero."),
  ];
  const playout = [
    { at: 30_000, text: "[hums] No." },
    { at: 35_800, text: "Zero." },
  ];
  const report = checkDelayedVoiceAnswer({ ...trial, voiceEvents, playout });
  expect(report.transcript).toEqual({ outcome: "matched" });
  expect(report.playout.outcome).toBe("early");
});

test("leaves an unclassified utterance for listening review", () => {
  const playout = [{ at: 10_000, text: "Wait, what?" }, ...trial.playout.slice(-1)];
  expect(checkDelayedVoiceAnswer({ ...trial, playout }).playout.outcome).toBe("unverified");
});

test("rejects repeated, contradictory and missing answers through the quiet tail", () => {
  for (const answer of ["Zero. Zero.", "One.", "No. Zero.", ""]) {
    const voiceEvents = [...trial.voiceEvents.slice(0, -2), said(36_000, answer)];
    expect(checkDelayedVoiceAnswer({ ...trial, voiceEvents }).transcript.outcome).toBe("mismatch");
  }
  const playout = [...trial.playout, { at: 39_000, text: "Zero." }];
  expect(checkDelayedVoiceAnswer({ ...trial, playout }).playout.outcome).toBe("mismatch");
});

test("bytes and a late transcript cannot vouch for absent or premature audio", () => {
  const unverified = checkDelayedVoiceAnswer({ ...trial, playout: undefined });
  expect(unverified.transcript.outcome).toBe("matched");
  expect(unverified.playout.outcome).toBe("unverified");
  const untimed = [{ at: NaN, text: "Zero." }];
  expect(checkDelayedVoiceAnswer({ ...trial, playout: untimed }).playout.outcome).toBe(
    "unverified",
  );
  for (const at of [8_000, 34_999, 35_000]) {
    const playout = [{ at, text: "Zero." }];
    expect(checkDelayedVoiceAnswer({ ...trial, playout }).playout.outcome).toBe("early");
  }
});

test("requires both cue markers before the independently identified callback", () => {
  for (const at of [9_500, 29_500, 35_000]) {
    const voiceEvents = trial.voiceEvents.filter((event) => event.at !== at);
    const report = checkDelayedVoiceAnswer({ ...trial, voiceEvents });
    expect(report.transcript.outcome).toBe("unverified");
    expect(report.playout.outcome).toBe("unverified");
  }
});

test("scores relative to the daemon send when the browser reports commentary after text", () => {
  for (const lag of [0, 2]) {
    const voiceEvents = [
      said(1_000, "'Kay, let's seee. Hmm-hmm. Come on. Be nice to me. Ooh."),
      commentary(9_000),
      said(9_100, "Mmh. Mm-hm-mm-hm."),
      commentary(29_000),
      said(29_200, "Too-too, too..."),
      said(35_680, "0"),
      commentary(35_680 + lag),
    ];
    const scored = checkDelayedVoiceAnswer({ ...trial, voiceEvents });
    expect(scored.transcript).toEqual({ outcome: "matched", afterCallbackMs: 680 });
    expect(scored.playout).toEqual({ outcome: "matched", afterCallbackMs: 700 });
    const repeated = [...voiceEvents, said(36_680, "None at all.")];
    expect(checkDelayedVoiceAnswer({ ...trial, voiceEvents: repeated }).transcript.outcome).toBe(
      "mismatch",
    );
    const late = checkDelayedVoiceAnswer({ ...trial, voiceEvents, callbackAt: 35_800 });
    expect(late.playout.outcome).toBe("unverified");
    expect(late.transcript.outcome).toBe("unverified");
  }
});

test("preserves uncertainty about unfamiliar speech and rejects extras after the count", () => {
  for (const [text, outcome] of [
    ["Um. Okay. Stay there. [hum]", "matched"],
    ["Okay. Hmm. No.", "early"],
    ["I might have found something.", "unverified"],
  ] as const) {
    const playout = [{ at: 1_500, text }, ...trial.playout.slice(1)];
    expect(checkDelayedVoiceAnswer({ ...trial, playout }).playout.outcome).toBe(outcome);
  }
  for (const text of ["What were you expecting?", "Let me check."]) {
    const playout = [...trial.playout, { at: 37_100, text }];
    expect(checkDelayedVoiceAnswer({ ...trial, playout }).playout.outcome).toBe("mismatch");
  }
});

test("a cue before send does not backdate the next word, even if confirmation comes later", () => {
  for (const [before, after, expected] of [
    ["Hmm.", " Zero.", { outcome: "matched", afterCallbackMs: 680 }],
    ["No.", " Zero.", { outcome: "early" }],
    ["Ze", "ro.", { outcome: "unverified" }],
  ] as const) {
    const score = checkDelayedVoiceAnswer({
      ...trial,
      voiceEvents: [
        commentary(9_000),
        commentary(29_000),
        said(34_900, before),
        said(35_680, after),
        commentary(35_682),
      ],
    }).transcript;
    expect(score).toEqual(expected);
  }
});

test("a clock that runs backward invalidates only the affected evidence", () => {
  const voiceEvents = [
    ...trial.voiceEvents.slice(0, -2),
    said(35_500, "Hmm."),
    said(34_900, "Zero."),
  ];
  const transcript = checkDelayedVoiceAnswer({ ...trial, voiceEvents });
  expect(transcript.transcript.outcome).toBe("unverified");
  expect(transcript.playout.outcome).toBe("matched");
  const playout = [{ at: 36_000, text: "Hmm." }, ...trial.playout];
  const audio = checkDelayedVoiceAnswer({ ...trial, playout });
  expect(audio.transcript.outcome).toBe("matched");
  expect(audio.playout.outcome).toBe("unverified");
});
