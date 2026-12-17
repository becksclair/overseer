import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrainOperatorManager } from "./index.ts";
import { FIREWORKS_CONTEXT_WINDOW, fireworksRoute } from "./fireworks.ts";
import { requestedModel } from "./requested-model.ts";
import { startCompletionsFixture } from "./testing/completions-fixture.ts";
import { freshTestDirectory } from "./testing/test-directory.ts";

const latest = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const previous = "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast";

test("a late checkpoint mismatch prevents delivery of earlier text and never retries", async () => {
  const key = join(await freshTestDirectory("fireworks-checkpoint-"), "key");
  await writeFile(key, "fw_synthetic\n", { mode: 0o600 });
  const fixture = startCompletionsFixture();
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic checkpoint test",
    fireworksKeyFile: key,
    fireworksTestBaseUrl: fixture.baseUrl,
  });
  fixture.inspect(() => {
    const text = {
      model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
      choices: [{ index: 0, delta: { content: "private answer" }, finish_reason: "stop" }],
    };
    const usage = { model: "private wrong model", choices: [], usage: { completion_tokens: 2 } };
    return new Response(
      `data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  });
  try {
    const operator = await manager.create("test", 1, {
      instanceId: "fireworks",
      model: latest,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const events = await operator.events();
    await operator.dispatch({ kind: "prompt", text: "Question", commandId: "test" });
    const received = [];
    for await (const event of events) {
      received.push(event);
      if (["completed", "failed", "cancelled"].includes(event.kind)) break;
    }
    expect(received.at(-1)?.kind).toBe("failed");
    expect(received.some((e) => e.kind === "assistant-text")).toBe(false);
    expect(JSON.stringify(received)).not.toContain("private");
    expect(fixture.requests).toHaveLength(1);
  } finally {
    await manager.close();
    fixture.stop();
  }
});

for (const [id, other, checkpoint] of [
  [latest, previous, "1214"],
  [previous, latest, "1017"],
] as const) {
  test(`Fireworks ${checkpoint} reports only its own High request and refuses a different router`, async () => {
    const route = fireworksRoute(undefined, [], "http://127.0.0.1:1/v1", id);
    expect(FIREWORKS_CONTEXT_WINDOW).toBe(1_048_576);
    expect(route.model).toMatchObject({
      id,
      provider: "fireworks",
      name: `DeepSeek V4.1 Flash ${checkpoint} Ultrafast`,
      input: ["text", "image"],
      contextWindow: 1_048_576,
      maxTokens: 8192,
    });
    expect(route.streamOptions).toEqual({ maxTokens: 8192, maxRetries: 0 });
    const body = {
      model: id,
      messages: [{ role: "user", content: "private synthetic text" }],
      reasoning_effort: "high",
      max_tokens: 8192,
      stream: true,
    };
    expect(requestedModel(body, id)).toEqual({ model: id, effort: "high" });
    expect(requestedModel(body, other)).toBeUndefined();
    expect(requestedModel({ ...body, reasoning_effort: "low" }, id)).toBeUndefined();
    await expect(
      route.fetch(route.model.baseUrl + "/chat/completions", {
        method: "POST",
        body: JSON.stringify({ ...body, model: other }),
      }),
    ).rejects.toThrow("Unexpected Fireworks Brain request");
  });
}

test("a plain Brain question survives an overloaded router, and only that refusal is resent", async () => {
  const key = join(await freshTestDirectory("fireworks-overload-"), "key");
  await writeFile(key, "fw_synthetic\n", { mode: 0o600 });
  const fixture = startCompletionsFixture();
  const statuses = [503, 503];
  fixture.inspect(() => {
    const status = statuses.shift();
    if (status) return new Response("private refusal", { status });
  });
  const ask = async () => {
    const manager = new BrainOperatorManager({
      systemPrompt: "Synthetic overload test",
      fireworksKeyFile: key,
      fireworksTestBaseUrl: fixture.baseUrl,
    });
    const sent = fixture.requests.length;
    try {
      const operator = await manager.create("test", 1, {
        instanceId: "fireworks",
        model: latest,
        options: [{ id: "reasoningEffort", value: "high" }],
      });
      const events = await operator.events();
      await operator.dispatch({ kind: "prompt", text: "Question", commandId: "test" });
      for await (const event of events)
        if (["completed", "failed", "cancelled"].includes(event.kind))
          return [event.kind, fixture.requests.length - sent];
    } finally {
      await manager.close();
    }
  };
  try {
    expect(await ask()).toEqual(["completed", 3]);
    expect(new Set(fixture.requests.map((request) => request.model))).toEqual(new Set([latest]));
    for (const status of [400, 401, 402, 429, 500, 502]) {
      statuses.push(status);
      expect(await ask()).toEqual(["failed", 1]);
    }
  } finally {
    fixture.stop();
  }
});

test("production Fireworks requests always set stream_options.include_usage and context_length_exceeded_behavior", async () => {
  const key = join(await freshTestDirectory("fireworks-usage-"), "key");
  await writeFile(key, "fw_synthetic\n", { mode: 0o600 });
  const receivedBodies: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      receivedBodies.push(body);
      const text = {
        model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
      };
      const usage = {
        model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 12,
          total_tokens: 112,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      };
      return new Response(
        `data: ${JSON.stringify(text)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const manager = new BrainOperatorManager({
    systemPrompt: "Synthetic usage test",
    fireworksKeyFile: key,
    fireworksTestBaseUrl: `http://127.0.0.1:${server.port}/v1`,
  });
  try {
    const operator = await manager.create("usage-test", 1, {
      instanceId: "fireworks",
      model: latest,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const events = await operator.events();
    await operator.dispatch({ kind: "prompt", text: "Hello", commandId: "u1" });
    for await (const event of events) {
      if (["completed", "failed", "cancelled"].includes(event.kind)) break;
    }
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0]?.stream_options).toEqual({ include_usage: true });
    expect(receivedBodies[0]?.context_length_exceeded_behavior).toBe("error");
  } finally {
    await manager.close();
    server.stop(true);
  }
});
