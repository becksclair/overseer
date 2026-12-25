import { expect, test } from "bun:test";
import type { EventEnvelope } from "@overseer/protocol";
import { createLastAnswer, openPrompt, type OpenPrompt } from "./open-prompt.ts";

const event = (type: string, taskId: string, payload: object = {}) =>
  ({ type, taskId, payload }) as unknown as EventEnvelope & OpenPrompt;
const asks = event("TaskQuestion", "one", { questionId: "q1" });
const needsApproval = event("TaskApprovalRequired", "one", { approvalId: "a1" });
const accepted = event("TaskAccepted", "one");

test("what still waits for the owner is found again after a restart", () => {
  expect(openPrompt([accepted, asks])).toBe(asks);
  expect(openPrompt([accepted, needsApproval])).toBe(needsApproval);
  expect(openPrompt([asks, event("TaskCompleted", "two")])).toBe(asks);
  expect(openPrompt([asks, needsApproval])).toBe(needsApproval);
  // What she still does meanwhile is no answer.
  expect(openPrompt([asks, event("TaskProgress", "one")])).toBe(asks);
});

test("nothing waits once the request ended or began anew, or when the daemon sends a card", () => {
  for (const type of ["TaskAccepted", "TaskCompleted", "TaskFailed", "TaskCancelled"])
    expect(openPrompt([accepted, asks, event(type, "one")])).toBeUndefined();
  const card = event("TaskApprovalRequired", "one", { approvalId: "daemon:reminder:1" });
  expect(openPrompt([accepted, card])).toBeUndefined();
  expect(openPrompt([])).toBeUndefined();
});

test("what this computer answered does not wait any more, also after a restart", () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  createLastAnswer(storage).set("q1");
  const answered = createLastAnswer(storage).get();
  expect(openPrompt([asks, event("TaskProgress", "one")], answered)).toBeUndefined();
  expect(openPrompt([asks, needsApproval], answered)).toBe(needsApproval);
});
