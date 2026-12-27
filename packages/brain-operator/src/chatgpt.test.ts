/** A request that ChatGPT refuses before any answer: sent again, or ended with a true reason. */
import { onOwnClock } from "@overseer/test-support/clock";
import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { z } from "zod";
import { CHATGPT_FAILURES, chatGptFetch, isRefusedForLonger } from "./chatgpt.ts";
import { BRAIN_FAILURES, type BrainDiagnostic, BrainOperatorManager } from "./index.ts";
import {
  fakeCodexToken,
  fixtureCredentials,
  type Refusal,
  startCodexSseFixture,
} from "./testing/codex-sse-fixture.ts";
import { fixtureAnthropicCredentials, startAnthropicFixture } from "./testing/anthropic-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";

const MODEL = {
  instanceId: "openai-codex",
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "low" }],
};
const { chatGptBusy, chatGptNotIncluded, chatGptUsedUp } = CHATGPT_FAILURES;
const HOUR = 3600;
const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

async function setup() {
  const codex = startCodexSseFixture();
  const diagnostics: BrainDiagnostic[] = [];
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    onDiagnostic: (event) => void diagnostics.push(event),
  });
  cleanup.push(
    () => codex.stop(),
    () => manager.close(),
  );
  const refused = () => diagnostics.filter(({ type }) => type === "model.refused");
  const operator = await manager.create("voice", 1, MODEL);
  return { codex, manager, operator, refused };
}

let prompts = 0;
async function begin(operator: OperatorContract, text: string, tools?: OperatorToolBinding) {
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const commandId = `c${++prompts}`;
  const result = await operator.dispatch(
    { kind: "prompt", text, commandId },
    { isChat: true, ...(tools && { tools }) },
  );
  expect(result.kind).toBe("accepted");
  return { commandId, end: () => untilTerminal(events) };
}
const send = async (operator: OperatorContract, text: string, tools?: OperatorToolBinding) =>
  (await begin(operator, text, tools)).end();

const replies = (events: OperatorEvent[]) =>
  events.flatMap((event) => (event.kind === "assistant-text" ? [event.text] : []));
const ending = (events: OperatorEvent[]) => {
  const last = events.at(-1);
  return last?.kind === "failed" ? [last.message, last.tryAgainInSeconds] : [last?.kind];
};

/** Percent used of the plan's two limits, and when they start again. */
const limits = (primary: number, secondary: number, resetAt = inSeconds(HOUR)) => ({
  "x-codex-primary-used-percent": `${primary}`,
  "x-codex-primary-reset-at": `${resetAt}`,
  "x-codex-secondary-used-percent": `${secondary}`,
  "x-codex-secondary-reset-at": `${resetAt}`,
});

test.each<[string, () => Refusal]>([
  ["a 429 that says nothing", () => ({ status: 429 })],
  ["a rate limit", () => ({ status: 429, error: { code: "rate_limit_exceeded" } })],
  [
    "a limit without a time, on a plan with plenty left",
    () => ({ status: 429, error: { type: "usage_limit_reached" }, headers: limits(12, 3) }),
  ],
  [
    "a full limit that credits go on from",
    () => ({
      status: 429,
      headers: { ...limits(100, 40), "x-codex-credits-has-credits": "True" },
    }),
  ],
  [
    "a limit that is over in a moment",
    () => ({ status: 429, error: { type: "usage_limit_reached", resets_at: inSeconds(5) } }),
  ],
  ["502", () => ({ status: 502 })],
  ["503", () => ({ status: 503, error: { code: "server_is_overloaded" } })],
  ["504", () => ({ status: 504 })],
  ["an overload with another status", () => ({ status: 529, error: { type: "overloaded_error" } })],
  ["an overload in the stream", () => ({ error: { code: "server_is_overloaded" } })],
  ["a request to slow down in the stream", () => ({ error: { code: "slow_down" } })],
  ["a rate limit in the stream", () => ({ error: { code: "rate_limit_exceeded" } })],
])("%s is sent again, and the owner notices nothing", async (_, refusal) => {
  const { codex, operator, refused } = await setup();
  const seen = await onOwnClock(() => {
    codex.refuseNext(refusal());
    return send(operator, "hello");
  });
  expect(ending(seen)).toEqual(["completed"]);
  expect(replies(seen)).toEqual(["Echo: hello"]);
  expect(codex.requests.map(({ unspoken }) => unspoken)).toEqual([
    codex.requests[0]!.unspoken,
    codex.requests[0]!.unspoken,
  ]);
  expect(refused()).toHaveLength(1);
});

