import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { desktopMeter } from "./desktop-provider-meter.ts";
import { freshTestDirectory } from "./test-directory.ts";

const marker = "synthetic-private-marker";
const terra = "gpt-6.1-terra";
const deepseek = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const checkpoint = "accounts/fireworks/models/deepseek-v4p1-flash-1214";
const body = JSON.stringify({
  messages: [
    {
      content: [
        {
          model: deepseek,
          service_tier: "default",
          reasoning_effort: "low",
          image_url: marker.repeat(10000),
        },
      ],
    },
  ],
  tools: [{ description: '"},"model":"nested",\\' }],
  model: terra,
  stream: true,
  reasoning_effort: "high",
  service_tier: "priority",
});
const served = { model: terra, service_tier: "fast", reasoning_effort: "high" };
const encode = (value: string) => new TextEncoder().encode(value);
const event = (value: unknown) => "data: " + JSON.stringify(value) + "\r\n\r\n";
const done = "data: [DONE]\n\n";
const headers = { "content-type": "text/event-stream; charset=utf-8", "x-synthetic": "kept" };
const delta = (value: unknown) => event({ choices: [{ delta: value }] });

async function fixture(provider: "fireworks" | "openai" = "openai") {
  const dir = await freshTestDirectory("desktop-meter-");
  const path = join(dir, "provider-requests.jsonl");
  const meter = desktopMeter(provider, path);
  function rows() {
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain(marker);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    return text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  return { dir, path, meter, rows };
}

test("commits an unavailable receipt before fetch and projects only native fields across split SSE", async () => {
  const { path, meter, rows } = await fixture();
  expect(existsSync(path)).toBe(false);
  const bytes = encode(
    ": comment\r\n\r\n" +
      delta({ role: "assistant", content: "" }) +
      event({
        ...served,
        id: marker,
        choices: [
          { delta: { tool_calls: [{ id: marker, function: { name: marker, arguments: "ä" } }] } },
        ],
      }) +
      event({
        usage: {
          prompt_tokens: 120,
          completion_tokens: 30,
          completion_tokens_details: { reasoning_tokens: 4 },
          prompt_tokens_details: { cached_tokens: 9 },
          cost_usd: 0.003,
        },
      }) +
      done,
  );
  let snapshot: Record<string, unknown> = {};
  const response = await meter(body, async () => {
    snapshot = rows()[0];
    return new Response(
      new ReadableStream({
        start(c) {
          for (const b of bytes) c.enqueue(Uint8Array.of(b));
          c.close();
        },
      }),
      { headers, status: 201 },
    );
  });
  expect(snapshot).toMatchObject({
    index: 1,
    provider: "openai",
    requested: { model: terra, serviceTier: "priority", reasoningEffort: "high" },
    served: { model: null, serviceTier: null, reasoningEffort: null },
    status: "unavailable",
    durationMs: null,
    firstTokenMs: null,
    usage: null,
    costBasis: "unknown",
    costUsd: null,
  });
  expect(response.status).toBe(201);
  expect(response.headers.get("x-synthetic")).toBe("kept");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(rows()).toEqual([
    {
      ...snapshot,
      status: "completed",
      durationMs: expect.any(Number),
      firstTokenMs: expect.any(Number),
      served: { model: terra, serviceTier: "fast", reasoningEffort: "high" },
      usage: { inputTokens: 120, cachedInputTokens: 9, outputTokens: 30, reasoningTokens: 4 },
      costUsd: 0.003,
      costBasis: "reported",
    },
  ]);
  expect(rows()[0].firstTokenMs).toBeLessThanOrEqual(rows()[0].durationMs);
});

test("DeepSeek missing tier and effort stay absent, cumulative usage is never double counted", async () => {
  const { meter, rows } = await fixture("fireworks");
  const data =
    event({
      model: checkpoint,
      choices: [{ delta: { reasoning_content: marker } }],
      usage: { prompt_tokens: 10, completion_tokens: 1 },
    }) +
    event({
      usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 0, completion_tokens: 9, cost: 8 },
    }) +
    done;
  const response = await meter(
    JSON.stringify({ model: deepseek, reasoning_effort: "high", stream: true }),
    async () => new Response(data, { headers }),
  );
  expect(await response.text()).toBe(data);
  expect(rows()[0]).toMatchObject({
    provider: "fireworks",
    requested: { model: deepseek, serviceTier: null, reasoningEffort: "high" },
    served: { model: checkpoint, serviceTier: null, reasoningEffort: null },
    status: "completed",
    firstTokenMs: expect.any(Number),
    usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 9, reasoningTokens: null },
    costUsd: null,
    costBasis: "unknown",
  });
});

