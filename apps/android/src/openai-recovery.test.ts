import { expect, test } from "bun:test";
import { acknowledgeThenPresentRecoveredOpenAiResult } from "./openai-recovery.ts";

test("does not present a recovered result before its stable delivery is acknowledged", async () => {
  const order: string[] = [];
  await acknowledgeThenPresentRecoveredOpenAiResult(
    7,
    async () => {
      order.push("acknowledge-started");
      await Promise.resolve();
      order.push("acknowledged");
    },
    () => {
      order.push("presented");
      return true;
    },
  );
  expect(order).toEqual(["acknowledge-started", "acknowledged", "presented"]);

  let presented = false;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      7,
      async () => {
        throw new Error("stale delivery");
      },
      () => {
        presented = true;
        return true;
      },
    ),
  ).rejects.toThrow("stale delivery");
  expect(presented).toBeFalse();

  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      7,
      async () => {},
      () => {
        throw new Error("provider closed");
      },
    ),
  ).resolves.toEqual({ throughCursor: 7, presented: false });
});

test("does not expose a cursor advance when acknowledgement fails", async () => {
  let throughCursor = 4;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      5,
      async () => {
        throw new Error("control disconnected");
      },
      () => true,
    ).then((result) => {
      throughCursor = result.throughCursor;
    }),
  ).rejects.toThrow("control disconnected");
  expect(throughCursor).toBe(4);
});

test("presents once when a failed acknowledgement is redelivered", async () => {
  let throughCursor = 4;
  let presentations = 0;
  await expect(
    acknowledgeThenPresentRecoveredOpenAiResult(
      5,
      async () => {
        throw new Error("control disconnected");
      },
      () => {
        presentations += 1;
        return true;
      },
    ),
  ).rejects.toThrow("control disconnected");
  expect(presentations).toBe(0);

  const recovered = await acknowledgeThenPresentRecoveredOpenAiResult(
    5,
    async () => {},
    () => {
      presentations += 1;
      return true;
    },
  );
  throughCursor = recovered.throughCursor;
  expect({ throughCursor, presentations }).toEqual({ throughCursor: 5, presentations: 1 });
});
