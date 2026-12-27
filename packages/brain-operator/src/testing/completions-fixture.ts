/**
 * Loopback stand-in for an OpenAI-compatible chat completions endpoint (Ollama Cloud's
 * `/v1/chat/completions`), SSE only. Each request is answered with `Echo: <last user text>`, or the
 * text `answer` returns for it, streamed in small deltas. It records what each request asked for,
 * including refused ones. Exported as `@overseer/brain-operator/testing/completions` for tests only;
 * the daemon never imports it.
 */

import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { answerPause } from "./answer-pause.ts";
import { freshTestDirectory } from "./test-directory.ts";
import { messageText as text } from "./message-text.ts";

type Message = { role?: string; content?: unknown };
type Tool = { function: { name: string; description: string } };
type Inspect = (messages: Message[], tools: Tool[], toolChoice?: unknown) => Response | void;

export type CompletionsRequest = {
  model: string | undefined;
  /** The wire value Pi mapped the chosen effort to. */
  reasoningEffort: string | undefined;
  contextLengthExceededBehavior?: string;
  parallelToolCalls?: boolean;
  authorization: string | null;
  accept: string | null;
  contentType: string | null;
  /** Every header name the request carried, lowercased and sorted. */
  headers: string[];
  /** Every top-level field the request sent, so an unexpected one shows up. */
  fields: string[];
  roles: string[];
  systemText: string;
  lastUserText: string;
  tools: number;
  /** The output cap the request carried. */
  maxTokens: number | undefined;
};

/** How each answer ends: without usage, cut off at its length limit, or calling a tool. */
export type CompletionsEnding = {
  usage?: false;
  finishReason?: "stop" | "length" | "tool_calls";
  toolCall?: string | string[];
  toolArguments?: string;
  toolCallId?: string;
};

export function startCompletionsFixture() {
  const requests: CompletionsRequest[] = [];
  let completed = 0;
  let cancelled = 0;
  let stray = 0;
  let redirectTo: string | undefined;
  let failure: { status: number; body: string } | undefined;
  let answerWith: ((lastUserText: string) => string | undefined) | undefined;
  const pause = answerPause();
  let ending: CompletionsEnding = {};
  let inspect: Inspect | undefined;
  const started: Array<() => void> = [];
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A paused answer waits as long as the test does.
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/__state") {
        return Response.json({ requests: requests.length, completed });
      }
      if (new URL(req.url).pathname !== "/v1/chat/completions" || req.method !== "POST") {
        stray++;
        return new Response("not found", { status: 404 });
      }
      const body = (await req.json()) as Record<string, unknown> & {
        model?: string;
        reasoning_effort?: string;
        messages?: Message[];
        tools?: Tool[];
        max_tokens?: number;
      };
      const messages = body.messages ?? [];
      const lastUserText = text(messages.findLast((m) => m.role === "user"));
      requests.push({
        model: body.model,
        reasoningEffort: body.reasoning_effort,
        ...(typeof body.context_length_exceeded_behavior === "string" && {
          contextLengthExceededBehavior: body.context_length_exceeded_behavior,
        }),
        ...(typeof body.parallel_tool_calls === "boolean" && {
          parallelToolCalls: body.parallel_tool_calls,
        }),
        authorization: req.headers.get("authorization"),
        accept: req.headers.get("accept"),
        contentType: req.headers.get("content-type"),
        headers: [...req.headers.keys()].toSorted(),
        fields: Object.keys(body).toSorted(),
        roles: messages.map((m) => String(m.role)),
        systemText: messages
          .filter((m) => m.role === "system" || m.role === "developer")
          .map(text)
          .join("\n"),
        lastUserText,
        tools: body.tools?.length ?? 0,
        maxTokens: body.max_tokens,
      });
      // Recorded first, so a refused or redirected request still shows what it asked for.
      const response = inspect?.(messages, body.tools ?? [], body.tool_choice);
      const { promise: released } = held ?? {};
      // A held answer waits, with nothing sent, until it is released or the fixture stops. So does
      // a refusal, or what the test does meanwhile would race with what follows it.
      if (response || redirectTo || failure) await released;
      if (response) return response;
      if (redirectTo) return Response.redirect(redirectTo, 307);
      if (failure) return new Response(failure.body, { status: failure.status });
      started.shift()?.();
      await released;
      const answer = answerWith?.(lastUserText) ?? `Echo: ${lastUserText}`;
      const { usage, finishReason, toolCall, toolCallId = "call_fixture" } = ending;
      const call = toolCall && {
        tool_calls: [toolCall].flat().map((name, index) => ({
          index,
          id: index ? `${toolCallId}_${index}` : toolCallId,
          type: "function",
          function: { name, arguments: ending.toolArguments ?? "{}" },
        })),
      };
      const served = body.model?.match(
        /^accounts\/fireworks\/(?:routers|models)\/(deepseek-v4p1-flash-(?:1017|1214)|glm-5p3-flash)(?:-ultrafast)?$/u,
      );
      const chunk = (delta: Record<string, unknown>, reason: string | null) => ({
        id: "chatcmpl-fixture",
        object: "chat.completion.chunk",
        created: 0,
        model: served ? "accounts/fireworks/models/" + served[1] : "fixture",
        choices: [{ index: 0, delta, finish_reason: reason }],
      });
      const chunks = [
        ...(answer.match(/.{1,6}/gs) ?? []).map((content) => chunk({ content }, null)),
        ...(call ? [chunk(call, null)] : []),
        chunk({}, finishReason ?? (call ? "tool_calls" : "stop")),
        ...(usage === false
          ? []
          : [
              {
                ...chunk({}, null),
                choices: [],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              },
            ]),
      ];
      const pausing = pause.next();
      let done = false;
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for (const event of chunks) {
              if ("choices" in event && event.choices[0]?.finish_reason) await pausing?.();
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            }
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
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
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    /** Responses streamed through `[DONE]`. */
    get completed() {
      return completed;
    },
    /** Requests to any other path or method. */
    get stray() {
      return stray;
    },
    /** Responses the client closed before `[DONE]`. */
    get cancelled() {
      return cancelled;
    },
    inspect(handler: Inspect) {
      inspect = handler;
    },
    redirect(url: string) {
      redirectTo = url;
    },
    answer(answer: (lastUserText: string) => string | undefined) {
      answerWith = answer;
    },
    fail(status: number, body: string) {
      failure = { status, body };
    },
    end(next: CompletionsEnding) {
      ending = next;
    },
    ...pause.controls,
    /** Holds every answer, unsent, until the returned function runs or the fixture stops. */
    hold() {
      held ??= Promise.withResolvers<void>();
      return () => {
        held?.resolve();
        held = undefined;
      };
    },
    /** Resolves when a request arrives; each request resolves one waiter, in order. */
    nextRequest: () => new Promise<void>((resolve) => started.push(resolve)),
    stop: () => {
      held?.resolve();
      held = undefined;
      return server.stop(true);
    },
  };
}

/** A disposable, private Ollama Cloud key file in a fresh temp directory. */
export async function fixtureOllamaCredentials(key = "fixture-ollama-key"): Promise<string> {
  const dir = await freshTestDirectory("overseer-ollama-");
  const path = join(dir, "ollama.json");
  await writeFile(path, JSON.stringify({ "ollama-cloud": { type: "api_key", key } }), {
    mode: 0o600,
  });
  await chmod(path, 0o600);
  return path;
}