test.each<[string, () => Refusal, string, number | undefined]>([
  [
    "a limit with the time of its end",
    () => ({ status: 429, error: { type: "usage_limit_reached", resets_at: inSeconds(HOUR) } }),
    chatGptUsedUp,
    HOUR,
  ],
  [
    "a limit with the seconds to its end",
    () => ({ status: 429, error: { type: "usage_limit_reached", resets_in_seconds: HOUR } }),
    chatGptUsedUp,
    HOUR,
  ],
  [
    "a full limit in the headers alone",
    () => ({ status: 429, headers: limits(3, 100) }),
    chatGptUsedUp,
    HOUR,
  ],
  [
    "a full limit of another name",
    () => ({
      status: 429,
      headers: {
        "x-codex-active-limit": "codex_other",
        "x-codex-other-primary-used-percent": "100",
        "x-codex-other-primary-reset-at": `${inSeconds(HOUR)}`,
      },
    }),
    chatGptUsedUp,
    HOUR,
  ],
  [
    "a full limit without a time",
    () => ({ status: 429, headers: { "x-codex-primary-used-percent": "100" } }),
    chatGptUsedUp,
    undefined,
  ],
  [
    "an own spend limit",
    () => ({ status: 429, error: { type: "usage_limit_reached", code: "spend_limit_reached" } }),
    chatGptUsedUp,
    undefined,
  ],
  [
    "no credit, in the stream",
    () => ({ error: { code: "insufficient_quota" } }),
    chatGptUsedUp,
    undefined,
  ],
  [
    "a plan without this use",
    () => ({ status: 429, error: { type: "usage_not_included" } }),
    chatGptNotIncluded,
    undefined,
  ],
  [
    "a wait of an hour",
    () => ({ status: 503, headers: { "retry-after": `${HOUR}` } }),
    chatGptBusy,
    HOUR,
  ],
])("%s ends the request at once, with the reason", async (_, refusal, reason, seconds) => {
  const { codex, operator, refused } = await setup();
  const seen = await onOwnClock(() => {
    codex.refuseNext(refusal());
    return send(operator, "hello");
  });
  const [message, tryAgainInSeconds] = ending(seen);
  expect(message).toBe(reason);
  // The clock of the test moves on a little while the refusal is on its way.
  if (seconds === undefined) expect(tryAgainInSeconds).toBeUndefined();
  else expect(Math.abs((tryAgainInSeconds as number) - seconds)).toBeLessThanOrEqual(5);
  expect(isRefusedForLonger(message as string, tryAgainInSeconds as number | undefined)).toBe(true);
  expect(codex.requests).toHaveLength(1);
  expect(refused()).toMatchObject([{ reason }]);
});

test("the words of a refusal decide nothing", async () => {
  const { codex, operator } = await setup();
  codex.refuseNext({
    status: 429,
    error: { type: "usage_limit_reached", message: "Your plan is used up. Resets in 5 days." },
  });
  expect(ending(await onOwnClock(() => send(operator, "one")))).toEqual(["completed"]);

  codex.refuseNext({ status: 400, error: { message: "Our servers are currently overloaded." } });
  expect(ending(await send(operator, "two"))).toEqual([BRAIN_FAILURES.provider, undefined]);
  expect(codex.requests).toHaveLength(3);
});

test("a request that stays refused is given up after three resends", async () => {
  const { codex, operator, refused } = await setup();
  codex.fail(503, "Bad gateway");
  const seen = await onOwnClock(() => send(operator, "hello"));
  const [message, seconds] = ending(seen);
  expect([message, seconds]).toEqual([chatGptBusy, undefined]);
  expect(isRefusedForLonger(message as string)).toBe(false);
  expect(codex.requests).toHaveLength(4);
  expect(refused().map(({ resendInMs }) => resendInMs)).toEqual([250, 750, 2_000, undefined]);
});

