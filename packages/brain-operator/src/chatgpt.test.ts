/** A request that ChatGPT refuses before any answer: sent again, or ended with a true reason. */
import { onOwnClock, stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { z } from "zod";
import { CHATGPT_FAILURES, chatGptFetch } from "./chatgpt.ts";
import { BRAIN_FAILURES, type BrainDiagnostic, type CompactionConfig } from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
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

async function setup(compaction?: CompactionConfig) {
  const codex = startCodexSseFixture();
  const diagnostics: BrainDiagnostic[] = [];
  const refusedAt: number[] = [];
  const manager = new OwnersManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    onDiagnostic: (event) => {
      diagnostics.push(event);
      if (event.type === "model.refused") refusedAt.push(Date.now());
    },
    ...(compaction && { compaction }),
  });
  cleanup.push(
    () => codex.stop(),
    () => manager.close(),
  );
  const refused = () => diagnostics.filter(({ type }) => type === "model.refused");
  const operator = await manager.create("voice", 1, MODEL);
  return { codex, manager, operator, refused, refusedAt };
}

let prompts = 0;
async function begin(
  operator: OperatorContract,
  text: string,
  tools?: OperatorToolBinding,
  effort?: "max",
) {
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const commandId = `c${++prompts}`;
  const result = await operator.dispatch(
    { kind: "prompt", text, commandId },
    { isChat: true, ...(tools && { tools }), ...(effort && { effort }) },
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
  return last?.kind === "failed" ? [last.message, last.isFinal] : [last?.kind];
};

const isSummary = (text: string) => text.includes("Conversation turns to summarize:");
const tooLong = JSON.stringify({ error: { message: "context_length_exceeded" } });
/** When the reason of the failure is over. */
const usableFrom = (events: OperatorEvent[]) => {
  const last = events.at(-1);
  return last?.kind === "failed" ? last.until : undefined;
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
    "a full limit with the seconds to its end",
    () => ({
      status: 429,
      headers: {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-reset-after-seconds": `${HOUR}`,
      },
    }),
    chatGptUsedUp,
    HOUR,
  ],
  [
    "a second full limit that ends later than the time in the error",
    () => ({
      status: 429,
      error: { type: "usage_limit_reached", resets_at: inSeconds(4) },
      headers: { ...limits(100, 100), "x-codex-primary-reset-at": `${inSeconds(4)}` },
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
  [
    "a wait until a time in an hour",
    () => ({
      status: 429,
      headers: { "retry-after": new Date(inSeconds(HOUR) * 1000).toUTCString() },
    }),
    chatGptBusy,
    HOUR,
  ],
])("%s ends the request at once, with the reason", async (_, refusal, reason, seconds) => {
  // Time stands still, at a whole second because some of the times are given in those.
  using clock = stoppedClock();
  await clock.pass(1000 - (Date.now() % 1000));
  const { codex, operator, refused } = await setup();
  codex.refuseNext(refusal());
  const seen = await send(operator, "hello");
  expect(ending(seen)).toEqual([reason, true]);
  expect(usableFrom(seen)).toBe(seconds && Date.now() + seconds * 1000);
  expect(codex.requests).toHaveLength(1);
  expect(refused()).toMatchObject([{ reason }]);
});

/** What ChatGPT says of an effort that the plan does not have for this model. */
const NO_EFFORT: Refusal = {
  error: { code: "unsupported_value", param: "reasoning.effort", message: "Not this one." },
};

test.each<[string, Refusal]>([
  ["as HTTP 400", { ...NO_EFFORT, status: 400 }],
  ["in the stream", NO_EFFORT],
])("an effort that is refused %s ends the request, with the model and it", async (_, refusal) => {
  const { codex, operator, refused } = await setup();
  await send(operator, "before");
  codex.refuseNext(refusal);
  // Pi goes on naming the first effort at the top of a request, and the one that counts at its end.
  const seen = await (await begin(operator, "hello", undefined, "max")).end();
  expect(seen.at(-1)).toMatchObject({
    kind: "failed",
    message: CHATGPT_FAILURES.chatGptEffort,
    refused: { model: MODEL.model, effort: "max" },
    isFinal: true,
  });
  expect(codex.requests).toHaveLength(2);
  expect(refused()).toMatchObject([
    { reason: CHATGPT_FAILURES.chatGptEffort, errorCode: "unsupported_value" },
  ]);
  expect(replies(await send(operator, "again"))).toEqual(["Echo: again"]);
});

test("another value that ChatGPT does not support is no refused effort", async () => {
  const { codex, operator } = await setup();
  codex.refuseNext({
    status: 400,
    error: { code: "unsupported_value", param: "text.verbosity", message: "reasoning.effort" },
  });
  expect(ending(await send(operator, "hello"))).toEqual([BRAIN_FAILURES.provider, undefined]);
});

test("the words of a refusal decide nothing", async () => {
  const { codex, operator } = await setup();
  codex.refuseNext({
    status: 429,
    error: { type: "usage_limit_reached", message: "Your plan is used up. Resets in 5 days." },
  });
  expect(ending(await onOwnClock(() => send(operator, "one")))).toEqual(["completed"]);

  const own = { message: chatGptUsedUp, isFinal: true };
  for (const message of [
    "Our servers are currently overloaded.",
    `Unexpected message: ${chatGptUsedUp}`,
    JSON.stringify(own),
    JSON.stringify({ mark: "invented", ...own }),
  ]) {
    codex.refuseNext({ status: 400, error: { code: "invalid_prompt", message } });
    expect(ending(await send(operator, "two"))).toEqual([BRAIN_FAILURES.provider, undefined]);
  }
  expect(codex.requests).toHaveLength(6);
});

test("a request that stays refused is given up after four resends, and the task with it", async () => {
  const { codex, operator, refused } = await setup();
  codex.fail(503, "Bad gateway");
  const seen = await onOwnClock(() => send(operator, "hello"));
  expect(ending(seen)).toEqual([chatGptBusy, true]);
  expect(codex.requests).toHaveLength(5);
  const waits = refused().map(({ resendInMs }) => resendInMs);
  expect(waits).toEqual([250, 750, 2_000, 5_000, undefined]);
});

test("a short wait that ChatGPT asks for is kept each time, and told in the end", async () => {
  const { codex, operator, refused, refusedAt } = await setup();
  const refusal = { status: 429, headers: { "retry-after": "7" } };
  codex.refuseNext(...Array.from({ length: 5 }, () => refusal));
  const seen = await onOwnClock(() => send(operator, "hello"));
  expect(ending(seen)).toEqual([chatGptBusy, true]);
  expect(usableFrom(seen)).toBe(refusedAt.at(-1)! + 7_000);
  expect(refused().map(({ resendInMs }) => resendInMs)).toEqual([
    7_000,
    7_000,
    7_000,
    7_000,
    undefined,
  ]);
});

const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`;

/** Answers every request with these events after the first of an answer. */
function answering(...events: object[]) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.text());
      const item = { type: "message", id: "msg", role: "assistant", content: [] };
      return new Response(
        [
          { type: "response.created", response: { id: "resp" } },
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_text.delta", output_index: 0, delta: "It is" },
          ...events,
        ]
          .map(event)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanup.push(() => server.stop(true));
  return { requests, baseUrl: `http://127.0.0.1:${server.port}/backend-api` };
}
const failing = (error: object) => ({ type: "response.failed", response: { error } });

test.each<[string, object, [string, true | undefined]]>([
  ["a used-up plan", { code: "insufficient_quota" }, [chatGptUsedUp, true]],
  // Nobody asked again yet, so the task may.
  ["an overload", { code: "slow_down" }, [chatGptBusy, undefined]],
  ["a full context", { code: "context_length_exceeded" }, [BRAIN_FAILURES.tooLong, true]],
  ["another error", { code: "invalid_prompt" }, [BRAIN_FAILURES.provider, undefined]],
])("%s in an answer that began ends it, and nothing is sent again", async (_, error, end) => {
  const { requests, baseUrl } = answering(failing(error));
  const manager = new OwnersManager({
    systemPrompt: "Synthetic chat",
    credentialsFile: await fixtureCredentials(),
    baseUrl,
  });
  cleanup.push(() => manager.close());
  const operator = await manager.create("voice", 1, MODEL);
  expect(ending(await send(operator, "hello"))).toEqual(end);
  expect(requests).toHaveLength(1);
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
  const text = event(failing({ code: "invalid_prompt" }));
  const base = (async () => new Response(text)) as unknown as typeof fetch;
  expect(await (await chatGptFetch(base)("http://127.0.0.1")).text()).toBe(text);
});

/** One tool, `call:water_plants {}`, that does `work`. */
const watering = (work: () => unknown): OperatorToolBinding => ({
  tools: [{ name: "water_plants", description: "Waters", inputSchema: z.strictObject({}) }],
  async invoke() {
    await work();
    return { watered: true };
  },
});

test("a refusal in the middle of the work repeats that request and no step before it", async () => {
  const { codex, operator } = await setup();
  let runs = 0;
  const tools = watering(() => {
    runs++;
    codex.refuseNext({ status: 429 }, { error: { code: "server_is_overloaded" } });
  });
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
  codex.fail(400, tooLong, (text) => {
    if (text !== "after" || !isTooLong) return false;
    isTooLong = false;
    codex.refuseNext({ status: 429 });
    return true;
  });
  const seen = await onOwnClock(() => send(operator, "after"));
  expect(ending(seen)).toEqual(["completed"]);
  expect(refused()).toHaveLength(1);
  const summaries = codex.requests.filter(({ lastUserText }) => isSummary(lastUserText));
  expect(summaries).toHaveLength(2);
});

/** A chat with Claude, for which ChatGPT stands in. */
async function setupClaude() {
  const claude = startAnthropicFixture();
  const codex = startCodexSseFixture();
  const ambient = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  const manager = new OwnersManager({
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
  return { claude, codex, operator };
}
const BAD_KEY = [401, JSON.stringify({ error: { type: "authentication_error" } })] as const;
const USED_UP: Refusal = {
  status: 429,
  error: { type: "usage_limit_reached", resets_in_seconds: HOUR },
};
const { claudeKey } = BRAIN_FAILURES;

test("ChatGPT in Claude's place is asked again too", async () => {
  const { claude, codex, operator } = await setupClaude();
  claude.refuseOnce(...BAD_KEY);
  codex.refuseNext({ status: 429 });
  expect(replies(await onOwnClock(() => send(operator, "hello")))).toEqual(["Echo: hello"]);
  expect(codex.requests).toHaveLength(2);
});

test("a plan that is used up in Claude's place ends the task, and both reasons are told", async () => {
  const { claude, codex, operator } = await setupClaude();
  claude.refuseOnce(...BAD_KEY);
  codex.refuseNext(USED_UP);
  const seen = await send(operator, "hello");
  expect(seen.at(-1)).toMatchObject({
    kind: "failed",
    message: claudeKey,
    also: { message: chatGptUsedUp, until: expect.any(Number) },
    isFinal: true,
  });
  expect(codex.requests).toHaveLength(1);

  // Another failure of the stand-in says nothing of a plan, and Claude's reason stands alone.
  claude.refuseOnce(...BAD_KEY);
  codex.refuseNext({ status: 400, error: { code: "invalid_prompt", message: chatGptUsedUp } });
  const other = (await send(operator, "again")).at(-1);
  expect(other).toMatchObject({ kind: "failed", message: claudeKey });
  expect(other).not.toHaveProperty("also");
  expect(other).not.toHaveProperty("isFinal");
});

/** The wording names no limit, so only the code can tell. */
const TOO_LONG: Refusal = { error: { code: "context_length_exceeded", message: "Not this time." } };
const asked = ({ requests }: ReturnType<typeof startCodexSseFixture>) =>
  requests.map(({ lastUserText }) => (isSummary(lastUserText) ? "summary" : lastUserText));

test.each<[string, Refusal]>([
  ["in the stream", TOO_LONG],
  ["as HTTP 400", { ...TOO_LONG, status: 400 }],
])("a chat that is too long, told %s, is condensed and sent once more", async (_, refusal) => {
  const { codex, operator, refused } = await setup();
  await send(operator, "before");
  codex.refuseNext(refusal);
  const seen = await send(operator, "after");
  expect(ending(seen)).toEqual(["completed"]);
  expect(replies(seen)).toEqual(["Echo: after"]);
  expect(asked(codex)).toEqual(["before", "after", "summary", "after"]);
  expect(refused()).toMatchObject([{ errorCode: "context_length_exceeded" }]);
});

test.each<[string, Refusal, [string, true | undefined]]>([
  ["its code", TOO_LONG, [BRAIN_FAILURES.tooLong, true]],
  [
    "its wording",
    { error: { code: "invalid_prompt", message: "context_length_exceeded" } },
    [BRAIN_FAILURES.provider, undefined],
  ],
])("a first request that is too long by %s, with nothing to condense", async (_, refusal, end) => {
  const { codex, operator } = await setup();
  codex.refuseNext({ ...refusal, status: 400 });
  expect(ending(await send(operator, "hello"))).toEqual(end);
  expect(codex.requests).toHaveLength(1);
});

test("a condensed chat that is still too long ends the task, and the next request can go on", async () => {
  const { codex, operator } = await setup();
  await send(operator, "before");
  codex.answer((text) => {
    if (!isSummary(text)) return undefined;
    codex.refuseNext(TOO_LONG);
    return "They talked.";
  });
  codex.refuseNext(TOO_LONG);
  expect(ending(await send(operator, "after"))).toEqual([BRAIN_FAILURES.tooLong, true]);
  expect(asked(codex)).toEqual(["before", "after", "summary", "after"]);
  expect(replies(await send(operator, "next"))).toEqual(["Echo: next"]);
});

test("a short summary that is too long is not asked for again as it was", async () => {
  const { codex, operator } = await setup();
  await send(operator, "before");
  codex.refuseNext(TOO_LONG, TOO_LONG);
  expect(replies(await send(operator, "after"))).toEqual(["Echo: after"]);
  expect(asked(codex)).toEqual(["before", "after", "summary", "after"]);
});

test("a step that is too long is condensed in the middle of the work, and none is repeated", async () => {
  const { codex, operator } = await setup();
  await send(operator, "before");
  let runs = 0;
  const tools = watering(() => {
    runs++;
    codex.refuseNext(TOO_LONG);
  });
  expect(ending(await send(operator, "call:water_plants {}", tools))).toEqual(["completed"]);
  expect(asked(codex)).toContain("summary");
  expect(runs).toBe(1);
});

test("ChatGPT in Claude's place gets the chat condensed too", async () => {
  const { claude, codex, operator } = await setupClaude();
  await send(operator, "before");
  claude.fail(...BAD_KEY);
  codex.refuseNext(TOO_LONG);
  expect(replies(await send(operator, "after"))).toEqual(["Echo: after"]);
});

test.each([claudeKey, "Anthropic stream failed (overloaded_error)"])(
  "%s: from ChatGPT in Claude's place, these words are no reason of Claude's",
  async (message) => {
    const { claude, codex, operator } = await setupClaude();
    claude.refuseOnce(...BAD_KEY);
    const tools = watering(() =>
      codex.refuseNext({ status: 400, error: { code: "invalid_prompt", message } }),
    );
    const seen = await send(operator, "call:water_plants {}", tools);
    expect(ending(seen)).toEqual([BRAIN_FAILURES.provider, undefined]);
    expect(codex.requests).toHaveLength(2);
  },
);

test("a used-up plan ends the summary of a long chat, and the request that waits for it", async () => {
  const { codex, operator } = await setup();
  await send(operator, "before");
  codex.fail(400, tooLong, (text) => {
    if (text === "after") codex.refuseNext(USED_UP);
    return text === "after";
  });
  expect(ending(await send(operator, "after"))).toEqual([chatGptUsedUp, true]);
  expect(codex.requests.map(({ lastUserText }) => isSummary(lastUserText))).toEqual([
    false,
    false,
    true,
  ]);
});

test("a summary with an effort that is refused does not stop the request that waits for it", async () => {
  const { codex, operator } = await setup();
  await send(operator, "before");
  codex.refuseNext({ ...TOO_LONG, status: 400 }, { ...NO_EFFORT, status: 400 });
  // The summary has the effort that the thread began with, and Settings can have another by now.
  const seen = await (await begin(operator, "after", undefined, "max")).end();
  expect(replies(seen)).toEqual(["Echo: after"]);
  expect(asked(codex)).toEqual(["before", "after", "summary", "after"]);
});

/** Settings that count the summaries as they are started: each one reads its time limit first. */
function counted(settings: CompactionConfig) {
  let started = 0;
  const compaction: CompactionConfig = {
    ...settings,
    get limitMs() {
      started++;
      return 60_000;
    },
  };
  return { compaction, started: () => started };
}

test("a used-up plan ends the summary that comes before a request, and nothing follows", async () => {
  const { compaction, started } = counted({ compactAtTokens: 1 });
  const { codex, operator } = await setup(compaction);
  await send(operator, "before");
  codex.refuseNext(USED_UP);
  expect(ending(await send(operator, "after"))).toEqual([chatGptUsedUp, true]);
  // What a run prepares in the background is started before anyone hears of its end.
  expect(started()).toBe(1);
  expect(codex.requests).toHaveLength(2);
});

test("a summary in the background that meets a used-up plan is not started again in that run", async () => {
  const { compaction, started } = counted({ backgroundTriggerTokens: 1, keepRecentTokens: 1 });
  const { codex, operator, refused } = await setup(compaction);
  await send(operator, "before");
  codex.fail(429, JSON.stringify({ error: USED_UP.error }), isSummary);
  const tools = watering(() => until(() => refused().length === 1));
  expect(ending(await send(operator, "call:water_plants {}", tools))).toEqual(["completed"]);
  expect(started()).toBe(1);

  // The next run tries it once more.
  expect(ending(await send(operator, "after"))).toEqual(["completed"]);
  expect(started()).toBe(2);
});

test("a used-up plan ends the summary that is being prepared in the background", async () => {
  const signals: AbortSignal[] = [];
  const { codex, operator } = await setup({
    backgroundTriggerTokens: 1,
    keepRecentTokens: 1,
    summarize: ({ signal }) => {
      signals.push(signal!);
      return new Promise((_, reject) => signal!.addEventListener("abort", reject));
    },
  });
  await send(operator, "before");
  const tools = watering(() => codex.refuseNext(USED_UP));
  const seen = await send(operator, "call:water_plants {}", tools);
  expect(ending(seen)).toEqual([chatGptUsedUp, true]);
  expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
});

test("the summary for a chat that Claude and ChatGPT both refuse ends it with both reasons", async () => {
  const { claude, codex, operator } = await setupClaude();
  await send(operator, "before");
  claude.fail(...BAD_KEY);
  codex.fail(400, tooLong, (text) => {
    if (text === "after") codex.refuseNext(USED_UP);
    return text === "after";
  });
  expect((await send(operator, "after")).at(-1)).toMatchObject({
    message: claudeKey,
    also: { message: chatGptUsedUp },
    isFinal: true,
  });
  expect(codex.requests).toHaveLength(2);
});

test("the log has the status, the codes and the limits, and nothing else of a refusal", async () => {
  const { codex, operator, refused } = await setup();
  const resetsAt = inSeconds(5 * HOUR);
  codex.refuseNext({
    status: 429,
    error: {
      type: "usage_limit_reached",
      code: "account-private-1234",
      message: "private echo",
      plan_type: "private-plan",
      resets_at: resetsAt,
      resets_in_seconds: "private",
    },
    headers: {
      ...limits(100, 3, resetsAt),
      "x-codex-primary-window-minutes": "privateWord",
      "x-private-name-primary-used-percent": "12.5",
      "x-codex-active-limit": "account-private-5678",
      "x-codex-credits-has-credits": "False",
      "x-codex-credits-unlimited": "private",
      "x-codex-credits-balance": "12.34",
      "x-codex-rate-limit-reached-type": "a private sentence",
      "chatgpt-account-id": "acct-fixture",
      "set-cookie": "private=1",
      "x-request-id": "private-request",
      "retry-after": "private",
    },
  });
  await send(operator, "a private question");
  const [{ status, errorType, errorCode, ...rest }] = refused() as unknown as [
    Record<string, unknown>,
  ];
  expect({ status, errorType, errorCode }).toEqual({
    status: 429,
    errorType: "usage_limit_reached",
    errorCode: "other",
  });
  expect(rest).toMatchObject({
    resetsAt,
    resetsInSeconds: "other",
    activeLimit: "other",
    limitReached: "other",
    hasCredits: "False",
    hasUnlimitedCredits: "other",
    refusedIn: "status",
    limits: {
      "codex-primary-used-percent": 100,
      "codex-primary-reset-at": resetsAt,
      "codex-primary-window-minutes": "other",
      "codex-secondary-used-percent": 3,
      "codex-secondary-reset-at": resetsAt,
      "other-primary-used-percent": 12.5,
    },
  });
  const everything = JSON.stringify(refused());
  for (const secret of ["private", "acct-fixture", "12.34", "sentence", fakeCodexToken()])
    expect(everything).not.toContain(secret);
});
