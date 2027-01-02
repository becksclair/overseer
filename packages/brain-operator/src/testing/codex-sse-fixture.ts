/**
 * Loopback stand-in for ChatGPT's Codex Responses endpoint, SSE only. Each request is answered
 * with `Echo: <last user text>` streamed in small deltas (`(no reply)` gets an empty answer).
 * A user turn `call:<tool> <json arguments>` is answered with that function call instead, and the
 * request carrying its output with `Echo: <output>`.
 * Exported as `@overseer/brain-operator/testing` for tests only; the daemon never imports it.
 */
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { answerPause } from "./answer-pause.ts";
import { freshTestDirectory } from "./test-directory.ts";

type Item = Record<string, unknown>;

/** How a request is refused. With the status 200 it is accepted first and refused in its stream. */
export type Refusal = {
  status?: number;
  error?: Item;
  headers?: Record<string, string>;
  /** Refused there only after a part of the answer. */
  hasBegun?: true;
};

export type FixtureRequest = {
  lastUserText: string;
  /** The device context follows the user's own text in a separate block. */
  deviceContext: string;
  inputItems: number;
  userTexts: string[];
  /** Every text block of the last user message, in order. */
  userBlocks: string[];
  /** Pi's per-session key, as sent on the wire. */
  promptCacheKey: string | undefined;
  /** Tools the model may call at the end of the input: declared, and not announced as removed. */
  tools: string[];
  toolChoice?: string;
  /** Function call outputs in the input, oldest first. */
  toolOutputs: string[];
  /** Developer and system text in the input: the system prompt and any later declarations. */
  instructions: string[];
  /** The bearer token the request carried. */
  authorization: string | null;
  /** The model and reasoning effort the request asked for. */
  model: string | undefined;
  reasoningEffort: string | undefined;
  /** The processing tier the request asked for, if any. */
  serviceTier: string | undefined;
  /** Signed reasoning items replayed in the input, by their encrypted content, oldest first. */
  signedReasoning: string[];
  /** Each message in the input after the system prompt, as `role: text`. */
  dialogue: string[];
  /** Everything the request sent, apart from what the assistant said before. */
  unspoken: string;
};

