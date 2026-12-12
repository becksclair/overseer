import { expect, test } from "bun:test";
import { resumeThroughBridge, type NativeResume } from "./reminder-resume.ts";

const id = "0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d";
const rejecting =
  (code: string): NativeResume =>
  () =>
    Promise.reject(Object.assign(new Error("Request failed"), { code }));

test("sends exactly the shown ID and revision once", async () => {
  const calls: unknown[] = [];
  const result = await resumeThroughBridge(
    async (options) => void calls.push(options),
    true,
    id,
    4,
  );
  expect(result).toEqual({ ok: true });
  expect(calls).toEqual([{ reminderId: id, revision: 4 }]);
});

test("sends nothing while disconnected", async () => {
  const calls: unknown[] = [];
  const result = await resumeThroughBridge(
    async (options) => void calls.push(options),
    false,
    id,
    4,
  );
  expect(calls).toEqual([]);
  expect(result).toMatchObject({ ok: false, status: 503 });
});

test("an HTTP status is a definite refusal", async () => {
  for (const status of [400, 403, 404, 409, 410]) {
    expect(await resumeThroughBridge(rejecting(`HTTP_${status}`), true, id, 4)).toMatchObject({
      ok: false,
      status,
    });
  }
});

test("a native refusal before sending is definite", async () => {
  expect(await resumeThroughBridge(rejecting("INVALID_ARGUMENT"), true, id, 4)).toMatchObject({
    ok: false,
    status: 400,
  });
});

test("a transport failure is unknown, with no status, and is not retried", async () => {
  let calls = 0;
  const result = await resumeThroughBridge(
    () => {
      calls++;
      return Promise.reject(
        Object.assign(new Error("Request failed"), { code: "TRANSPORT_ERROR" }),
      );
    },
    true,
    id,
    4,
  );
  expect(calls).toBe(1);
  expect(result.ok).toBe(false);
  expect("status" in result).toBe(false);
});

test("a one-off whose time passed in flight gets the shared expired notice", async () => {
  const result = await resumeThroughBridge(rejecting("REMINDER_EXPIRED"), true, id, 4);
  expect(result).toMatchObject({ ok: false, status: 400 });
  expect(result.ok === false && result.message).toContain("dueAt has passed");
  expect(await resumeThroughBridge(rejecting("HTTP_400"), true, id, 4)).toMatchObject({
    ok: false,
    status: 400,
    message: "Overseer refused it",
  });
});
