import { expect, test } from "bun:test";
import {
  actionApprovalControlMessageSchema,
  isDaemonApprovalId,
  codingInstructionSchema,
  ownCardTitle,
  SUPPORTED_VOICE_LOCALES,
} from "./index.ts";

const APPROVAL_UUID = "00000000-0000-4000-8000-000000000001";
const RULE_UUID = "00000000-0000-4000-8000-000000000003";

const envelope = (approval: unknown) => ({
  type: "action.approval" as const,
  sessionId: "session-synthetic",
  connectionEpoch: 1,
  approval,
});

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
    expect(codingInstructionSchema.safeParse(value).success).toBe(valid);
  }
});

test("only Overseer's own tools get its plain titles", () => {
  expect(ownCardTitle({ plugin: "Overseer", mcpTool: "ask_to_buy" }, "en")).toBe("Buy this?");
  expect(ownCardTitle({ plugin: "overseer", mcpTool: "ask_to_buy" }, "en")).toBeUndefined();
  expect(ownCardTitle({ plugin: "shop-connector", mcpTool: "ask_to_buy" }, "en")).toBeUndefined();
});

test("Overseer's own cards ask in the owner's language, whatever the tool", () => {
  for (const mcpTool of [
    "ask_to_buy",
    "place_outbound_phone_errand",
    "js",
    "delete_reminder",
    "update_standing_instruction",
    "delete_standing_instruction",
    "something_new",
    "toString",
  ]) {
    const titles = SUPPORTED_VOICE_LOCALES.map((language) =>
      ownCardTitle({ plugin: "Overseer", mcpTool }, language),
    );
    for (const title of titles) expect(title).toEndWith("?");
    expect(new Set(titles).size).toBe(SUPPORTED_VOICE_LOCALES.length);
  }
});
