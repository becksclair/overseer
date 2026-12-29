/** What a lab daemon may send under a limit. No model is called. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { onOwnClock } from "../packages/test-support/src/clock.ts";
import { until } from "../packages/test-support/src/index.ts";
import { refusingClaude } from "./lab-refused-claude.ts";
import { labTimeLimits } from "./lab-time-limits.ts";
import { gated, mostUsd, spendDesk, type SpendDesk } from "./lab-spend-gate.ts";

const BRAIN = "https://api.fireworks.ai/inference/v1/chat/completions";
const MODEL = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const price = (inputTokens: number, outputTokens: number, cachedInputTokens = 0) =>
  priceLlmUsage({
    provider: "fireworks",
    model: MODEL,
    inputTokens,
    cachedInputTokens,
    outputTokens,
  }).costUsd;

const chat = (changes: object = {}) => ({
  method: "POST",
  body: JSON.stringify({
    model: MODEL,
    max_tokens: 8192,
    stream: true,
    messages: [{ role: "user", content: "An invented question" }],
    ...changes,
  }),
});
/** The most `chat()` can cost: every byte a token, and the answer run to its cap. */
const MOST = price(Buffer.byteLength(chat().body), 8192);

const piece = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
const answered = (usage: object) =>
  new Response(
    piece({ choices: [{ delta: { content: "Hi" } }] }) +
      piece({ choices: [], usage }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
/** An answer that says its usage only when told to end. */
function answering() {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
      controller.enqueue(new TextEncoder().encode(piece({ choices: [{ delta: {} }] })));
    },
  });
  const end = (usage: object) => {
    out.enqueue(new TextEncoder().encode(piece({ choices: [], usage })));
    out.close();
  };
  return { response: new Response(body), end };
}

const desks: SpendDesk[] = [];
afterEach(() => desks.splice(0).forEach((desk) => desk.close()));

/** A gate before a stand-in provider, and a desk with this much to spend. */
function lab(
  limit: number,
  provider: (url: string) => Response | Promise<Response>,
  changed = () => {},
) {
  const refused: string[] = [];
  const sent: string[] = [];
  let looked = 0;
  const desk: SpendDesk = spendDesk({
    left: () => {
      looked++;
      const { openaiUsd, otherUsd } = desk.held();
      return limit - desk.spent.openaiUsd - desk.spent.otherUsd - openaiUsd - otherUsd;
    },
    changed,
    refused: (why) => refused.push(why),
  });
  desks.push(desk);
  const inner = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(desk.url)) return fetch(input, init);
    sent.push(url);
    return provider(url);
  }) as typeof fetch;
  return {
    desk,
    refused,
    sent,
    ask: gated(inner, desk.url),
    /** The same gate in a run that the wall gave a ChatGPT sign-in. */
    onPlan: gated(inner, desk.url, { chatGptPlan: true }),
    looked: () => looked,
  };
}

test("the most a request can cost takes its input at the dearer of the two rates", () => {
  const ask = { provider: "openai", model: "gpt-6-luna", maxOutput: 0, searches: 0 } as const;
  // A request this long is at $0.20 a million read and $0.25 written to the cache.
  expect(mostUsd({ ...ask, bytes: 1_000_000 })).toBeCloseTo(0.25);
});

test("a ChatGPT plan's requests pass unasked, only where the run is on one, and nothing else does", async () => {
  const { desk, refused, sent, ask, onPlan, looked } = lab(0.05, () => new Response("answered"));
  const codex = "https://chatgpt.com/backend-api/codex/responses";
  const turn = { method: "POST", body: JSON.stringify({ model: "gpt-6.1-terra", input: [] }) };

  expect(await (await onPlan(codex, turn)).text()).toBe("answered");
  expect([sent, looked(), desk.spent]).toEqual([[codex], 0, { openaiUsd: 0, otherUsd: 0 }]);
  // A host with no price stays held back, on a plan too.
  for (const host of ["chatgpt.example.test", "api.chatgpt.com"])
    await expect(onPlan(`https://${host}/v1/responses`, turn)).rejects.toThrow("No price");
  // And a run that was not started on a ChatGPT model has no price for ChatGPT.
  await expect(ask(codex, turn)).rejects.toThrow("No price");
  expect(sent).toEqual([codex]);
  expect(refused).toHaveLength(3);
});

