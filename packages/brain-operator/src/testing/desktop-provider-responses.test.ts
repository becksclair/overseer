import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopMeter, type DesktopAdapterRecord } from "./desktop-provider-meter.ts";
import { freshTestDirectory } from "./test-directory.ts";

const marker = "synthetic-unrelated";
const model = "gpt-6.1-terra";
const body = JSON.stringify(
  {
    model,
    service_tier: "priority",
    instructions: marker,
    input: [
      {
        type: "message",
        content: [{ type: "input_image", image_url: marker.repeat(10000) }],
        reasoning: { effort: "low" },
        parallel_tool_calls: false,
      },
    ],
    reasoning: { summary: marker, effort: "high" },
    tools: [
      { type: "function", name: marker, parameters: { input: [], reasoning: { effort: "low" } } },
    ],
    parallel_tool_calls: true,
    stream: true,
  },
  null,
  2,
);
const headers = { "content-type": "text/event-stream" };
const encode = (value: string) => new TextEncoder().encode(value);
const sse = (type: string, data: object = {}) =>
  "event: " + type + "\r\ndata: " + JSON.stringify({ type, ...data }) + "\r\n\r\n";
const completed = (response: object = {}) =>
  sse("response.completed", { response: { status: "completed", ...response } });
const tool = (n: number, args: string) => ({
  type: "function_call",
  id: marker + n,
  call_id: "wire_" + n,
  name: "desktop_click",
  arguments: args,
  status: "completed",
});
const item = (index: number, stage: "added" | "done", args = "") =>
  sse("response.output_item." + stage, {
    output_index: index,
    item: { ...tool(index, args), status: stage === "added" ? "in_progress" : "completed" },
  });
const argsEvent = (index: number, delta: string, done = false, id = marker + index) =>
  sse("response.function_call_arguments." + (done ? "done" : "delta"), {
    output_index: index,
    item_id: id,
    [done ? "arguments" : "delta"]: delta,
    obfuscation: marker,
  });
async function fixture(provider: "openai" | "fireworks" = "openai") {
  const dir = await freshTestDirectory("responses-meter-");
  const path = join(dir, "provider-requests.jsonl");
  const meter = desktopMeter(provider, path, { syntheticTools: true });
  function read(index = 0) {
    function row(file: string) {
      const text = readFileSync(file, "utf8");
      expect(text.includes(marker)).toBe(false);
      return JSON.parse(text.trim().split("\n")[index]!);
    }
    return { request: row(path), tools: row(join(dir, "provider-tools.jsonl")) };
  }
  async function run(payload: string, wire = body) {
    const r = await meter(wire, async () => new Response(payload, { headers }));
    expect((await r.text()) === payload).toBe(true);
  }
  return { meter, read, run };
}

test("native terminal output is authoritative, exactly once, with the original call IDs and raw arguments", async () => {
  const { meter, read } = await fixture();
  const raw = [' { "x": "é" } ', '{"y":}', ""];
  const output = raw.map((args, n) => tool(n, args));
  const payload =
    sse("response.created", { response: { model, service_tier: "auto", input: marker } }) +
    sse("response.in_progress", { response: { instructions: marker } }) +
    raw
      .map(
        (args, n) =>
          item(n, "added") + argsEvent(n, args) + argsEvent(n, args, true) + item(n, "done", args),
      )
      .join("") +
    completed({
      model,
      service_tier: "fast",
      reasoning: { effort: "high", summary: marker },
      instructions: marker,
      tools: [{ name: marker }],
      output,
      usage: {
        input_tokens: 120,
        output_tokens: 7,
        input_tokens_details: { cached_tokens: 9 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
    });
  let write: DesktopAdapterRecord | undefined;
  const r = await meter(
    body,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const b of encode(payload)) c.enqueue(Uint8Array.of(b));
            c.close();
          },
        }),
        { headers },
      ),
    undefined,
    (record) => {
      write = record;
    },
  );
  expect((await r.text()) === payload).toBe(true);
  write!({
    taskOrdinal: 2,
    parsed: [{ name: "desktop_click", id: "wire_0", argumentsError: true }],
    rejection: "raw_arguments",
  });
  const { request, tools } = read();
  expect(request).toMatchObject({
    requested: { model, serviceTier: "priority", reasoningEffort: "high" },
    served: { model, serviceTier: "fast", reasoningEffort: "high" },
    firstTokenMs: expect.any(Number),
    status: "completed",
    nativeEnd: "completed",
    usage: { inputTokens: 120, cachedInputTokens: 9, outputTokens: 7, reasoningTokens: 3 },
  });
  expect(tools).toMatchObject({
    partial: false,
    requestedToolCount: 1,
    parallelToolCalls: true,
    count: 3,
    parsedCount: 1,
    rejection: "raw_arguments",
    taskOrdinal: 2,
  });
  expect(
    tools.calls.map((c: Record<string, unknown>) => [c.index, c.name, c.id, c.arguments]),
  ).toEqual(raw.map((args, n) => [n, "desktop_click", "wire_" + n, args]));
});

test("no served tier or effort inferred from preliminary metadata, echoes, summaries or Chat choices", async () => {
  const { run, read } = await fixture();
  const fake = { model, reasoning: { effort: "high" }, service_tier: "priority" };
  await run(
    sse("response.created", { response: fake }) +
      sse("response.output_item.added", { item: { type: "reasoning", summary: marker } }) +
      sse("unrelated", {
        ...fake,
        choices: [{ delta: { content: marker, tool_calls: [{ index: 0, id: marker }] } }],
      }) +
      completed({
        model,
        reasoning_effort: "high",
        output: [
          { type: "message", content: marker },
          { type: "reasoning", summary: marker },
          tool(2, "{}"),
        ],
      }),
  );
  const { request, tools } = read();
  expect(request.served).toEqual({ model, reasoningEffort: null, serviceTier: null });
  expect(request.firstTokenMs).toBeNull();
  expect(tools.calls).toMatchObject([{ index: 2, id: "wire_2" }]);
  expect(tools.count).toBe(1);
});