test("a short wait that ChatGPT asks for is kept, and not told once it is no use", async () => {
  const { codex, operator, refused } = await setup();
  codex.refuseNext(
    ...Array.from({ length: 4 }, () => ({ status: 429, headers: { "retry-after": "7" } })),
  );
  const seen = await onOwnClock(() => send(operator, "hello"));
  expect(ending(seen)).toEqual([chatGptBusy, undefined]);
  expect(refused().map(({ resendInMs }) => resendInMs)).toEqual([7_000, 7_000, 7_000, undefined]);
});

const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;

test("nothing is sent again once an answer began", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.text());
      return new Response(
        event({ type: "response.created" }) +
          event({ type: "response.output_item.added", output_index: 0 }) +
          event({ type: "response.failed", response: { error: { code: "slow_down" } } }),
      );
    },
  });
  cleanup.push(() => server.stop(true));
  const response = await chatGptFetch(undefined)(server.url, { method: "POST", body: "hello" });
  expect(await response.text()).toContain("slow_down");
  expect(requests).toEqual(["hello"]);
});

test("an answer reaches Pi byte for byte, however it is cut up", async () => {
  const text =
    'event: response.created\r\ndata: {"type":"response.created"}\r\n\r\ndata: {"type":"response.output_text.delta","delta":"Å — ok"}\r\n\r\ndata: [DONE]\n\n';
  const bytes = new TextEncoder().encode(text);
  for (const size of [1, 7, bytes.length]) {
    const cut = new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size)
          controller.enqueue(bytes.slice(at, at + size));
        controller.close();
      },
    });
    const base = (async () => new Response(cut)) as unknown as typeof fetch;
    expect(await (await chatGptFetch(base)("http://127.0.0.1")).text()).toBe(text);
  }
});

test("a stop during the wait ends it, and nothing more is sent", async () => {
  const { codex, operator, refused } = await setup();
  codex.fail(503, "{}");
  const seen = await onOwnClock(async () => {
    const { commandId, end } = await begin(operator, "hello");
    while (!refused().length) await Bun.sleep(1);
    await operator.dispatch({ kind: "abort", commandId: `${commandId}:abort` });
    const events = await end();
    await Bun.sleep(10_000);
    return events;
  });
  expect(ending(seen)).toEqual(["cancelled"]);
  expect(codex.requests).toHaveLength(1);
});

test("a stop ends the wait itself, however long that is", async () => {
  await onOwnClock(async () => {
    const stop = new AbortController();
    const base = (async () =>
      Response.json(
        {},
        { status: 503, headers: { "retry-after": "7" } },
      )) as unknown as typeof fetch;
    const began = Date.now();
    const request = chatGptFetch(base, () => setTimeout(() => stop.abort(), 100))(
      "http://127.0.0.1",
      { signal: stop.signal },
    );
    await expect(request).rejects.toThrow("aborted");
    expect(Date.now() - began).toBeLessThan(1_000);
  });
});

test("another error in the stream reaches Pi whole", async () => {
  const text = event({
    type: "response.failed",
    response: { error: { code: "context_length_exceeded" } },
  });
  const base = (async () => new Response(text)) as unknown as typeof fetch;
  expect(await (await chatGptFetch(base)("http://127.0.0.1")).text()).toBe(text);
});

test("a refusal in the middle of the work repeats that request and no step before it", async () => {
  const { codex, operator } = await setup();
  let runs = 0;
  const tools: OperatorToolBinding = {
    tools: [{ name: "water_plants", description: "Waters", inputSchema: z.strictObject({}) }],
    async invoke() {
      runs++;
      codex.refuseNext({ status: 429 }, { error: { code: "server_is_overloaded" } });
      return { watered: true };
    },
  };
  const seen = await onOwnClock(() => send(operator, "call:water_plants {}", tools));
  expect(ending(seen)).toEqual(["completed"]);
  expect(runs).toBe(1);
  const [first, ...rest] = codex.requests;
  expect(first!.toolOutputs).toEqual([]);
  expect(rest).toHaveLength(3);
  for (const request of rest) expect(request.unspoken).toBe(rest[0]!.unspoken);
  expect(rest[0]!.toolOutputs).toHaveLength(1);
});