test("an image counts for the most a provider bills one, not for its bytes", async () => {
  // As the responses, chat completions and messages services are each sent one.
  const bytes = "A".repeat(1_000_000);
  const url = `data:image/png;base64,${bytes}`;
  const { desk, sent, ask } = lab(0.05, () => Response.json({}));

  const response = await ask("https://api.openai.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      max_output_tokens: 100,
      input: [
        { type: "input_image", image_url: url },
        { type: "image_url", image_url: { url } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: bytes } },
      ],
    }),
  });
  await response.text();

  expect(sent).toHaveLength(1);
  // No usage came back, so it is booked at its most: 36,000 tokens an image at $0.125 a million.
  expect(desk.spent.openaiUsd).toBeCloseTo(0.0136, 3);
});

test("the desk looks at what is left and books a request in one go", async () => {
  let alone = false;
  const looked: boolean[] = [];
  const booked: boolean[] = [];
  const desk = spendDesk({
    left: () => {
      looked.push(alone);
      return 1;
    },
    changed: () => booked.push(alone),
    refused: () => {},
    alone: (look) => {
      alone = true;
      try {
        return look();
      } finally {
        alone = false;
      }
    },
  });
  desks.push(desk);

  await desk.hold({ provider: "openai", flatUsd: 0.1 });

  expect(looked.at(-1)).toBe(true);
  expect(booked.at(-1)).toBe(true);
});

test("an answer nobody reads is booked as it ends and gives up its room", async () => {
  // Room for one request at its most, and not for a second beside it.
  const { sent, ask } = lab(MOST * 1.5, () => answered({ prompt_tokens: 3, completion_tokens: 1 }));

  await ask("https://api.fireworks.ai/inference/v1/chat/completions", chat());
  const second = await ask("https://api.fireworks.ai/inference/v1/chat/completions", chat());

  expect(second.status).toBe(200);
  expect(sent).toHaveLength(2);
});

test("what the run asks for itself does not go out when it cannot be booked", async () => {
  let broken = false;
  const { desk, refused } = lab(
    1,
    () => answered({}),
    () => {
      if (broken) throw new Error("Disk full");
    },
  );
  const ask = { provider: "openai", flatUsd: 0.1 } as const;
  const room = await desk.hold(ask);
  broken = true;

  expect(() => desk.settle((room as { id: string }).id, null)).not.toThrow();
  expect(await desk.hold(ask)).toEqual({ why: expect.stringContaining("Disk full") });
  expect(refused).toHaveLength(2);
});

test("an answer is booked at what the provider says it used", async () => {
  const { desk, ask } = lab(1, () =>
    answered({
      prompt_tokens: 100_000,
      completion_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 40_000 },
    }),
  );

  const response = await ask(BRAIN, chat());

  expect(await response.text()).toContain("[DONE]");
  expect(desk.spent.otherUsd).toBeCloseTo(price(60_000, 1_000, 40_000), 8);
  expect(desk.held().otherUsd).toBe(0);
});

const CLAUDE = "https://api.anthropic.com/v1/messages";
const claude = { provider: "anthropic", model: "claude-sonnet-5-6" };
const question = chat({ model: claude.model });
/** What Claude's answer begins with. Its count of the output is not the last one yet. */
const begins = piece({
  type: "message_start",
  message: {
    usage: {
      input_tokens: 4,
      cache_read_input_tokens: 17_000,
      cache_creation_input_tokens: 500,
      output_tokens: 1,
    },
  },
});