export function startCodexSseFixture({ lookUp = false } = {}) {
  const backgroundDecisions: string[] = [];
  const requests: FixtureRequest[] = [];
  const firstCancellation = Promise.withResolvers<void>();
  const pause = answerPause();
  let responses = 0;
  let cancelled = 0;
  let completed = 0;
  let redirectTo: string | undefined;
  let failure:
    | { status: number; body: string; when?: (lastUserText: string) => boolean }
    | undefined;
  const refusals: Refusal[] = [];
  let held: string | undefined;
  let signed = false;
  let reported: Item | undefined;
  let charsPerToken: number | undefined;
  let answerWith: ((lastUserText: string) => string | undefined) | undefined;
  let toolAnswer: string | undefined;
  let nextStep: (() => string | { name: string; args: string }[]) | undefined;
  const toolCalls = new Map<string, { name: string; args: string }[]>();
  let nextCall: { name: string; args: string; started: (index: number) => void } | undefined;
  const started: Array<() => void> = [];
  const refreshes: Array<{ grantType: string | null; refreshToken: string | null }> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A paused answer waits as long as the test does.
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/decisions" && req.method === "POST") {
        const { questions, input } = (await req.json()) as {
          questions: { name: string }[];
          input: unknown;
        };
        if (questions.length !== 1 || questions[0]?.name !== "background")
          return new Response("Unexpected decision", { status: 400 });
        backgroundDecisions.push(JSON.stringify(input));
        const choice = lookUp ? "look_up" : "no";
        return Response.json({
          answers: [{ choice, confidence: 1, probabilities: [{ value: choice, probability: 1 }] }],
        });
      }
      // Test-only progress probe, so a compiled client can wait for its request to land.
      if (new URL(req.url).pathname === "/backend-api/__state") {
        return Response.json({ requests: requests.length, cancelled });
      }
      // The same client's handles on `pause` and `resume`.
      const control = /^\/backend-api\/__(pause|resume)$/.exec(new URL(req.url).pathname)?.[1];
      if (control) {
        pause.controls[control as "pause" | "resume"]();
        return new Response();
      }
      // Stand-in for the OAuth token endpoint; each refresh rotates to the same fixed token.
      if (new URL(req.url).pathname === "/oauth/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        refreshes.push({
          grantType: form.get("grant_type"),
          refreshToken: form.get("refresh_token"),
        });
        return Response.json({
          access_token: ROTATED_TOKEN,
          refresh_token: ROTATED_REFRESH,
          expires_in: 3600,
        });
      }
      if (new URL(req.url).pathname !== "/backend-api/codex/responses" || req.method !== "POST") {
        return new Response("not found", { status: 404 });
      }
      if (redirectTo) return Response.redirect(redirectTo, 307);
      const raw = new Uint8Array(await req.arrayBuffer());
      const body = JSON.parse(
        new TextDecoder().decode(
          req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw,
        ),
      ) as {
        input?: Item[];
        model?: string;
        prompt_cache_key?: string;
        service_tier?: string;
        reasoning?: { effort?: string };
        tools?: Item[];
        tool_choice?: string;
      };
      const input = body.input ?? [];
      const lastUserText = lastUser(input);
      const tools = offeredTools(body.tools ?? [], input);
      requests.push({
        lastUserText,
        deviceContext: lastUser(input, 1),
        inputItems: input.length,
        userTexts: input.filter((i) => i.role === "user").map((i) => lastUser([i])),
        userBlocks: userBlocks(input),
        promptCacheKey: body.prompt_cache_key,
        tools,
        ...(body.tool_choice && { toolChoice: body.tool_choice }),
        toolOutputs: input.filter((i) => i.type === "function_call_output").map(outputText),
        instructions: input
          .filter((i) => i.role === "developer" || i.role === "system")
          .map((i) => lastUser([{ ...i, role: "user" }])),
        authorization: req.headers.get("authorization"),
        model: body.model,
        serviceTier: body.service_tier,
        // Pi sends the chosen effort as a trailing configuration item; `reasoning` is its default.
        reasoningEffort:
          (
            input.findLast((i) => i.type === "configuration_update")?.reasoning as
              | { effort?: string }
              | undefined
          )?.effort ?? body.reasoning?.effort,
        signedReasoning: input
          .filter((i) => i.type === "reasoning" && typeof i.encrypted_content === "string")
          .map((i) => i.encrypted_content as string),
        dialogue: input.slice(1).flatMap((item) => {
          const text = item.role && lastUser([{ ...item, role: "user" }]);
          return text ? [`${item.role}: ${text}`] : [];
        }),
        unspoken: JSON.stringify(input.filter((i) => i.role !== "assistant")),
      });
      // Recorded first, so a request the provider refuses still shows what it asked for.
      if (failure && (failure.when?.(lastUserText) ?? true))
        return new Response(failure.body, { status: failure.status });
      const refusal = refusals.shift();
      if (refusal) return refuse(refusal);
      started.shift()?.();
      const id = `${++responses}`;
      // Pi ends the input with its reasoning settings; the turn is the item before them.
      const last = input.findLast((i) => i.type !== "configuration_update");
      const call = /^call:(\S+) (.*)$/s.exec(lastUserText);
      // A report from an earlier call can arrive after the next handover.
      const next =
        last?.role === "user" && nextCall && tools.includes(nextCall.name) ? nextCall : undefined;
      if (next) {
        nextCall = undefined;
        next.started(requests.length - 1);
      }
      const calls = next
        ? [next]
        : (toolCalls.get(lastUserText) ?? (call ? [{ name: call[1]!, args: call[2]! }] : []));
      // "(no reply)" ends the response without any output text.
      const step = nextStep?.();
      const events =
        step !== undefined
          ? typeof step === "string"
            ? script(id, step)
            : callScript(id, step)
          : last?.type === "function_call_output"
            ? script(id, toolAnswer ?? `Echo: ${outputText(last)}`)
            : calls.length && last?.role === "user"
              ? callScript(id, calls)
              : script(
                  id,
                  answerWith?.(lastUserText) ??
                    (lastUserText === "(no reply)" ? "" : `Echo: ${lastUserText}`),
                  signed,
                );
      const tokens = Math.ceil(JSON.stringify(input).length / (charsPerToken ?? 1));
      const pausing = pause.next();
      const end = events.findLastIndex((event) => event.type === "response.output_item.done");
      const hold = held === lastUserText;
      const disconnected = Promise.withResolvers<void>();
      let sent = 0;
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for (const event of events) {
              if (sent === end) await pausing?.();
              if (reported && event.type === "response.completed")
                Object.assign(event.response as Item, reported);
              if (charsPerToken && event.type === "response.completed")
                Object.assign(event.response as Item, {
                  usage: { input_tokens: tokens, output_tokens: 5, total_tokens: tokens + 5 },
                });
              sent++;
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              if (sent === events.length) completed++;
              // Bounded, so a client that never disconnects still gets its whole answer.
              if (hold && sent === 1) {
                const deadline = setTimeout(disconnected.resolve, GIVE_UP_MS);
                await disconnected.promise;
                clearTimeout(deadline);
              }
            }
            controller.close();
          } catch {
            // The client went away (abort); nothing left to send.
          }
        },
        cancel() {
          // A client may drop the connection after the final event; only earlier is a cancel.
          if (sent < events.length) {
            cancelled++;
            firstCancellation.resolve();
          }
          disconnected.resolve();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/backend-api`,
    /** Loopback OAuth token endpoint, answering every refresh with `ROTATED_TOKEN`. */
    tokenUrl: `http://127.0.0.1:${server.port}/oauth/token`,
    requests,
    backgroundDecisions,
    /** Refresh requests the token endpoint received, oldest first. */
    refreshes,
    /** Resolves on the first disconnect before a response's final event. */
    firstCancellation: firstCancellation.promise,
    /** Responses the client closed before their final event. */
    get cancelled() {
      return cancelled;
    },
    /** Answers a user turn of exactly this text with a call whose arguments are sent as they are. */
    callRaw(prompt: string, name: string, args: string) {
      toolCalls.set(prompt, [{ name, args }]);
    },
    /** Responses streamed through their final event. */
    get completed() {
      return completed;
    },
    /** Answers every request with a 307 to `url`. */
    redirect(url: string) {
      redirectTo = url;
    },
    /** Answers a user turn with the text `answer` returns for it; undefined keeps the echo. */
    answer(answer: (lastUserText: string) => string | undefined) {
      answerWith = answer;
    },
    /** Answers a request that carries a tool's output with this text instead of the output. */
    answerTools(text: string) {
      toolAnswer = text;
    },
    /** Answers every request with what `step` returns, whatever the request asked. */
    script(step: () => string | { name: string; args: string }[]) {
      nextStep = step;
    },
    /** Calls the tool on the next user turn that offers it and returns that request's index. */
    callNext(name: string, args: Record<string, unknown> = {}) {
      const { promise, resolve } = Promise.withResolvers<number>();
      nextCall = { name, args: JSON.stringify(args), started: resolve };
      return promise;
    },
    /** Request a tool for an exact, application-defined prompt without changing the recorded input. */
    callToolFor(prompt: string, name: string, args: Record<string, unknown> = {}) {
      toolCalls.set(prompt, [{ name, args: JSON.stringify(args) }]);
    },
    callToolsFor(prompt: string, calls: { name: string; args: Record<string, unknown> }[]) {
      toolCalls.set(
        prompt,
        calls.map(({ name, args }) => ({ name, args: JSON.stringify(args) })),
      );
    },
    /** Answers requests with `status` and `body`, as a provider error would: all, or those `when` picks. */
    fail(status: number, body: string, when?: (lastUserText: string) => boolean) {
      failure = { status, body, ...(when && { when }) };
    },
    /** Refuses as many of the next requests, each in its own way, and answers those after them. */
    refuseNext(...next: Refusal[]) {
      refusals.push(...next);
    },
    /**
     * Streams the first event of the answer to `text`, then holds the rest until the client
     * disconnects, so an abort always lands before the final event.
     */
    holdUntilDisconnect(text: string) {
      held = text;
    },
    /** Leads each answer with a signed reasoning item, `signed-<response number>`. */
    sign() {
      signed = true;
    },
    /** Names a processing tier in each answer, and more if given, whatever the request asked for. */
    reportTier(tier: string, effort?: string, model?: string) {
      reported = {
        service_tier: tier,
        ...(effort && { reasoning: { effort } }),
        ...(model && { model }),
      };
    },
    /** Reports as many tokens as a request is long, instead of hardly any. */
    countTokens(perToken = 4) {
      charsPerToken = perToken;
    },
    ...pause.controls,
    /** Resolves when a request arrives; each request resolves one waiter, in order. */
    nextRequest: () => new Promise<void>((resolve) => started.push(resolve)),
    stop: () => server.stop(true),
  };
}