test("each send of a request, the first or a resend, is one fetch that a gate can count", async () => {
  const { codex, operator } = await setup();
  codex.refuseNext({ status: 429 }, { error: { code: "slow_down" } });
  const sends = spyOn(globalThis, "fetch");
  try {
    await onOwnClock(() => send(operator, "hello"));
    expect(sends.mock.calls.filter(([url]) => String(url).endsWith("/responses"))).toHaveLength(3);
  } finally {
    sends.mockRestore();
  }
});

test("a side question or a worker is asked whether it still runs before every send", async () => {
  const { codex, manager } = await setup();
  const child = await manager.createEphemeral("side", MODEL, "Synthetic child", {
    admit: () => codex.requests.length < 2,
  });
  codex.fail(503, "{}");
  const seen = await onOwnClock(() => send(child, "hello"));
  expect(ending(seen)[0]).toBe(BRAIN_FAILURES.provider);
  expect(codex.requests).toHaveLength(2);

  const other = await manager.createEphemeral("other", MODEL, "Synthetic child");
  codex.fail(503, "{}", () => codex.requests.length < 4);
  expect(replies(await onOwnClock(() => send(other, "again")))).toEqual(["Echo: again"]);
});

test("the summary of a long chat is asked for again too", async () => {
  const { codex, operator, refused } = await setup();
  await send(operator, "before");
  let isTooLong = true;
  codex.fail(400, JSON.stringify({ error: { message: "context_length_exceeded" } }), (text) => {
    if (text !== "after" || !isTooLong) return false;
    isTooLong = false;
    codex.refuseNext({ status: 429 });
    return true;
  });
  const seen = await onOwnClock(() => send(operator, "after"));
  expect(ending(seen)).toEqual(["completed"]);
  expect(refused()).toHaveLength(1);
  const summaries = codex.requests.filter(({ lastUserText }) =>
    lastUserText.includes("Conversation turns to summarize:"),
  );
  expect(summaries).toHaveLength(2);
});

test("ChatGPT in Claude's place is asked again too", async () => {
  const claude = startAnthropicFixture();
  const codex = startCodexSseFixture();
  const ambient = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    anthropicKeyFile: await fixtureAnthropicCredentials(),
    anthropicTestBaseUrl: claude.baseUrl,
  });
  manager.standInForClaude(() => MODEL);
  cleanup.push(
    () => claude.stop(),
    () => codex.stop(),
    () => manager.close(),
    () => {
      if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
    },
  );
  const operator = await manager.create("voice", 1, {
    ...MODEL,
    instanceId: "anthropic",
    model: "claude-sonnet-5-6",
  });
  claude.refuseOnce(401, JSON.stringify({ error: { type: "authentication_error" } }));
  codex.refuseNext({ status: 429 });
  expect(replies(await onOwnClock(() => send(operator, "hello")))).toEqual(["Echo: hello"]);
  expect(codex.requests).toHaveLength(2);
});

test("the log has the status, the codes and the limits, and nothing else of a refusal", async () => {
  const { codex, operator, refused } = await setup();
  const resetsAt = inSeconds(5 * HOUR);
  codex.refuseNext({
    status: 429,
    error: {
      type: "usage_limit_reached",
      code: "sentences do not belong here",
      message: "private echo",
      plan_type: "private-plan",
      resets_at: resetsAt,
    },
    headers: {
      ...limits(100, 3, resetsAt),
      "x-codex-primary-window-minutes": "300",
      "x-codex-credits-balance": "12.34",
      "x-codex-rate-limit-reached-type": "a whole sentence",
      "chatgpt-account-id": "acct-fixture",
      "set-cookie": "private=1",
      "x-request-id": "private-request",
    },
  });
  await send(operator, "a private question");
  expect(refused()).toHaveLength(1);
  const [{ status, errorType, errorCode, limits: logged, isInStream }] = refused() as unknown as [
    Record<string, unknown>,
  ];
  expect({ status, errorType, errorCode, logged, isInStream }).toEqual({
    status: 429,
    errorType: "usage_limit_reached",
    errorCode: undefined,
    isInStream: false,
    logged: { ...limits(100, 3, resetsAt), "x-codex-primary-window-minutes": "300" },
  });
  const everything = JSON.stringify(refused());
  for (const secret of ["private", "acct-fixture", "12.34", "sentence", fakeCodexToken()])
    expect(everything).not.toContain(secret);
});
