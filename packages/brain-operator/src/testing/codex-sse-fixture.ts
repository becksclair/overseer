/**
 * Loopback stand-in for ChatGPT's Codex Responses endpoint, SSE only. Each request is answered
 * with `Echo: <last user text>` streamed in small deltas (`(no reply)` gets an empty answer).
 * Exported as `@overseer/brain-operator/testing` for tests only; the daemon never imports it.
 */
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Item = Record<string, unknown>;

export type FixtureRequest = {
  lastUserText: string;
  inputItems: number;
  userTexts: string[];
  /** Pi's per-session key, as sent on the wire. */
  promptCacheKey: string | undefined;
};

export function startCodexSseFixture() {
  const requests: FixtureRequest[] = [];
  let delayMs = 0;
  let responses = 0;
  let cancelled = 0;
  let redirectTo: string | undefined;
  let failure: { status: number; body: string } | undefined;
  const started: Array<() => void> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      // Test-only progress probe, so a compiled client can wait for its request to land.
      if (new URL(req.url).pathname === "/backend-api/__state") {
        return Response.json({ requests: requests.length, cancelled });
      }
      if (new URL(req.url).pathname !== "/backend-api/codex/responses" || req.method !== "POST") {
        return new Response("not found", { status: 404 });
      }
      if (redirectTo) return Response.redirect(redirectTo, 307);
      if (failure) return new Response(failure.body, { status: failure.status });
      const raw = new Uint8Array(await req.arrayBuffer());
      const body = JSON.parse(
        new TextDecoder().decode(
          req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw,
        ),
      ) as { input?: Item[]; prompt_cache_key?: string };
      const input = body.input ?? [];
      const lastUserText = lastUser(input);
      requests.push({
        lastUserText,
        inputItems: input.length,
        userTexts: input.filter((i) => i.role === "user").map((i) => lastUser([i])),
        promptCacheKey: body.prompt_cache_key,
      });
      started.shift()?.();
      // "(no reply)" ends the response without any output text.
      const reply = lastUserText === "(no reply)" ? "" : `Echo: ${lastUserText}`;
      const events = script(`${++responses}`, reply);
      const pace = delayMs;
      let sent = 0;
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for (const event of events) {
              sent++;
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              if (pace) await Bun.sleep(pace);
            }
            controller.close();
          } catch {
            // The client went away (abort); nothing left to send.
          }
        },
        cancel() {
          // A client may drop the connection after the final event; only earlier is a cancel.
          if (sent < events.length) cancelled++;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/backend-api`,
    requests,
    /** Responses the client closed before their final event. */
    get cancelled() {
      return cancelled;
    },
    /** Answers every request with a 307 to `url`. */
    redirect(url: string) {
      redirectTo = url;
    },
    /** Answers every request with `status` and `body`, as a provider error would. */
    fail(status: number, body: string) {
      failure = { status, body };
    },
    /** Milliseconds between streamed events. */
    pace(ms: number) {
      delayMs = ms;
    },
    /** Resolves when a request arrives; each request resolves one waiter, in order. */
    nextRequest: () => new Promise<void>((resolve) => started.push(resolve)),
    stop: () => server.stop(true),
  };
}

function lastUser(input: Item[]): string {
  const user = input.findLast((item) => item.role === "user");
  const content = user?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const first = content.find((c: Item) => typeof c.text === "string") as Item | undefined;
  return String(first?.text ?? "");
}

function script(id: string, text: string): Item[] {
  return [
    { type: "response.created", response: { id: `resp_${id}` } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: `msg_${id}`, role: "assistant", content: [] },
    },
    ...(text.match(/.{1,6}/gs) ?? []).map((delta) => ({
      type: "response.output_text.delta",
      output_index: 0,
      delta,
    })),
    {
      type: "response.output_item.done",
      output_index: 0,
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
export function fakeCodexToken(): string {
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture" } }),
    "fixture",
  ].join(".");
}

/** A temp owner-only credential file, optionally holding a valid fake codex credential. */
export async function fixtureCredentials(withCredential = true): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "brain-operator-")), "credentials.json");
  const credentials = withCredential
    ? {
        "openai-codex": {
          type: "oauth",
          access: fakeCodexToken(),
          refresh: "fixture-refresh",
          expires: Date.now() + 3_600_000,
        },
      }
    : {};
  await writeFile(path, JSON.stringify(credentials), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