function refuse({ status = 200, error = {}, headers = {}, hasBegun }: Refusal): Response {
  if (status !== 200) return Response.json({ error }, { status, headers });
  const events = [
    { type: "response.created", response: { id: "resp_refused" } },
    { type: "response.in_progress", response: { id: "resp_refused" } },
    // An answer up to the end of its text, and not the end of its message or of itself.
    ...(hasBegun ? script("refused", "It is").slice(1, -2) : []),
    { type: "response.failed", response: { id: "resp_refused", status: "failed", error } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { ...headers, "content-type": "text/event-stream" },
  });
}

function userBlocks(input: Item[]): string[] {
  const content = input.findLast((item) => item.role === "user")?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((c: Item) => (typeof c.text === "string" ? [c.text] : []));
}

function lastUser(input: Item[], block = 0): string {
  const user = input.findLast((item) => item.role === "user");
  const content = user?.content;
  if (typeof content === "string") return block === 0 ? content : "";
  if (!Array.isArray(content)) return "";
  const part: Item | undefined = content.filter((c: Item) => typeof c.text === "string")[block];
  return String(part?.text ?? "");
}

function offeredTools(top: Item[], input: Item[]): string[] {
  const offered = new Set(top.map((t) => String(t.name)));
  for (const item of input) {
    if (item.type === "additional_tools" && Array.isArray(item.tools)) {
      for (const tool of item.tools as Item[]) offered.add(String(tool.name));
    } else if (typeof item.content === "string" && item.content.includes("no longer available")) {
      for (const [, name] of item.content.matchAll(/^- (\S+)$/gm)) offered.delete(name!);
    } else if (typeof item.content === "string" && item.content.includes("are available again")) {
      for (const [, name] of item.content.matchAll(/^- (\S+)$/gm)) offered.add(name!);
    }
  }
  return [...offered];
}

