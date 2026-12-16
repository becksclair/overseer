import { expect, test } from "bun:test";
import { pinnedCompletionsFetch } from "../chat-completions.ts";
import { terraResponses } from "./desktop-terra.ts";

const model = "gpt-6.1-terra";
const name = "desktop_observe";
const tool = {
  name,
  parameters: { type: "object", properties: { app: { type: "string" } } },
  description: "One observation.",
};
const options = {
  model,
  reasoning_effort: "high",
  service_tier: "priority",
  store: false,
  stream: true,
  parallel_tool_calls: true,
  max_completion_tokens: 8192,
  tools: [{ type: "function", function: tool }],
};
const fn = { id: "call_input", type: "function", function: { name, arguments: '{"app":"Notes"}' } };
const image = "data:image/png;base64,AA==";
const request = {
  ...options,
  messages: [
    { role: "system", content: "Use the current target." },
    { role: "user", content: "Look at Notes instead." },
    { role: "assistant", content: null, tool_calls: [fn] },
    { role: "tool", tool_call_id: fn.id, content: "Fenced result" },
    {
      role: "user",
      content: [
        { type: "text", text: "Notes" },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ],
};

test("the verified Pi turn reaches Responses with the same scope, image and call IDs", () => {
  expect(terraResponses.encode(request)).toEqual({
    model,
    reasoning: { effort: "high" },
    service_tier: "priority",
    store: false,
    stream: true,
    parallel_tool_calls: true,
    max_output_tokens: 8192,
    tools: [{ type: "function", ...tool, strict: false }],
    input: [
      ...request.messages.slice(0, 2),
      { type: "function_call", call_id: fn.id, ...fn.function },
      { type: "function_call_output", call_id: fn.id, output: "Fenced result" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Notes" },
          { type: "input_image", image_url: image },
        ],
      },
    ],
  });
});
test("the report-only request keeps the host instruction after the observed image and offers no tools", () => {
  const stop = { role: "system", content: "Report only." };
  const encoded = terraResponses.encode({
    ...request,
    tools: [],
    tool_choice: "none",
    messages: [...request.messages, stop],
  });
  expect(encoded).not.toHaveProperty("tools");
  expect(encoded).toHaveProperty("tool_choice", "none");
  expect(encoded).toHaveProperty("parallel_tool_calls", true);
  expect((encoded.input as unknown[]).at(-1)).toEqual(stop);
});
test("unsupported formats and unrelated endpoints fail before a provider send", async () => {
  for (const delta of [
    { model: "gpt-6.1-terra-other" },
    { service_tier: "default" },
    { reasoning_effort: "none" },
    { store: true },
    {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://example.test/secret" } }],
        },
      ],
    },
    { messages: [{ role: "tool", tool_call_id: null, content: "fenced" }] },
    { tools: [{ type: "computer_use_preview" }] },
  ])
    expect(() => terraResponses.encode({ ...request, ...delta })).toThrow();
  let called = 0;
  const route = pinnedCompletionsFetch(
    "https://example.test/v1",
    async () => {
      called++;
      return undefined;
    },
    { label: "Terra", fields: new Set(Object.keys(request)), responses: terraResponses },
  );
  await expect(
    route("https://example.test/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify(request),
    }),
  ).rejects.toThrow();
  expect(called).toBe(0);
});

const call = (id: string, args: string) => ({
  type: "function_call",
  id: "provider-item-" + id,
  call_id: id,
  arguments: args,
  name,
  status: "completed",
});
const end = {
  model,
  status: "completed",
  reasoning: { effort: "high" },
  service_tier: "fast",
  output: [
    { type: "reasoning", summary: [{ text: "PRIVATE reasoning" }] },
    call("A", "{}"),
    call("B", "{"),
  ],
  usage: {
    input_tokens: 312,
    output_tokens: 22,
    input_tokens_details: { cached_tokens: 170 },
    output_tokens_details: { reasoning_tokens: 13 },
  },
};
function stream(event: object) {
  const encoder = new TextEncoder();
  const text = [
    ": keepalive",
    "",
    "event: response.output_item.added",
    'data: {"type":"response.output_item.added","output_index":1}',
    "",
    "event: terminal",
    "data: " + JSON.stringify(event),
    "",
    "",
  ].join("\r\n");
  const bytes = encoder.encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
  );
}
const completed = (delta: object = {}) =>
  stream({ type: "response.completed", response: { ...end, ...delta } });
async function read(response: Response) {
  const body = await (await terraResponses.decode(response)).text();
  expect(body).not.toContain("PRIVATE");
  expect(body).not.toContain("provider-item");
  expect(body).toEndWith("data: [DONE]\n\n");
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)));
}
test("emit every native function once, including malformed arguments, and no thought content", async () => {
  const rows = await read(completed());
  expect(
    rows.flatMap((r) =>
      r.choices.flatMap((c: { delta: { tool_calls?: unknown[] } }) => c.delta.tool_calls ?? []),
    ),
  ).toEqual([
    { type: "function", index: 0, id: "A", function: { name, arguments: "{}" } },
    { type: "function", index: 1, id: "B", function: { name, arguments: "{" } },
  ]);
  expect(rows.find((r) => r.usage)?.usage).toMatchObject({
    prompt_tokens: 312,
    completion_tokens: 22,
    prompt_tokens_details: { cached_tokens: 170 },
    completion_tokens_details: { reasoning_tokens: 13 },
  });
});
test("only terminal assistant output is returned to Pi", async () => {
  const rows = await read(
    completed({
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "A visible résumé." }],
        },
      ],
    }),
  );
  expect(
    rows
      .flatMap((r) => r.choices.map((c: { delta: { content?: string } }) => c.delta.content ?? ""))
      .join(""),
  ).toBe("A visible résumé.");
});
test("a refusal, partial response, or changed model cannot leak a sibling tool call", async () => {
  for (const bad of [
    stream({ type: "response.failed", response: { ...end, error: { message: "PRIVATE" } } }),
    stream({ type: "response.incomplete", response: end }),
    stream({ type: "response.in_progress" }),
    completed({ status: "incomplete" }),
    completed({ model: "other" }),
    completed({ reasoning: { effort: "low" } }),
    completed({
      output: [
        ...end.output,
        { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "PRIVATE" }] },
      ],
    }),
    completed({ output: [...end.output, { type: "computer_call" }] }),
  ])
    await expect(terraResponses.decode(bad)).rejects.toThrow("Invalid Terra response");
});