test("first bytes pass immediately and consumer cancellation propagates without draining", async () => {
  const { meter, rows } = await fixture();
  const first = encode(
    event({
      ...served,
      choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: marker }] } }],
    }),
  );
  let cancelled = false;
  const response = await meter(
    body,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(first);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers },
      ),
  );
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(first);
  await reader.cancel(marker);
  expect(cancelled).toBe(true);
  expect(rows()[0]).toMatchObject({
    status: "cancelled",
    firstTokenMs: null,
    served: { model: terra, serviceTier: "fast" },
  });
});

test("signal abort before send, during fetch and during a stalled response", async () => {
  const { meter, rows } = await fixture();
  const first = new AbortController();
  first.abort(marker);
  let sends = 0;
  await expect(
    meter(
      body,
      async () => {
        sends++;
        return new Response();
      },
      first.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(sends).toBe(0);
  const beforeHeaders = new AbortController();
  await expect(
    meter(
      body,
      async () => {
        beforeHeaders.abort(marker);
        throw new Error(marker);
      },
      beforeHeaders.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  const abort = new AbortController();
  const response = await meter(
    body,
    async () => new Response(new ReadableStream({}), { headers }),
    abort.signal,
  );
  const read = response.body!.getReader().read();
  abort.abort(marker);
  await expect(read).rejects.toMatchObject({ name: "AbortError" });
  expect(rows().map((r) => [r.index, r.status])).toEqual([
    [1, "cancelled"],
    [2, "cancelled"],
  ]);
});

test("independent concurrent sends retain order across network, HTTP and stream failures", async () => {
  const { meter, rows } = await fixture();
  const pending = Promise.withResolvers<Response>();
  const a = meter(body, () => pending.promise);
  const b = await meter(body, async () => new Response(marker, { status: 429 }));
  expect(b.status).toBe(429);
  await b.body?.cancel();
  expect(rows().map((r) => r.status)).toEqual(["unavailable", "failed"]);
  pending.reject(new Error(marker));
  await expect(a).rejects.toThrow(/^Desktop provider request failed$/);
  const broken = await meter(
    body,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error(marker));
          },
        }),
        { headers },
      ),
  );
  await expect(broken.text()).rejects.toThrow(/^Desktop provider request failed$/);
  expect(rows().map((r) => [r.index, r.status])).toEqual([
    [1, "failed"],
    [2, "failed"],
    [3, "failed"],
  ]);
});

test("DONE closes the receipt before the SDK stops reading, missing DONE and in-band errors fail", async () => {
  const { meter, rows } = await fixture();
  const data = event({ ...served, service_tier: "priority" }) + delta({ content: marker }) + done;
  const response = await meter(
    body,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encode(data));
          },
        }),
        { headers },
      ),
  );
  const reader = response.body!.getReader();
  await reader.read();
  expect(rows()[0]).toMatchObject({
    status: "completed",
    served: { serviceTier: "priority" },
    firstTokenMs: expect.any(Number),
  });
  await reader.cancel();
  for (const payload of [
    delta({ content: marker }),
    event({ error: { message: marker } }) + done,
  ]) {
    const r = await meter(body, async () => new Response(payload, { headers }));
    expect(await r.text()).toBe(payload);
  }
  expect(rows().map((r) => r.status)).toEqual(["completed", "failed", "failed"]);
});

