import { describe, expect, test } from "bun:test";
import {
  consumeVoiceNativeConfirmation,
  emptyVoiceNativeState,
  markVoiceNativePlaybackEnded,
  markVoiceNativeSpeechEpoch,
  parseVoiceNativeConfirmation,
  receiveVoiceNativePending,
  type VoiceNativeFence,
} from "./voice-native.ts";

const fence: VoiceNativeFence = {
  requestId: "q-1",
  taskId: "task-1",
  sessionId: "session-1",
  connectionEpoch: 1,
  providerGeneration: 2,
  threadGeneration: 3,
  contextEpoch: 4,
  owner: "desktop",
};

test("confirmation grammar is literal and excludes generic yes/no", () => {
  expect(parseVoiceNativeConfirmation("confirm answer.")).toEqual({ kind: "confirm_answer" });
  expect(parseVoiceNativeConfirmation("yes")).toBeUndefined();
  expect(parseVoiceNativeConfirmation("approve")).toBeUndefined();
});

test("question draft arms only after playback and a fresh speech epoch", () => {
  let state = receiveVoiceNativePending(emptyVoiceNativeState(), {
    kind: "question",
    fence,
    draft: { kind: "question", answers: [["Desktop"]] },
  });
  state = markVoiceNativePlaybackEnded(state, 5);
  expect(state.armed).toBe(false);
  state = markVoiceNativeSpeechEpoch(state, 5);
  expect(state.armed).toBe(false);
  state = markVoiceNativeSpeechEpoch(state, 6);
  expect(state.armed).toBe(true);
  const consumed = consumeVoiceNativeConfirmation(state, fence, "confirm answer");
  expect(consumed.confirmation).toEqual({ kind: "confirm_answer" });
  expect(consumed.state.pending).toBeUndefined();
});

test("stale, replacement, and cross-owner confirmation fail closed", () => {
  let state = receiveVoiceNativePending(emptyVoiceNativeState(), {
    kind: "approval",
    fence,
    draft: { kind: "approval", decision: "approve" },
  });
  state = markVoiceNativeSpeechEpoch(markVoiceNativePlaybackEnded(state, 1), 2);
  expect(
    consumeVoiceNativeConfirmation(state, { ...fence, owner: "android" }, "confirm approval")
      .confirmation,
  ).toBeUndefined();
  expect(consumeVoiceNativeConfirmation(state, fence, "confirm approval").confirmation).toEqual({
    kind: "confirm_approval",
  });
});

describe("approval grammar", () => {
  test("does not accept question confirmation", () => {
    let state = receiveVoiceNativePending(emptyVoiceNativeState(), {
      kind: "approval",
      fence,
      draft: { kind: "approval", decision: "deny" },
    });
    state = markVoiceNativeSpeechEpoch(markVoiceNativePlaybackEnded(state, 1), 2);
    expect(
      consumeVoiceNativeConfirmation(state, fence, "confirm answer").confirmation,
    ).toBeUndefined();
  });
});
