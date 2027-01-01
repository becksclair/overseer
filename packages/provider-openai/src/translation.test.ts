import { expect, mock, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { LiveCreditsExhausted } from "./live-session-rate-limit.ts";
import type { AuxiliaryUsage } from "./request-usage.ts";
import { TRANSLATION_MODEL, TranslationFailed, translateWithOpenAi } from "./translation.ts";

const encoder = new TextEncoder();
const line = (event: unknown) => encoder.encode(`event: x\ndata: ${JSON.stringify(event)}\n\n`);
const says = (delta: string) => line({ type: "response.output_text.delta", delta });
const ends = (type = "response.completed") =>
  line({
    type,
    response: { id: "resp_1", usage: { input_tokens: 300, output_tokens: 40 } },
  });

/** A provider that answers with these bytes, and then stays open until it is told otherwise. */
function translate(parts: Uint8Array[], { stays = false, status = 200 } = {}) {
  const usage: AuxiliaryUsage[] = [];
  const stop = new AbortController();
  const send = mock(async (_url: unknown, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const part of parts) controller.enqueue(new Uint8Array(part));
        if (!stays) return controller.close();
        init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
      },
    });
    return new Response(body, { status, headers: { "x-request-id": "req_1" } });
  });
  const words = translateWithOpenAi(
    { apiKey: "sk-test", fetch: send as unknown as typeof fetch, onUsage: (of) => usage.push(of) },
    { text: "See you at eight.", language: "it-IT", signal: stop.signal },
  );
  return { words, usage, send, stop };
}
const all = async (words: ReadableStream<string>) => (await Array.fromAsync(words)).join("");
const failure = (words: ReadableStream<string>) =>
  all(words).then(
    () => undefined,
    (error: unknown) => error,
  );

test("hands the words on as they come, stores nothing and counts what it used", async () => {
  // A letter and an event can be cut anywhere.
  const bytes = Buffer.concat([says("Ci vediamo"), says(" alle otto, però."), ends()]);
  const cut = bytes.indexOf(encoder.encode("ò")) + 1;
  const { words, usage, send } = translate([bytes.subarray(0, cut), bytes.subarray(cut)]);
  expect(await all(words)).toBe("Ci vediamo alle otto, però.");
  const body = JSON.parse(String(send.mock.calls[0]![1]!.body));
  expect(body).toMatchObject({ model: TRANSLATION_MODEL, store: false, stream: true });
  expect(body.instructions).toContain("into Italian");
  expect(body.input[0].content[0].text).toBe("See you at eight.");
  expect(usage).toEqual([
    expect.objectContaining({ requestId: "resp_1", inputTokens: 300, outputTokens: 40 }),
  ]);
});

test.each([
  ["breaks off", [says("Ci vediamo")]],
  ["is cut short", [says("Ci vediamo"), ends("response.incomplete")]],
  ["fails", [line({ type: "error", code: "server_error" })]],
  ["is empty", [ends()]],
])("an answer that %s is no translation", async (_, parts) => {
  expect(await failure(translate(parts).words)).toBeInstanceOf(TranslationFailed);
});

const refused = (error: Error) =>
  translateWithOpenAi(
    { apiKey: "sk-test", fetch: (() => Promise.reject(error)) as unknown as typeof fetch },
    { text: "Hi.", language: "en", signal: new AbortController().signal },
  );

test("a refused request is no translation, and missing credit keeps its name", async () => {
  expect(await failure(translate([], { status: 500 }).words)).toBeInstanceOf(TranslationFailed);
  const noCredit = new LiveCreditsExhausted();
  expect(await failure(refused(noCredit))).toBe(noCredit);
  expect(await failure(refused(new TypeError("offline")))).toBeInstanceOf(TranslationFailed);
});

test("stopping ends the request, which is still counted", async () => {
  const { words, usage, send, stop } = translate([says("Ci")], { stays: true });
  const reader = words.getReader();
  expect(await reader.read()).toEqual({ value: "Ci", done: false });
  stop.abort(new Error("stopped"));
  await reader.closed.catch(() => {});
  await Bun.sleep(0);
  expect(send.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  expect(usage).toEqual([expect.objectContaining({ requestId: "req_1", inputTokens: 0 })]);
});

test("an answer that stops coming is given up", async () => {
  using clock = stoppedClock();
  const { words } = translate([says("Ci vediamo")], { stays: true });
  expect(await clock.over(failure(words))).toBeInstanceOf(TranslationFailed);
});
