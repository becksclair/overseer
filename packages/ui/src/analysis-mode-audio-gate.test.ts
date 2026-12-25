import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createAnalysisModeAudioGate,
  type AnalysisAudioGatePhase,
} from "./analysis-mode-audio-gate.ts";

ownClock();

describe("createAnalysisModeAudioGate", () => {
  test("keeps startup greeting unmuted, closes after greeting finishes, pre-opens for readout, and fails open on exit", () => {
    const changes: Array<{ muted: boolean; phase: AnalysisAudioGatePhase }> = [];
    const gate = createAnalysisModeAudioGate({
      onMutedChange: (muted, phase) => changes.push({ muted, phase }),
    });

    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("open");

    // Enter Analysis Mode: open during greeting ("Analysis mode active.").
    gate.setActive(true);
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("greeting");

    gate.handleRealtimeEvent({ type: "session.started" });
    expect(gate.isMuted()).toBe(false);
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Analysis mode" });
    gate.handleSpeakingChanged("speaking");
    expect(gate.isMuted()).toBe(false);

    // Greeting completes -> gate closes to muted so stray breaths/fillers are silenced.
    gate.handleSpeakingChanged("listening");
    expect(gate.isMuted()).toBe(true);
    expect(gate.getPhase()).toBe("muted");

    // User asks a question while muted -> stays muted while Brain computes.
    gate.handleRealtimeEvent({ type: "session.input_audio.speech_started" });
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "Why?" });
    expect(gate.isMuted()).toBe(true);

    // Daemon pre-opens via analysis-mode.readout BEFORE first TTS packet arrives.
    expect(gate.allowReadout()).toBe(true);
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("readout");

    // Trailing input delta before first readout audio must NOT prematurely re-mute!
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "?" });
    gate.handleRealtimeEvent({ type: "session.input_audio.speech_started" });
    expect(gate.isMuted()).toBe(false);

    // Readout speaks cleanly, then returns to muted once LiveSpeakingState settles to listening.
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Camera was off." });
    gate.handleSpeakingChanged("speaking");
    expect(gate.isMuted()).toBe(false);
    gate.handleSpeakingChanged("listening");
    expect(gate.isMuted()).toBe(true);

    // Fallback: session.commentary.appended opens gate if control WS pre-open was missed.
    gate.handleRealtimeEvent({ type: "session.commentary.appended" });
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("readout");

    // Exit Analysis Mode always fails open immediately.
    gate.setActive(false);
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("open");
    expect(changes.at(-1)).toEqual({ muted: false, phase: "open" });
  });

  test("closes greeting when user starts speaking and closes readout on user barge-in after speech starts", () => {
    const gate = createAnalysisModeAudioGate();
    gate.setActive(true);
    expect(gate.isMuted()).toBe(false);

    // User speaks a question before greeting transcript arrives -> gate mutes immediately.
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "What time is it?" });
    expect(gate.isMuted()).toBe(true);

    // Readout opens, speaks, and user interrupts -> gate mutes for the interrupting question.
    gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" });
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "It is noon." });
    expect(gate.isMuted()).toBe(false);
    gate.handleRealtimeEvent({ type: "session.input_audio.speech_started" });
    expect(gate.isMuted()).toBe(true);

    // Reset always fails open.
    gate.reset();
    expect(gate.isMuted()).toBe(false);
    expect(gate.isActive()).toBe(false);
  });

  test("rejects stale and duplicate querySeq authorizations within the same epoch", () => {
    const gate = createAnalysisModeAudioGate();
    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "Question" });
    expect(gate.isMuted()).toBe(true);

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");

    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Speaking..." });
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("readout");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(false);

    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 3, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
  });

  test("handles cancel action cleanly without clipping a newer querySeq", () => {
    const gate = createAnalysisModeAudioGate();
    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "First" });
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "cancel" })).toBe(true);
    expect(gate.getPhase()).toBe("muted");
    expect(gate.isMuted()).toBe(true);

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "cancel" })).toBe(true);
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 3, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "cancel" })).toBe(false);
    expect(gate.getPhase()).toBe("readout");
    expect(gate.isMuted()).toBe(false);

    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Answer 3." });
    gate.allowReadout({ analysisEpoch: 1, querySeq: 3, action: "cancel" });
    expect(gate.getPhase()).toBe("readout");
  });

  test("S2: cancelled readout cannot reopen via commentary fallback, and delayed control open adopts speaking fallback without clearing sawSpeech", () => {
    const gate = createAnalysisModeAudioGate();
    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "Q1" });
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "cancel" })).toBe(true);
    expect(gate.getPhase()).toBe("muted");

    gate.handleRealtimeEvent({ type: "session.commentary.appended" });
    expect(gate.getPhase()).toBe("muted");
    expect(gate.isMuted()).toBe(true);

    gate.handleRealtimeEvent({ type: "session.commentary.appended" });
    expect(gate.getPhase()).toBe("readout");
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Answer 2." });
    gate.handleSpeakingChanged("speaking");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");

    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");
    expect(gate.isMuted()).toBe(true);

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 2, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");
  });

  test("handles analysisEpoch rollover, re-entry rejection of exited epoch, reconnects, and fail-open reset", () => {
    const gate = createAnalysisModeAudioGate();
    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "Q1" });
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 5, action: "open" })).toBe(true);
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "A1" });
    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");

    gate.setActive(false);
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("open");

    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "Q2" });
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 6, action: "open" })).toBe(false);
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 2, querySeq: 1, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "A2" });
    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");

    gate.handleRealtimeEvent({ type: "session.started" });
    expect(gate.getPhase()).toBe("greeting");
    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Active." });
    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");

    expect(gate.allowReadout({ analysisEpoch: 2, querySeq: 1, action: "open" })).toBe(false);
    expect(gate.allowReadout({ analysisEpoch: 2, querySeq: 2, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");

    gate.handleRealtimeEvent({ type: "session.output_transcript.delta", delta: "Done." });
    gate.handleSpeakingChanged("listening");
    expect(gate.getPhase()).toBe("muted");
    gate.handleRealtimeEvent({ type: "session.commentary.appended" });
    expect(gate.getPhase()).toBe("readout");

    gate.reset();
    expect(gate.isMuted()).toBe(false);
    expect(gate.getPhase()).toBe("open");
    gate.setActive(true);
    gate.handleRealtimeEvent({ type: "session.input_transcript.delta", delta: "New call" });
    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(true);
    expect(gate.getPhase()).toBe("readout");
  });

  test("closes greeting and readout idle windows automatically if no speech ever begins", async () => {
    const gate = createAnalysisModeAudioGate({
      greetingIdleTimeoutMs: 25,
      readoutIdleTimeoutMs: 25,
    });

    gate.setActive(true);
    expect(gate.isMuted()).toBe(false);
    await Bun.sleep(45);
    expect(gate.isMuted()).toBe(true);

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(true);
    expect(gate.isMuted()).toBe(false);
    await Bun.sleep(45);
    expect(gate.isMuted()).toBe(true);

    expect(gate.allowReadout({ analysisEpoch: 1, querySeq: 1, action: "open" })).toBe(false);

    gate.reset();
    expect(gate.isMuted()).toBe(false);
  });
});