test("terminal event without output uses matched native item events, never joins interleaved calls", async () => {
  const { run, read } = await fixture();
  await run(
    item(3, "added") +
      item(1, "added") +
      argsEvent(3, '{"x":') +
      argsEvent(1, "*") +
      argsEvent(3, "2}") +
      argsEvent(1, "*", true) +
      item(3, "done", '{"x":2}') +
      completed({ model }),
  );
  expect(read().tools).toMatchObject({
    count: 2,
    partial: false,
    calls: [
      { index: 1, id: "wire_1", arguments: "*" },
      { index: 3, id: "wire_3", arguments: '{"x":2}' },
    ],
  });
  await run(item(0, "added") + argsEvent(0, "{}", true, "wrong") + completed({ model }));
  expect(read(1).tools).toMatchObject({ partial: true, count: null, calls: [] });
  await run(item(0, "added") + argsEvent(0, "{}", true) + completed({ model, output: [] }));
  expect(read(2).tools).toMatchObject({ count: 0, calls: [] });
});

test("response.completed closes the receipt before a downstream reader stops, with no DONE", async () => {
  const { meter, read } = await fixture();
  const r = await meter(
    body,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              encode(
                sse("response.output_text.delta", { delta: marker }) + completed({ output: [] }),
              ),
            );
          },
        }),
        { headers },
      ),
  );
  const reader = r.body!.getReader();
  await reader.read();
  expect(read().request).toMatchObject({ status: "completed", firstTokenMs: expect.any(Number) });
  await reader.cancel();
  expect(read().request.status).toBe("completed");
});

test("incomplete, failed, error, truncated and cancelled responses stay distinct and partial", async () => {
  const { run, read, meter } = await fixture();
  const cases = [
    [
      "incomplete",
      sse("response.incomplete", { response: { status: "incomplete", output: [tool(0, "{}")] } }),
    ],
    ["failed", sse("response.failed", { response: { error: { message: marker } } })],
    ["error", sse("error", { message: marker })],
    ["truncated", "data: [DONE]\n\n"],
    ["truncated", sse("response.in_progress")],
    ["cancelled", sse("response.cancelled", { response: { status: "cancelled" } })],
  ] as const;
  for (const [index, [end, payload]] of cases.entries()) {
    await run(item(0, "added") + argsEvent(0, '{"x":') + payload);
    const { request, tools } = read(index);
    expect(request).toMatchObject({
      nativeEnd: end,
      status: end === "cancelled" ? "cancelled" : "failed",
    });
    expect(tools.partial).toBe(true);
  }
  const r = await meter(body, async () => new Response(new ReadableStream({}), { headers }));
  await r.body!.cancel();
  expect(read(cases.length).request).toMatchObject({ nativeEnd: "cancelled", status: "cancelled" });
});

test("redaction applies to native output and fallback, without retaining private item ids", async () => {
  const { run, read } = await fixture();
  const unsafe = '{"password":"' + marker + '"}';
  await run(completed({ output: [tool(0, unsafe)] }));
  await run(item(0, "added") + argsEvent(0, unsafe, true) + completed({ model }));
  for (const i of [0, 1])
    expect(read(i).tools).toMatchObject({
      redacted: true,
      partial: true,
      calls: [{ arguments: null }],
    });
});

test("only OpenAI with a top-level input array selects Responses", async () => {
  for (const provider of ["fireworks", "openai"] as const) {
    const { run, read } = await fixture(provider);
    const payload = 'data: {"choices":[{"delta":{"content":"text"}}]}\n\ndata: [DONE]\n\n';
    await run(
      payload,
      JSON.stringify({
        model,
        input: provider === "fireworks" ? [] : "other",
        messages: [{ input: [] }],
        reasoning_effort: "medium",
      }),
    );
    expect(read().request).toMatchObject({
      status: "completed",
      requested: { reasoningEffort: "medium" },
      firstTokenMs: expect.any(Number),
    });
  }
});

test("matched deltas survive a completed response without a final list, never a truncation", async () => {
  const { run, read } = await fixture();
  const data = item(4, "added") + argsEvent(4, '{"a":') + argsEvent(4, "5") + argsEvent(4, "5");
  await run(data + completed({ model }));
  expect(read().tools).toMatchObject({
    count: 1,
    partial: false,
    calls: [{ id: "wire_4", arguments: '{"a":55' }],
  });
  await run(data);
  expect(read(1).tools).toMatchObject({ count: null, partial: true, calls: [] });
});

test("instructions and echoed inputs stay out of raw evidence, and oversized output fails closed", async () => {
  const { run, read } = await fixture();
  const args = JSON.stringify({ instructions: marker, input: [marker] });
  await run(completed({ output: [tool(0, args)] }));
  expect(read().tools).toMatchObject({ redacted: true, calls: [{ arguments: null }] });
  await run(completed({ output: [tool(0, "x".repeat(17000))] }));
  expect(read(1).tools).toMatchObject({ overflow: true, partial: true, calls: [] });
});

test("broken response stream is truncated, malformed events never become a verified completion", async () => {
  const { meter, read, run } = await fixture();
  const r = await meter(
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
  await expect(r.text()).rejects.toThrow(/^Desktop provider request failed$/);
  expect(read().request).toMatchObject({ nativeEnd: "truncated", status: "failed" });
  await run("data: " + marker + "\n\n" + completed({ model, output: [] }));
  expect(read(1).request.status).toBe("unavailable");
  expect(read(1).tools.partial).toBe(true);
});
