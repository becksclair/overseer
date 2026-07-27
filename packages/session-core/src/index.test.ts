import { describe, expect, test } from "bun:test";
import { parseEventEnvelope, type EventEnvelope } from "@overseer/protocol";
import { initialSessionState, reduceSession, replaySession } from "./index.ts";

function event(sequence: number, value: Record<string, unknown>): EventEnvelope {
  return parseEventEnvelope({
    protocolVersion: 1,
    sessionId: "session-1",
    provider: "openai",
    connectionEpoch: 1,
    eventId: `event-${sequence}`,
    source: "system",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-27T10:00:00.000Z",
    sequence,
    ...value,
  });
}

describe("session reducer", () => {
  test("replays finalized turns and task lifecycle deterministically", () => {
    const events = [
      event(1, { type: "SessionReady", payload: { owner: "android", resumed: false } }),
      event(2, { type: "UserTurnFinal", payload: { turnId: "turn-1", text: "Do it" } }),
      event(3, { type: "TaskAccepted", taskId: "task-1", payload: { title: "Work" } }),
      event(4, { type: "TaskProgress", taskId: "task-1", payload: { message: "Started" } }),
      event(5, { type: "TaskCompleted", taskId: "task-1", payload: { summary: "Done" } }),
    ];
    const first = replaySession("session-1", "openai", events);
    const second = replaySession("session-1", "openai", events);
    expect(first).toEqual(second);
    expect(first.turns).toHaveLength(1);
    expect(first.tasks["task-1"]?.status).toBe("completed");
  });

  test("ignores duplicate delivery and rejects a gap", () => {
    const ready = event(1, { type: "SessionReady", payload: { owner: "android", resumed: false } });
    const state = reduceSession(initialSessionState("session-1", "openai"), ready);
    expect(reduceSession(state, ready)).toBe(state);
    expect(() =>
      reduceSession(
        state,
        event(3, {
          type: "UserTurnFinal",
          payload: { turnId: "turn-1", text: "gap" },
        }),
      ),
    ).toThrow("Sequence gap");
  });

  test("deletion removes replayable history and records a tombstoned state", () => {
    const state = replaySession("session-1", "openai", [
      event(1, { type: "UserTurnFinal", payload: { turnId: "turn-1", text: "delete me" } }),
      event(2, {
        type: "HistoryDeleted",
        payload: { scope: "session", targetSessionId: "session-1" },
      }),
    ]);
    expect(state.turns).toEqual([]);
    expect(state.status).toBe("deleted");
    expect(state.deletedAt).toBeDefined();
  });

  test("terminal tasks reject later mutations", () => {
    const terminals = [
      { type: "TaskCompleted", payload: { summary: "Done" } },
      { type: "TaskFailed", payload: { code: "failed", message: "No", retryable: false } },
      { type: "TaskCancelled", payload: { reason: "Stopped" } },
    ];
    const mutations = [
      { type: "TaskProgress", payload: { message: "Late" } },
      {
        type: "TaskQuestion",
        payload: {
          questionId: "q-1",
          prompt: "Late?",
          questions: [{ header: "Timing", question: "Late?", options: [] }],
        },
      },
      { type: "TaskApprovalRequired", payload: { approvalId: "a-1", prompt: "Late?" } },
      {
        type: "TaskArtifact",
        payload: { artifactId: "artifact-1", kind: "file", uri: "/tmp/late" },
      },
    ];
    for (const terminal of terminals) {
      const finalized = replaySession("session-1", "openai", [
        event(1, { type: "TaskAccepted", taskId: "task-1", payload: { title: "Work" } }),
        event(2, { ...terminal, taskId: "task-1" }),
      ]);
      for (const mutation of mutations) {
        expect(() => reduceSession(finalized, event(3, { ...mutation, taskId: "task-1" }))).toThrow(
          "cannot mutate terminal task",
        );
      }
    }
  });

  test("rejects TaskAccepted for an existing task before and after termination", () => {
    const accepted = reduceSession(
      initialSessionState("session-1", "openai"),
      event(1, { type: "TaskAccepted", taskId: "task-1", payload: { title: "Work" } }),
    );
    expect(() =>
      reduceSession(
        accepted,
        event(2, { type: "TaskAccepted", taskId: "task-1", payload: { title: "Replace" } }),
      ),
    ).toThrow("cannot replace existing task");
    const completed = reduceSession(
      accepted,
      event(2, { type: "TaskCompleted", taskId: "task-1", payload: { summary: "Done" } }),
    );
    expect(() =>
      reduceSession(
        completed,
        event(3, { type: "TaskAccepted", taskId: "task-1", payload: { title: "Restart" } }),
      ),
    ).toThrow("cannot replace existing task");
  });
});
