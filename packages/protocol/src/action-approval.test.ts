import { expect, test } from "bun:test";
import {
  actionApprovalControlMessageSchema,
  isDaemonApprovalId,
  type ActionApproval,
  type CodingApproval,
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
  };
  expect(actionApprovalControlMessageSchema.parse(envelope(pendingWatch)).approval).toEqual(
    pendingWatch as ActionApproval,
  );

  for (const outcome of ["removed", "absent", "denied", "failed", "indeterminate"] as const) {
    const resolvedWatch = {
      state: "resolved",
      approvalId: `daemon:watch:${APPROVAL_UUID}`,
      tool: "remove_watch_rule",
      args: { ruleId: RULE_UUID },
      outcome,
    };
    expect(actionApprovalControlMessageSchema.parse(envelope(resolvedWatch)).approval).toEqual(
      resolvedWatch as ActionApproval,
    );
  }

  expect(actionApprovalControlMessageSchema.parse(envelope(null)).approval).toBeNull();
});

test("parses pending delegate_coding, coding_steer, and coding_cancel approvals with exact args", () => {
  const exactTask = "  Fix  indentation\n\tand keep trailing spaces  ";
  const exactMessage = "  Run tests\n  twice  ";

  const delegate = actionApprovalControlMessageSchema.parse(
    envelope({
      ...baseCoding,
      tool: "delegate_coding",
      args: { task: exactTask },
    }),
  ).approval;
  expect(delegate).toEqual({
    ...baseCoding,
    tool: "delegate_coding",
    args: { task: exactTask },
  });

  const targetWithoutEffort = {
    projectId: "project-synthetic",
    instanceId: "codex",
    model: "gpt-6.3-astra",
  };
  const steer = actionApprovalControlMessageSchema.parse(
    envelope({
      ...baseCoding,
      target: targetWithoutEffort,
      tool: "coding_steer",
      args: { jobId: JOB_UUID, message: exactMessage },
    }),
  ).approval;
  expect(steer).toEqual({
    ...baseCoding,
    target: targetWithoutEffort,
    tool: "coding_steer",
    args: { jobId: JOB_UUID, message: exactMessage },
  });

  const cancel = actionApprovalControlMessageSchema.parse(
    envelope({
      ...baseCoding,
      tool: "coding_cancel",
      args: { jobId: JOB_UUID },
    }),
  ).approval;
  expect(cancel).toEqual({
    ...baseCoding,
    tool: "coding_cancel",
    args: { jobId: JOB_UUID },
  });

  // Verify CodingApproval narrows cleanly by discriminated tool.
  const coding: CodingApproval = delegate as CodingApproval;
  if (coding.tool === "delegate_coding") {
    expect(coding.args.task).toBe(exactTask);
  } else {
    throw new Error("Expected delegate_coding");
  }
});

test("enforces exact 1-8000 character text bounds on delegate_coding and coding_steer", () => {
  const minText = "x";
  const maxText = "a".repeat(8_000);
  const tooLong = "a".repeat(8_001);

  for (const text of [minText, maxText]) {
    expect(
      actionApprovalControlMessageSchema.parse(
        envelope({ ...baseCoding, tool: "delegate_coding", args: { task: text } }),
      ).approval,
    ).toMatchObject({ tool: "delegate_coding", args: { task: text } });

    expect(
      actionApprovalControlMessageSchema.parse(
        envelope({ ...baseCoding, tool: "coding_steer", args: { jobId: JOB_UUID, message: text } }),
      ).approval,
    ).toMatchObject({ tool: "coding_steer", args: { jobId: JOB_UUID, message: text } });
  }

  for (const bad of ["", tooLong]) {
    expect(() =>
      actionApprovalControlMessageSchema.parse(
        envelope({ ...baseCoding, tool: "delegate_coding", args: { task: bad } }),
      ),
    ).toThrow();
    expect(() =>
      actionApprovalControlMessageSchema.parse(
        envelope({ ...baseCoding, tool: "coding_steer", args: { jobId: JOB_UUID, message: bad } }),
      ),
    ).toThrow();
  }
});

test("rejects resolved coding approvals, invalid IDs, mismatched tool args, and unknown fields", () => {
  const invalidCases: unknown[] = [
    // Pending-only: resolved coding approvals are not part of the wire contract.
    {
      state: "resolved",
      approvalId: `daemon:coding:${APPROVAL_UUID}`,
      tool: "delegate_coding",
      args: { task: "Fix tests" },
      outcome: "denied",
    },
    {
      state: "resolved",
      approvalId: `daemon:coding:${APPROVAL_UUID}`,
      tool: "coding_cancel",
      args: { jobId: JOB_UUID },
      outcome: "denied",
    },
    // Coding approvalId must be daemon:coding:<uuid>.
    {
      ...baseCoding,
      approvalId: "daemon:coding:not-a-uuid",
      tool: "delegate_coding",
      args: { task: "Fix tests" },
    },
    {
      ...baseCoding,
      approvalId: "daemon:coding:",
      tool: "delegate_coding",
      args: { task: "Fix tests" },
    },
    {
      ...baseCoding,
      approvalId: `daemon:watch:${APPROVAL_UUID}`,
      tool: "delegate_coding",
      args: { task: "Fix tests" },
    },
    {
      state: "pending",
      approvalId: `daemon:coding:${APPROVAL_UUID}`,
      tool: "remove_watch_rule",
      args: { ruleId: RULE_UUID },
      taskId: "task-1",
      ruleName: "Rule",
      reason: "Reason",
      expiresAt: 1_900_000_000_000,
    },
    // coding_status is never gated on the approval card.
    {
      ...baseCoding,
      tool: "coding_status",
      args: { jobId: JOB_UUID },
    },
    // Mismatched or invalid args per tool.
    {
      ...baseCoding,
      tool: "delegate_coding",
      args: { jobId: JOB_UUID, message: "Wrong args" },
    },
    {
      ...baseCoding,
      tool: "delegate_coding",
      args: { task: "Fix", extra: true },
    },
    {
      ...baseCoding,
      tool: "coding_steer",
      args: { jobId: "not-a-uuid", message: "Follow up" },
    },
    {
      ...baseCoding,
      tool: "coding_steer",
      args: { jobId: JOB_UUID },
    },
    {
      ...baseCoding,
      tool: "coding_cancel",
      args: { jobId: "not-a-uuid" },
    },
    {
      ...baseCoding,
      tool: "coding_cancel",
      args: { jobId: JOB_UUID, message: "Unexpected" },
    },
    // Invalid target or extra fields.
    {
      ...baseCoding,
      target: { ...baseCoding.target, reasoningEffort: "" },
      tool: "delegate_coding",
      args: { task: "Fix" },
    },
    {
      ...baseCoding,
      target: { ...baseCoding.target, extra: "nope" },
      tool: "delegate_coding",
      args: { task: "Fix" },
    },
    {
      ...baseCoding,
      extra: "nope",
      tool: "delegate_coding",
      args: { task: "Fix" },
    },
    {
      ...baseCoding,
      reason: "",
      tool: "delegate_coding",
      args: { task: "Fix" },
    },
    {
      ...baseCoding,
      expiresAt: 0,
      tool: "delegate_coding",
      args: { task: "Fix" },
    },
  ];

  for (const invalid of invalidCases) {
    expect(() => actionApprovalControlMessageSchema.parse(envelope(invalid))).toThrow();
  }
});
