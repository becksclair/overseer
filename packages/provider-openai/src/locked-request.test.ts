import { expect, test } from "bun:test";
import { onOwnClock } from "@overseer/test-support/clock";
import { createLockedRequestReader } from "./intent.ts";

const exchange = {
  passphrase: "twelve fourteen",
  turns: [
    { role: "user" as const, text: "[passphrase]. Check the ferry." },
    { role: "assistant" as const, text: "Anything else?" },
  ],
};
const answering = (text: string, status = "completed") =>
  (async () =>
    Response.json({
      status,
      output: [{ content: [{ type: "output_text", text }] }],
    })) as unknown as typeof fetch;
const read = (fetcher: typeof fetch) =>
  createLockedRequestReader({ apiKey: "fixture", fetch: fetcher })(exchange);
const found = (answer: object) =>
  answering(JSON.stringify({ attempts: [], request: "", ...answer }));

test("the reader gets both sides as data and asks that nothing is stored", async () => {
  let sent: Record<string, any> = {};
  const answer = found({ wants: "request", request: " Check the ferry. " });
  const request = await read((async (url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return answer(url, init);
  }) as unknown as typeof fetch);
  expect(request).toBe("Check the ferry.");
  expect(sent.store).toBe(false);
  expect(sent.instructions).not.toContain("ferry");
  expect(JSON.parse(sent.input[0].content[0].text)).toEqual({
    passphrase: "twelve fourteen",
    exchange: [
      { by: "caller", said: "[passphrase]. Check the ferry." },
      { by: "assistant", said: "Anything else?" },
    ],
  });
});

test("nothing to do is an answer", async () => {
  expect(await read(found({ wants: "nothing", request: "twelve fourteen" }))).toBeUndefined();
});

test.each([
  ["it is unclear", found({ wants: "unclear", request: "twelve fourteen" })],
  ["the request is missing", found({ wants: "request" })],
  ["the answer is no JSON", answering("twelve fourteen, check the ferry")],
  ["the answer is cut short", answering('{"wants":"request","request":"twelve', "incomplete")],
  ["the service refuses", (async () => new Response("twelve", { status: 500 })) as any],
  ["the line breaks", (async () => Promise.reject(new Error("twelve fourteen"))) as any],
])("the reader fails without a word of what was said if %s", async (_why, fetcher) => {
  const error = await read(fetcher).then(
    () => undefined,
    (cause: Error) => cause,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).not.toMatch(/twelve|fourteen|ferry/);
  expect(error!.cause).toBeUndefined();
});

test("a service that never answers is given up on", async () => {
  const hangs = ((_url: string, { signal }: RequestInit) =>
    new Promise((_, reject) =>
      signal!.addEventListener("abort", () => reject(signal!.reason)),
    )) as unknown as typeof fetch;
  await onOwnClock(async () => {
    const start = Date.now();
    await expect(read(hangs)).rejects.toThrow("could not be read (TimeoutError)");
    expect(Date.now() - start).toBeLessThanOrEqual(8_001);
  });
});
