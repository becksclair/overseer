import { describe, expect, test } from "bun:test";
import { parseCommandEnvelope, parseEventEnvelope } from "./index.ts";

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