test.each([
  ["only the output", { output_tokens: 260 }],
  [
    "no count of the input",
    { input_tokens: null, cache_read_input_tokens: null, output_tokens: 260 },
  ],
  ["all of it again", { input_tokens: 4, cache_read_input_tokens: 17_000, output_tokens: 260 }],
])("Claude's answer is booked from its beginning and its end, which has %s", async (_, usage) => {
  const { desk, ask } = lab(
    1,
    () => new Response(begins + piece({ type: "message_delta", delta: {}, usage })),
  );

  await (await ask(CLAUDE, question)).text();

  const { costUsd } = priceLlmUsage({
    ...claude,
    inputTokens: 4,
    cachedInputTokens: 17_000,
    cacheWriteTokens: 500,
    outputTokens: 260,
  });
  expect(desk.spent.otherUsd).toBeCloseTo(costUsd, 8);
  expect(desk.held().otherUsd).toBe(0);
});

test("Claude's answer without its end stands at the most it could cost", async () => {
  const { desk, ask } = lab(1, () => new Response(begins));

  await (await ask(CLAUDE, question)).text();

  const bytes = Buffer.byteLength(question.body);
  const most = mostUsd({
    provider: "anthropic",
    model: claude.model,
    bytes,
    maxOutput: 8192,
    searches: 0,
  });
  expect(desk.spent.otherUsd).toBeCloseTo(most!, 8);
});

test("a request that can cost more than is left does not go out, and the lab says so", async () => {
  const { desk, refused, sent, ask } = lab(MOST / 2, () => answered({}));

  await expect(ask(BRAIN, chat())).rejects.toThrow(
    /^The lab held a request to api\.fireworks\.ai back, and it was not sent: .*more than the limit leaves$/u,
  );
  expect(sent).toEqual([]);
  expect(refused).toEqual([expect.stringContaining("more than the limit leaves")]);
  expect(desk.spent.otherUsd).toBe(0);
});

test("a request waits for one under way, and goes out once that one's real cost is known", async () => {
  const first = answering();
  let calls = 0;
  const { desk, sent, ask, looked } = lab(MOST * 1.5, () =>
    calls++ ? answered({ prompt_tokens: 10, completion_tokens: 10 }) : first.response,
  );

  const one = await ask(BRAIN, chat());
  const two = ask(BRAIN, chat());
  await until(() => looked() > 1, "the second request to wait at the desk");
  expect(sent).toHaveLength(1);
  expect(desk.held().otherUsd).toBeCloseTo(MOST, 8);

  first.end({ prompt_tokens: 10, completion_tokens: 10 });
  await one.text();
  await (await two).text();

  expect(sent).toHaveLength(2);
  expect(desk.spent.otherUsd).toBeCloseTo(2 * price(10, 10), 8);
});

