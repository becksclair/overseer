import { expect, test } from "bun:test";
import {
  actionApprovalControlMessageSchema,
  isDaemonApprovalId,
  type CodingApproval,
  ownCardTitle,
} from "./index.ts";

const APPROVAL_UUID = "00000000-0000-4000-8000-000000000001";
const JOB_UUID = "00000000-0000-4000-8000-000000000002";
const RULE_UUID = "00000000-0000-4000-8000-000000000003";

const envelope = (approval: unknown) => ({
  type: "action.approval" as const,
  sessionId: "session-synthetic",
  connectionEpoch: 1,
  approval,
});

const baseCoding = {
  state: "pending" as const,
  taskId: "task-synthetic",
  approvalId: `daemon:coding:${APPROVAL_UUID}`,
  expiresAt: 1_900_000_000_000,
  reason: "Untrusted tool output preceded this coding request.",
  target: {
    projectId: "project-synthetic",
    instanceId: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
  },
};

test("recognizes daemon approval IDs including watch and coding prefixes", () => {
  expect(isDaemonApprovalId(`daemon:watch:${APPROVAL_UUID}`)).toBe(true);
  expect(isDaemonApprovalId(`daemon:coding:${APPROVAL_UUID}`)).toBe(true);
  expect(isDaemonApprovalId("t3:approval-1")).toBe(false);
});

test("keeps existing watch pending, resolved, and null action.approval frames unchanged", () => {
  const pendingWatch = {
    state: "pending",
    approvalId: `daemon:watch:${APPROVAL_UUID}`,
    tool: "remove_watch_rule",
    args: { ruleId: RULE_UUID },
    taskId: "task-watch",
    ruleName: "Synthetic watch rule",
    reason: "Stop this rule from matching future events.",
    expiresAt: 1_900_000_000_000,
  } as const;
  expect(actionApprovalControlMessageSchema.parse(envelope(pendingWatch)).approval).toEqual(
    pendingWatch,
  );

  for (const outcome of ["removed", "absent", "denied", "failed", "indeterminate"] as const) {
    const resolvedWatch = {
      state: "resolved",
      approvalId: `daemon:watch:${APPROVAL_UUID}`,
      tool: "remove_watch_rule",
      args: { ruleId: RULE_UUID },
      outcome,
    } as const;
    expect(actionApprovalControlMessageSchema.parse(envelope(resolvedWatch)).approval).toEqual(
      resolvedWatch,
    );
  }

  expect(actionApprovalControlMessageSchema.parse(envelope(null)).approval).toBeNull();
});

const delegate = {
  ...baseCoding,
  tool: "delegate_coding",
  args: { task: "  Fix\ntests  " },
} satisfies CodingApproval;
const steer = {
  ...baseCoding,
  target: { projectId: "project", instanceId: "claudeAgent", model: "haiku" },
  tool: "coding_steer",
  args: { jobId: JOB_UUID, message: "Check  again\n" },
} satisfies CodingApproval;
const cancel = {
  ...baseCoding,
  tool: "coding_cancel",
  args: { jobId: JOB_UUID },
} satisfies CodingApproval;

test("round-trips each coding action including job IDs, effort and exact text", () => {
  for (const card of [delegate, steer, cancel]) {
    expect(actionApprovalControlMessageSchema.parse(envelope(card)).approval).toEqual(card);
  }
});

test("instruction and follow-up must contain visible text, up to 8,000 characters", () => {
  for (const [value, valid] of [
    ["x", true],
    ["a".repeat(8000), true],
    ["", false],
    ["a".repeat(8001), false],
    ["\u200d", false],
    ["a\u202eb", false],
    ["你好 👨‍👦", true],
  ] as const) {
    for (const frame of [
      { ...delegate, args: { task: value } },
      { ...steer, args: { ...steer.args, message: value } },
    ])
      expect(actionApprovalControlMessageSchema.safeParse(envelope(frame)).success).toBe(valid);
  }
});

test("coding permissions are pending only and strict about names, IDs, target and arguments", () => {
  for (const card of [
    ...[delegate, cancel].map(({ tool, args }) => ({
      state: "resolved",
      approvalId: delegate.approvalId,
      tool,
      args,
      outcome: "denied",
    })),
    { ...delegate, approvalId: "daemon:coding:not-a-uuid" },
    { ...delegate, approvalId: "daemon:coding:" },
    { ...delegate, approvalId: `daemon:watch:${APPROVAL_UUID}` },
    { ...cancel, tool: "coding_status" },
    { ...delegate, args: steer.args },
    { ...delegate, args: { task: "Fix", extra: true } },
    { ...steer, args: { ...steer.args, jobId: "invalid" } },
    { ...steer, args: cancel.args },
    { ...cancel, args: { jobId: "invalid" } },
    { ...cancel, args: steer.args },
    { ...delegate, target: { ...baseCoding.target, reasoningEffort: "" } },
    { ...delegate, target: { ...baseCoding.target, extra: true } },
    { ...delegate, target: { ...baseCoding.target, projectId: "abc\n123" } },
    { ...delegate, extra: "unexpected" },
    { ...delegate, reason: "" },
    { ...delegate, expiresAt: 0 },
  ])
    expect(actionApprovalControlMessageSchema.safeParse(envelope(card)).success).toBe(false);

  const watch = {
    state: "pending",
    approvalId: delegate.approvalId,
    tool: "remove_watch_rule",
    args: { ruleId: RULE_UUID },
    taskId: "one",
    ruleName: "Rule",
    reason: "Reason",
    expiresAt: baseCoding.expiresAt,
  };
  expect(actionApprovalControlMessageSchema.safeParse(envelope(watch)).success).toBe(false);
});

test("only Overseer's own tools get its plain titles", () => {
  expect(ownCardTitle({ plugin: "Overseer", mcpTool: "ask_to_buy" })).toBe("Buy this?");
  expect(ownCardTitle({ plugin: "overseer", mcpTool: "ask_to_buy" })).toBeUndefined();
  expect(ownCardTitle({ plugin: "shop-connector", mcpTool: "ask_to_buy" })).toBeUndefined();
});
