import { expect, test } from "bun:test";
import { readAnswer } from "./conversation-answer.ts";

const schema = { parse: (input: unknown) => input };

test("a refused read says how the daemon refused it", async () => {
  expect(await readAnswer(Promise.resolve({ available: true, body: "page" }), schema)).toBe("page");
  const refused = { available: false, reason: "This position is gone", status: 409 } as const;
  await expect(readAnswer(Promise.resolve(refused), schema)).rejects.toMatchObject({
    message: "This position is gone",
    code: "HTTP_409",
  });
});

test("a daemon that is out of reach gave no answer", async () => {
  const away = { available: false, reason: "Connection refused" } as const;
  const error = await readAnswer(Promise.resolve(away), schema).catch((failure) => failure);
  expect(error).toEqual(new Error("Connection refused"));
  expect(error).not.toHaveProperty("code");
});
