import type { ApprovalFileRequest } from "@overseer/protocol";
import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createApprovalFiles } from "./approval-files.ts";

ownClock();

const approvalId = "daemon:plugin:11111111-1111-4111-8111-111111111111";

test("a file is put together from its parts, and a refusal says why", async () => {
  const asked: [number, number][] = [];
  const parts = [
    { data: btoa("pic"), nextOffset: 3 },
    { data: btoa("ture") },
    { reason: "This file is no longer waiting for approval." },
  ];
  const files = createApprovalFiles({
    sessionId: () => "session-1",
    async send({ requestId, index, offset }: ApprovalFileRequest) {
      asked.push([index, offset]);
      const reply = { type: "approval.file.response", ...parts.shift() };
      files.handleMessage({ ...reply, requestId: "another request" });
      expect(files.handleMessage({ ...reply, requestId })).toBeTrue();
      return { sent: true };
    },
  });
  expect(new TextDecoder().decode(await files.load(approvalId, 1))).toBe("picture");
  expect(asked).toEqual([
    [1, 0],
    [1, 3],
  ]);
  await expect(files.load(approvalId, 1)).rejects.toThrow("no longer waiting");
  expect(files.handleMessage({ type: "btw.result" })).toBeFalse();
});

test("a file that cannot be asked for fails at once", async () => {
  const files = createApprovalFiles({
    sessionId: () => "session-1",
    send: async () => ({ sent: false, reason: "control is disconnected" }),
  });
  await expect(files.load(approvalId, 0)).rejects.toThrow("control is disconnected");
});
