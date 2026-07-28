import { describe, expect, test } from "bun:test";
import {
  DEFAULT_VOICE_SETTINGS,
  defaultSettingsRecordSchema,
  parseCommandEnvelope,
  parseEventEnvelope,
  selectableVoiceSettingsSchema,
  voiceSettingsSchema,
} from "./index.ts";

const base = {
  protocolVersion: 1,
  sessionId: "session-1",
  provider: "openai",
  connectionEpoch: 1,
  eventId: "message-1",
  source: "android",
  ingestionPolicy: "eligible",
  createdAt: "2026-07-27T10:00:00.000Z",
} as const;

describe("protocol envelopes", () => {
  test("accepts a versioned client command without a sequence", () => {
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "command-1",
        type: "SessionResume",
        payload: { afterSequence: 4 },
      }).type,
    ).toBe("SessionResume");
  });

  test("rejects a client-assigned event sequence", () => {
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "command-1",
        sequence: 5,
        type: "SessionStart",
        payload: {},
      }),
    ).toThrow();
  });

  test("accepts a server event with a positive sequence", () => {
    expect(
      parseEventEnvelope({
        ...base,
        sequence: 1,
        type: "SessionReady",
        payload: { owner: "android", resumed: false },
      }).sequence,
    ).toBe(1);
  });

  test("rejects consult traffic marked ingestion-eligible", () => {
    expect(() =>
      parseEventEnvelope({
        ...base,
        source: "consult",
        sequence: 1,
        type: "AssistantTurnFinal",
        payload: { turnId: "turn-1", text: "private consultation" },
      }),
    ).toThrow("Consult traffic must be excluded from ingestion");
  });

  test("requires task identity on task steering, cancellation, approval, and questions", () => {
    for (const command of [
      { type: "TaskSteer", payload: { instruction: "Go" } },
      { type: "TaskCancel", payload: {} },
      {
        type: "ApprovalRespond",
        payload: { approvalId: "approval-1", decision: "approve" },
      },
      {
        type: "QuestionRespond",
        payload: { questionId: "question-1", answers: [["yes"]] },
      },
    ]) {
      expect(() =>
        parseCommandEnvelope({ ...base, ...command, commandId: `command-${command.type}` }),
      ).toThrow("requires taskId");
    }
  });

  test("requires exact positive Reset generation and context preconditions", () => {
    expect(
      parseCommandEnvelope({
        ...base,
        commandId: "reset-1",
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      }),
    ).toMatchObject({
      type: "SessionReset",
      payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    });
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "reset-invalid",
        type: "SessionReset",
        payload: { expectedThreadGeneration: 0, expectedContextEpoch: 1 },
      }),
    ).toThrow();
    expect(() =>
      parseCommandEnvelope({
        ...base,
        commandId: "reset-with-thread",
        type: "SessionReset",
        payload: {
          expectedThreadGeneration: 1,
          expectedContextEpoch: 1,
          replacementThreadId: "caller-controlled",
        },
      }),
    ).toThrow();
  });

  test("preserves ordered structured operator questions and answers", () => {
    const command = parseCommandEnvelope({
      ...base,
      commandId: "question-command",
      taskId: "task-1",
      type: "QuestionRespond",
      payload: { questionId: "question-1", answers: [["A", "B"], ["custom answer"]] },
    });
    expect(command.payload).toEqual({
      questionId: "question-1",
      answers: [["A", "B"], ["custom answer"]],
    });
  });
});

describe("voice settings contract", () => {
  test("accepts the provider-native default and both turn-detection shapes", () => {
    expect(selectableVoiceSettingsSchema.parse(DEFAULT_VOICE_SETTINGS)).toEqual(
      DEFAULT_VOICE_SETTINGS,
    );
    expect(
      selectableVoiceSettingsSchema.parse({
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          audio: {
            input: {
              noise_reduction: { type: "far_field" },
              turn_detection: { type: "semantic_vad", eagerness: "high" },
            },
          },
        },
      }).realtime.audio.input,
    ).toEqual({
      noise_reduction: { type: "far_field" },
      turn_detection: { type: "semantic_vad", eagerness: "high" },
    });
  });

  test("rejects crossed VAD fields, out-of-range thresholds, and arbitrary identifiers", () => {
    for (const settings of [
      {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "invented-realtime" },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        operator: { thinking_effort: "ultra" },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          audio: {
            input: {
              noise_reduction: null,
              turn_detection: { type: "server_vad", threshold: 1.1 },
            },
          },
        },
      },
      {
        ...DEFAULT_VOICE_SETTINGS,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          audio: {
            input: {
              noise_reduction: null,
              turn_detection: { type: "semantic_vad", eagerness: "low", threshold: 0.5 },
            },
          },
        },
      },
    ])
      expect(() => selectableVoiceSettingsSchema.parse(settings)).toThrow();
  });

  test("loads a legacy persisted realtime model but does not accept it as a new choice", () => {
    const legacy = {
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, model: "gpt-realtime" },
    };
    expect(voiceSettingsSchema.parse(legacy).realtime.model).toBe("gpt-realtime");
    expect(() => selectableVoiceSettingsSchema.parse(legacy)).toThrow(
      "Realtime model is not selectable",
    );
  });

  test("validates the shared daemon response shape", () => {
    expect(
      defaultSettingsRecordSchema.parse({ revision: 1, settings: DEFAULT_VOICE_SETTINGS }),
    ).toEqual({ revision: 1, settings: DEFAULT_VOICE_SETTINGS });
  });
});