test("private strings, malformed events and contradicting native evidence never become a match", async () => {
  const { meter, rows } = await fixture();
  const data =
    event(served) +
    event({ model: marker, service_tier: "priority", reasoning_effort: marker }) +
    done;
  const r = await meter(body, async () => new Response(data, { headers }));
  expect(await r.text()).toBe(data);
  expect(rows()[0].served).toEqual({
    model: "other",
    serviceTier: "other",
    reasoningEffort: "other",
  });
  const bad = "data: " + marker + "\n\n" + done;
  const second = await meter(
    JSON.stringify({ model: marker, service_tier: marker, reasoning_effort: marker }),
    async () => new Response(bad, { headers }),
  );
  expect(await second.text()).toBe(bad);
  expect(rows()[1]).toMatchObject({
    status: "unavailable",
    requested: { model: "other", serviceTier: "other", reasoningEffort: "other" },
  });
});

const check = (name: string) =>
  expect(() => desktopMeter("openai", name)).toThrow(/^Desktop provider receipt unavailable$/);

test("requires a fresh private destination and refuses a replaced file before another send", async () => {
  const { dir, path, meter } = await fixture();
  check("provider-requests.jsonl");
  check(join(dir, marker));
  chmodSync(dir, 0o755);
  check(path);
  chmodSync(dir, 0o700);
  const other = join(dir, "unrelated");
  writeFileSync(other, marker);
  symlinkSync(other, path);
  check(path);
  unlinkSync(path);
  await (await meter(body, async () => new Response(done, { headers }))).text();
  check(path);
  unlinkSync(path);
  symlinkSync(other, path);
  let sent = false;
  await expect(
    meter(body, async () => {
      sent = true;
      return new Response();
    }),
  ).rejects.toThrow(/^Desktop provider receipt unavailable$/);
  expect(sent).toBe(false);
  expect(readFileSync(other, "utf8")).toBe(marker);
});

test("SSE comments and split line endings do not turn metadata into tokens", async () => {
  const { meter, rows } = await fixture();
  for (const newline of ["\n", "\r", "\r\n"]) {
    const data = [
      ": ping",
      "event: message",
      'data: {"choices":',
      'data: [{"delta":{"role":"assistant","content":""}}],"model":"gpt-6.1-terra"}',
      "",
      "data: [DONE]",
      "",
      "",
    ].join(newline);
    const r = await meter(
      body,
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (const b of encode(data)) c.enqueue(Uint8Array.of(b));
              c.close();
            },
          }),
          { headers },
        ),
    );
    expect(await r.text()).toBe(data);
    expect(rows().at(-1)).toMatchObject({
      status: "completed",
      firstTokenMs: null,
      served: { model: terra, serviceTier: null, reasoningEffort: null },
    });
  }
});

test("publication failure after admission aborts consumption and leaves the original unavailable row", async () => {
  const { meter, dir, rows } = await fixture();
  const response = await meter(body, async () => new Response(done, { headers }));
  chmodSync(dir, 0o755);
  try {
    await expect(response.text()).rejects.toThrow(/^Desktop provider receipt unavailable$/);
    expect(rows()[0]).toMatchObject({ status: "unavailable", durationMs: null });
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("an SDK that stops reading at an in-band error still leaves a failed request", async () => {
  for (const payload of [
    event({ error: { message: marker } }),
    "event: error\n" + event({ message: marker }),
  ]) {
    const { meter, rows } = await fixture();
    const response = await meter(
      body,
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(encode(payload));
            },
          }),
          { headers },
        ),
    );
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(encode(payload));
    await reader.cancel();
    expect(rows()[0].status).toBe("failed");
  }
});