function outputText(item: Item): string {
  const output = item.output;
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  return output.map((c: Item) => (typeof c.text === "string" ? c.text : "")).join("");
}

function callScript(id: string, calls: { name: string; args: string }[]): Item[] {
  return [
    { type: "response.created", response: { id: `resp_${id}` } },
    ...calls.flatMap(({ name, args }, output_index) => {
      const suffix = output_index ? `${id}_${output_index}` : id;
      const item = { type: "function_call", id: `fc_${suffix}`, call_id: `call_${suffix}`, name };
      return [
        { type: "response.output_item.added", output_index, item: { ...item, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index, delta: args },
        { type: "response.function_call_arguments.done", output_index, arguments: args },
        { type: "response.output_item.done", output_index, item: { ...item, arguments: args } },
      ];
    }),
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
}

function script(id: string, text: string, signed = false): Item[] {
  const reasoning = { type: "reasoning", id: `rs_${id}`, summary: [] };
  // The answer follows the signed reasoning item when there is one.
  const at = signed ? 1 : 0;
  return [
    { type: "response.created", response: { id: `resp_${id}` } },
    ...(signed
      ? [
          { type: "response.output_item.added", output_index: 0, item: reasoning },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { ...reasoning, encrypted_content: `signed-${id}` },
          },
        ]
      : []),
    {
      type: "response.output_item.added",
      output_index: at,
      item: { type: "message", id: `msg_${id}`, role: "assistant", content: [] },
    },
    ...(text.match(/.{1,6}/gs) ?? []).map((delta) => ({
      type: "response.output_text.delta",
      output_index: at,
      delta,
    })),
    {
      type: "response.output_item.done",
      output_index: at,
      item: {
        type: "message",
        id: `msg_${id}`,
        role: "assistant",
        content: text ? [{ type: "output_text", text }] : [],
      },
    },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ];
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A JWT-shaped token carrying a fake ChatGPT account id; Pi reads the claim, nobody verifies it. */
export function fakeCodexToken(signature = "fixture"): string {
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture" } }),
    signature,
  ].join(".");
}

/** The access and refresh tokens the fixture's token endpoint hands out. */
export const ROTATED_TOKEN = fakeCodexToken("rotated");
export const ROTATED_REFRESH = "fixture-refresh-rotated";

/** A synthetic grant for a temporary Overseer credential store. */
export function fakeCodexCredentials(expired = false) {
  return {
    "openai-codex": {
      type: "oauth",
      access: fakeCodexToken(),
      refresh: "fixture-refresh",
      expires: Date.now() + (expired ? -60_000 : 3_600_000),
    },
  };
}

/**
 * A temp owner-only credential file, optionally holding a fake codex credential that is valid
 * for an hour, or already expired with `expired`.
 */
export async function fixtureCredentials(
  withCredential = true,
  { expired = false } = {},
): Promise<string> {
  const path = join(await freshTestDirectory("brain-operator-"), "credentials.json");
  const credentials = withCredential ? fakeCodexCredentials(expired) : {};
  await writeFile(path, JSON.stringify(credentials), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
