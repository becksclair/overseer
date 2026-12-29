/**
 * Loopback stand-in for Anthropic's Messages API (`/v1/messages`), SSE only. Each request is
 * answered with `Echo: <last user text>`, or the text `answer` returns for it, streamed in small
 * deltas. It records what each request asked for, including refused ones. Exported as
 * `@overseer/brain-operator/testing/anthropic` for tests only; the daemon never imports it.
 */

import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { answerPause } from "./answer-pause.ts";
import { freshTestDirectory } from "./test-directory.ts";
import { messageText as text } from "./message-text.ts";

type Message = { role?: string; content?: unknown };

export type MessagesRequest = {
  /** The query string the request was sent with. */
  search: string;
  model: string | undefined;
  maxTokens: unknown;
  thinking: unknown;
  outputConfig: unknown;
  /** The system field exactly as sent. */
  system: unknown;
  /** The tool list of the request, and its messages, exactly as sent. */
  tools: unknown;
  toolChoice: unknown;
  messages: readonly { role?: unknown; content?: unknown }[];
  apiKey: string | null;
  authorization: string | null;
  version: string | null;
  beta: string | null;
  userAgent: string | null;
  /** Every header name the request carried, lowercased and sorted. */
  headers: string[];
  /** Every top-level field the request sent, so an unexpected one shows up. */
  fields: string[];
  roles: string[];
  /** Each message with text, as `role: text`. */
  dialogue: string[];
  lastUserText: string;
  /** The content of the last user message as sent, with its images. */
  lastUserContent: unknown;
  /** The effort marker at the end of the conversation, which a foreground Brain request carries. */
  effort: unknown;
};

type Refusal = { status: number; body: string; headers?: Record<string, string> };

