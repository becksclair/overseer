import { expect, test } from "bun:test";
import { AcceptanceTaskEventProjection } from "./acceptance-task-events.ts";

type TaskEventInput = Parameters<AcceptanceTaskEventProjection["record"]>[0];
const taskEvent = (sequence: number, type: TaskEventInput["type"], taskId = "task-1") => ({
  sequence,
  type,
  taskId,
});

test("projects content-free task events, deduplicates replay, and preserves exact resume", () => {
  const projection = new AcceptanceTaskEventProjection();
  projection.record(taskEvent(1, "TaskAccepted"));
  projection.record(taskEvent(2, "TaskApprovalRequired"));
  projection.record(taskEvent(2, "TaskApprovalRequired"));
  projection.record(taskEvent(3, "TaskCompleted"));
  projection.record(taskEvent(4, "AssistantTurnFinal"));

  expect(projection.snapshot()).toEqual([
    { type: "TaskAccepted", taskId: "task-1", sequence: 1 },
    { type: "TaskApprovalRequired", taskId: "task-1", sequence: 2 },
    { type: "TaskCompleted", taskId: "task-1", sequence: 3 },
  ]);
  const copy = projection.snapshot();
  copy.pop();
  expect(projection.snapshot()).toHaveLength(3);
});

test("clears only when a new voice session explicitly fences the projection", () => {
  const projection = new AcceptanceTaskEventProjection();
  projection.record(taskEvent(7, "TaskAccepted", "old-task"));
  expect(projection.snapshot()).toHaveLength(1);
  projection.clearForNewVoiceSession();
  expect(projection.snapshot()).toEqual([]);
});
