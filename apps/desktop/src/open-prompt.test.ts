import { expect, test } from "bun:test";
import type { EventEnvelope } from "@overseer/protocol";
import { openPrompt, type OpenPrompt } from "./open-prompt.ts";

const event = (type: string, taskId: string, payload: object = {}) =>
  ({ type, taskId, payload }) as unknown as EventEnvelope & OpenPrompt;
const asks = event("TaskQuestion", "one", { questionId: "q1" });
const needsApproval = event("TaskApprovalRequired", "one", { approvalId: "a1" });
const accepted = event("TaskAccepted", "one");

test("what still waits for the owner is found again after a restart", () => {
  expect(openPrompt([accepted, asks])).toBe(asks);
  expect(openPrompt([accepted, needsApproval])).toBe(needsApproval);
  expect(openPrompt([asks, event("TaskProgress", "two"), event("TaskCompleted", "two")])).toBe(
    asks,
  );
  expect(openPrompt([asks, needsApproval])).toBe(needsApproval);
});

test("nothing waits once the work went on or ended, or when the daemon sends a card", () => {
  for (const type of ["TaskProgress", "TaskCompleted", "TaskFailed", "TaskCancelled"])
    expect(openPrompt([accepted, asks, event(type, "one")])).toBeUndefined();
  const card = event("TaskApprovalRequired", "one", { approvalId: "daemon:reminder:1" });
  expect(openPrompt([accepted, card])).toBeUndefined();
  expect(openPrompt([])).toBeUndefined();
});