test("the wait for its place in the books is not counted against a request", async () => {
  await onOwnClock(async () => {
    const clock = labTimeLimits();
    const asked: string[] = [];
    // The desk takes nine seconds each time, and the provider as long as it is told to.
    const send = (providerMs: number) =>
      gated(
        (async (input: string, init?: RequestInit) => {
          const path = input.replace("http://desk", "");
          asked.push(path);
          if (path === "/hold" || path === "/settle") {
            await Bun.sleep(9_000);
            return Response.json({ id: "one" });
          }
          const { promise, reject } = Promise.withResolvers<never>();
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
          return await Promise.race([promise, Bun.sleep(providerMs).then(() => answered({}))]);
        }) as typeof fetch,
        "http://desk",
        { clock },
      )(BRAIN, { ...chat(), signal: clock.any([clock.timeout(4_000)]) });

    expect(await (await send(3_900)).text()).toContain("[DONE]");
    expect(asked).toEqual(["/hold", BRAIN, "/settle"]);
    await expect(send(4_100)).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

test("an answer broken off stands at the most it could cost", async () => {
  const { desk, ask } = lab(1, () => answering().response);

  const response = await ask(BRAIN, chat());
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();

  expect(desk.spent.otherUsd).toBeCloseTo(MOST, 8);
});

test("a request the provider refuses costs nothing, one that got lost the most it could", async () => {
  let calls = 0;
  const { desk, ask } = lab(1, () => {
    if (calls++) throw new Error("The connection dropped");
    return new Response("Busy", { status: 503 });
  });

  expect((await ask(BRAIN, chat())).status).toBe(503);
  expect(desk.spent.otherUsd).toBe(0);
  await expect(ask(BRAIN, chat())).rejects.toThrow("The connection dropped");
  expect(desk.spent.otherUsd).toBeCloseTo(MOST, 8);
});

test("what has no price or no cap does not go out", async () => {
  const { refused, sent, ask } = lab(1, () => answered({}));
  const searching = {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-5.4-mini",
      max_output_tokens: 500,
      tools: [{ type: "web_search" }],
    }),
  };

  for (const [url, request] of [
    [BRAIN, chat({ max_tokens: undefined })],
    [BRAIN, chat({ model: "a-model-nobody-priced" })],
    ["https://models.invalid/v1/chat/completions", chat()],
    ["https://api.openai.com/v1/responses", searching],
  ] as const)
    await expect(ask(url, request)).rejects.toThrow("The lab held a request");

  expect(sent).toEqual([]);
  expect(refused).toEqual([
    expect.stringContaining("no cap on its answer"),
    expect.stringContaining("No price"),
    expect.stringContaining("No price for a model at models.invalid"),
    expect.stringContaining("no cap on its searches"),
  ]);
});

test("what costs nothing by the token is not asked about", async () => {
  const { refused, sent, ask, looked } = lab(0, () => new Response("fine"));
  const free = [
    ["http://127.0.0.1:1/anything", chat()],
    ["https://api.openai.com/v1/live/sessions", chat()],
    ["https://api.openai.com/v1/models", { method: "GET" }],
    ["https://hooks.invalid/event", { method: "POST", body: "{}" }],
  ] as const;

  for (const [url, request] of free) expect((await ask(url, request)).status).toBe(200);

  expect(sent).toHaveLength(free.length);
  expect([looked(), refused.length]).toEqual([0, 0]);
});

test("once shut, the desk lets nothing more go out", async () => {
  const { desk, sent, ask } = lab(1, () => answered({}));
  desk.shut("The run was cut short");

  await expect(ask(BRAIN, chat())).rejects.toThrow("The run was cut short");
  expect(sent).toEqual([]);
});

test("a desk that cannot keep its books lets nothing go out", async () => {
  const { refused, sent, ask } = lab(
    1,
    () => answered({}),
    () => {
      throw new Error("The record is locked");
    },
  );

  await expect(ask(BRAIN, chat())).rejects.toThrow("The record is locked");
  expect(sent).toEqual([]);
  expect(refused).toEqual([expect.stringContaining("The record is locked")]);
});

test("a daemon started with a desk's address asks there before it sends", async () => {
  const { desk, refused } = lab(0, () => answered({}));
  // A host that resolves nowhere, so that a gate that is not there reaches no service.
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      join(import.meta.dir, "lab-spend-gate.ts"),
      "--eval",
      `await fetch("https://models.invalid/v1/responses", {
         method: "POST", body: JSON.stringify({ model: "invented", max_output_tokens: 1 }),
       }).catch(() => {});`,
    ],
    { env: { PATH: process.env.PATH, OVERSEER_LAB_SPEND_URL: desk.url }, stderr: "pipe" },
  );

  // In the daemon's own log as well, where the request would seem to have failed at the provider.
  expect(await new Response(child.stderr).text()).toStartWith(
    "The lab held a request to models.invalid back",
  );
  expect(refused).toEqual([expect.stringContaining("models.invalid")]);
});

test("a lab without Claude answers it as it answers a refused key, and sends it nothing", async () => {
  const sent: string[] = [];
  const inner = async (input: string | URL | Request) => {
    sent.push(String(input));
    return new Response("answered");
  };
  const through = refusingClaude(Object.assign(inner, { preconnect() {} }) as typeof fetch);

  const refused = await through("https://api.anthropic.com/v1/messages", { method: "POST" });
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({ error: { type: "authentication_error" } });
  await through("https://api.openai.com/v1/responses", { method: "POST" });
  expect(sent).toEqual(["https://api.openai.com/v1/responses"]);
});