export function startAnthropicFixture() {
  const requests: MessagesRequest[] = [];
  let completed = 0;
  let cancelled = 0;
  let stray = 0;
  let redirectTo: string | undefined;
  let failure: Refusal | undefined;
  let answerWith: ((lastUserText: string) => string | undefined) | undefined;
  const pause = answerPause();
  let holdOpen = false;
  let callTool = false;
  let toolName = "lookup";
  let toolCalls = 0;
  let servedModel: string | undefined;
  let edit: ((events: SseEvent[]) => SseEvent[]) | undefined;
  const refusals: Refusal[] = [];
  const started: Array<() => void> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A paused answer waits as long as the test does.
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/__state")
        return Response.json({ requests: requests.length, completed });
      if (url.pathname !== "/v1/messages" || req.method !== "POST") {
        stray++;
        return new Response("not found", { status: 404 });
      }
      const body = (await req.json()) as Record<string, unknown> & {
        model?: string;
        messages?: Message[];
      };
      const messages = body.messages ?? [];
      const lastUser = messages.findLast((m) => m.role === "user");
      const lastUserText = text(lastUser);
      requests.push({
        search: url.search,
        model: body.model,
        maxTokens: body.max_tokens,
        thinking: body.thinking,
        outputConfig: body.output_config,
        system: body.system,
        tools: body.tools,
        toolChoice: body.tool_choice,
        messages,
        apiKey: req.headers.get("x-api-key"),
        authorization: req.headers.get("authorization"),
        version: req.headers.get("anthropic-version"),
        beta: req.headers.get("anthropic-beta"),
        userAgent: req.headers.get("user-agent"),
        headers: [...req.headers.keys()].toSorted(),
        fields: Object.keys(body).toSorted(),
        roles: messages.map((m) => String(m.role)),
        dialogue: messages.flatMap((m) => (text(m) ? [`${m.role}: ${text(m)}`] : [])),
        lastUserText,
        lastUserContent: lastUser?.content,
        effort: (messages.at(-1) as { output_config?: { effort?: unknown } } | undefined)
          ?.output_config?.effort,
      });
      // Recorded first, so a refused or redirected request still shows what it asked for.
      if (redirectTo) return Response.redirect(redirectTo, 307);
      if (failure) return new Response(failure.body, failure);
      const refusal = refusals.shift();
      if (refusal) return new Response(refusal.body, refusal);
      started.shift()?.();
      const callsTool = callTool || toolCalls-- > 0;
      const answer = answerWith?.(lastUserText) ?? `Echo: ${lastUserText}`;
      const whole: SseEvent[] = [
        [
          "message_start",
          {
            message: {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              model: servedModel ?? body.model ?? "fixture",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        ],
        ...(callsTool ? toolCall(toolName) : textAnswer(answer)),
        ["content_block_stop", { index: 0 }],
        [
          "message_delta",
          {
            delta: { stop_reason: callsTool ? "tool_use" : "end_turn" },
            usage: { output_tokens: 5 },
          },
        ],
        ["message_stop", {}],
      ];
      const events = edit?.(whole) ?? whole;
      const pausing = pause.next();
      let done = false;
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for (const [type, data] of events) {
              if (type === "content_block_stop") await pausing?.();
              controller.enqueue(
                new TextEncoder().encode(
                  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
                ),
              );
            }
            if (holdOpen) return;
            completed++;
            done = true;
            controller.close();
          } catch {
            // The client went away (abort); nothing left to send.
          }
        },
        cancel() {
          if (!done) cancelled++;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    /** Responses streamed through `message_stop`. */
    get completed() {
      return completed;
    },
    /** Requests to any other path or method. */
    get stray() {
      return stray;
    },
    /** Responses the client closed before `message_stop`. */
    get cancelled() {
      return cancelled;
    },
    redirect(url: string) {
      redirectTo = url;
    },
    answer(answer: (lastUserText: string) => string | undefined) {
      answerWith = answer;
    },
    /** Answer every request with a call to a tool it was never offered, instead of text. */
    callTool() {
      callTool = true;
    },
    /** Answer only the next request with a tool call. */
    callToolOnce(name = "lookup") {
      toolName = name;
      toolCalls = 1;
    },
    /** Report another model as the one that answered. */
    serveAs(model: string) {
      servedModel = model;
    },
    /** Change the events every later answer streams. */
    editStream(change: (events: SseEvent[]) => SseEvent[]) {
      edit = change;
    },
    /** Leave every later answer's connection open after its last event. */
    holdOpen() {
      holdOpen = true;
    },
    /** Refuse the next request only; calls queue up. */
    refuseOnce(status: number, body: string, headers?: Record<string, string>) {
      refusals.push({ status, body, headers });
    },
    fail(status: number, body: string, headers?: Record<string, string>) {
      failure = { status, body, headers };
    },
    ...pause.controls,
    /** Resolves when a request arrives; each request resolves one waiter, in order. */
    nextRequest: () => new Promise<void>((resolve) => started.push(resolve)),
    stop: () => server.stop(true),
  };
}

/** An invented key in the Anthropic API-key shape; it opens nothing. */
export const FIXTURE_ANTHROPIC_KEY = "sk-ant-api03-fixture-not-a-real-key-000000";

/** A private Anthropic key file in a fresh temp directory, removed when the calling test finishes. */
export async function fixtureAnthropicCredentials(key = FIXTURE_ANTHROPIC_KEY): Promise<string> {
  const path = join(await freshTestDirectory("overseer-anthropic-"), "anthropic.json");
  await writeFile(path, JSON.stringify({ anthropic: { type: "api_key", key } }), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export type SseEvent = [string, Record<string, unknown>];

const textAnswer = (answer: string): SseEvent[] => [
  ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
  ...(answer.match(/.{1,6}/gs) ?? []).map((delta): SseEvent => [
    "content_block_delta",
    { index: 0, delta: { type: "text_delta", text: delta } },
  ]),
];

const toolCall = (name: string): SseEvent[] => [
  [
    "content_block_start",
    {
      index: 0,
      content_block: { type: "tool_use", id: "toolu_fixture", name, input: {} },
    },
  ],
  ["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }],
];
