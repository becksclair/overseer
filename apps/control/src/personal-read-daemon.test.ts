import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { fastmailReadToolName } from "./fastmail-read.ts";

const token = "fixture-control-token";
const fastmailToken = "fmu1-synthetic-daemon-token";
const variable = "OVERSEER_FASTMAIL_READ_CONFIG";

type ModelRequest = { tools?: { name: string }[]; input: { tools?: { name: string }[] }[] };

function toolNames({ tools, input }: ModelRequest) {
  return [...(tools ?? []), ...input.flatMap((item) => item.tools ?? [])].map(({ name }) => name);
}

function modelReply(text: string) {
  const id = "fixture-reply";
  const item = { type: "message", id, role: "assistant", content: [] };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, content: [{ type: "output_text", text }] },
    },
    {
      type: "response.completed",
      response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
    },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Reads stdout until `line`, then keeps draining it so daemon logging cannot fill the pipe. */
async function readUntil(stdout: ReadableStream<Uint8Array>, line: string) {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  const next = async () => {
    const { done, value } = await reader.read();
    if (!done) output += decoder.decode(value, { stream: true });
    return !done;
  };
  while (!output.includes(line)) {
    if (!(await next())) return { output, found: false, rest: Promise.resolve(output) };
  }
  const rest = (async () => {
    while (await next());
    return output;
  })();
  return { output, found: true, rest };
}

test.each(["configured", "unset", "unsafe"] as const)(
  "a fresh daemon with %s Fastmail read startup",
  async (configuration) => {
    const home = await mkdtemp(join(tmpdir(), "overseerd-personal-read-"));
    const credentials = await fixtureCredentials();
    const configPath = join(home, "fastmail.json");
    await writeFile(
      configPath,
      JSON.stringify({
        accountId: "fixture-account",
        mailboxId: "fixture-mailbox",
        apiUrl: "https://api.fastmail.com/jmap/api/",
        token: fastmailToken,
      }),
      { mode: configuration === "unsafe" ? 0o644 : 0o600 },
    );
    const requests: ModelRequest[] = [];
    const model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/backend-api/codex/responses")
          return new Response(null, { status: 404 });
        const bytes = new Uint8Array(await request.arrayBuffer());
        const body = new TextDecoder().decode(
          request.headers.get("content-encoding") === "zstd"
            ? Bun.zstdDecompressSync(bytes)
            : bytes,
        );
        requests.push(JSON.parse(body));
        return modelReply("Synthetic answer.");
      },
    });
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = reservation.port!;
    await reservation.stop(true);
    const daemon = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts")],
      {
        cwd: home,
        env: {
          HOME: home,
          OPENAI_API_KEY: "offline-fixture-placeholder",
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "127.0.0.1",
          OVERSEER_BACKGROUND_CHECKS: "0",
          OVERSEER_DATABASE: join(home, "test.sqlite"),
          OVERSEER_PORT: String(port),
          OVERSEER_CONTROL_TOKEN: token,
          OVERSEER_T3_ORIGIN: model.url.origin,
          OVERSEER_T3_CREDENTIAL: join(home, "absent-t3.json"),
          OVERSEER_OPERATOR_DRIVER: "brain",
          OVERSEER_BRAIN_CREDENTIALS: credentials,
          OVERSEER_BRAIN_BASE_URL: `${model.url.origin}/backend-api`,
          ...(configuration !== "unset" && { [variable]: configPath }),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let socket: WebSocket | undefined;
    try {
      const stderr = new Response(daemon.stderr).text();
      const started = await readUntil(daemon.stdout, `overseerd listening on 127.0.0.1:${port}\n`);
      if (configuration === "unsafe") {
        expect(started.found).toBe(false);
        expect(await daemon.exited).not.toBe(0);
        const diagnostics = started.output + (await stderr);
        expect(diagnostics).toContain(variable);
        expect(diagnostics).not.toContain(fastmailToken);
        expect(diagnostics).not.toContain("fixture-mailbox");
        expect(requests).toEqual([]);
        return;
      }
      expect(started.found).toBe(true);
      expect(started.output.includes("selected Fastmail mailbox")).toBe(
        configuration === "configured",
      );
      expect(started.output).not.toContain(fastmailToken);

      const completion = Promise.withResolvers<void>();
      const Socket = WebSocket as unknown as new (
        url: string,
        options: Bun.WebSocketOptions,
      ) => WebSocket;
      const connection = new Socket(`ws://127.0.0.1:${port}/v1/control`, {
        headers: { authorization: `Bearer ${token}` },
      });
      socket = connection;
      const sessionId = "fixture-desktop";
      connection.addEventListener("open", () =>
        connection.send(
          JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }),
        ),
      );
      connection.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.type === "session")
          connection.send(
            JSON.stringify({
              protocolVersion: 1,
              sessionId,
              provider: "openai",
              connectionEpoch: message.connectionEpoch,
              eventId: "event-fixture",
              commandId: "command-fixture",
              taskId: "task-fixture",
              type: "TaskSteer",
              source: "desktop",
              ingestionPolicy: "eligible",
              createdAt: new Date().toISOString(),
              payload: { instruction: "Is there mail about the synthetic order?" },
            }),
          );
        if (message.type === "error") completion.reject(new Error(JSON.stringify(message.error)));
        if (message.type === "event" && message.event.type === "TaskCompleted")
          completion.resolve();
        if (message.type === "event" && message.event.type === "TaskFailed")
          completion.reject(new Error("Fixture task failed"));
      });
      await Promise.race([
        completion.promise,
        Bun.sleep(7_000).then(() => {
          throw new Error("Fixture task did not complete");
        }),
      ]);
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        expect(toolNames(request).includes(fastmailReadToolName)).toBe(
          configuration === "configured",
        );
        expect(JSON.stringify(request)).not.toContain(fastmailToken);
      }
      daemon.kill();
      await daemon.exited;
      expect(await stderr).not.toContain(fastmailToken);
      expect(await started.rest).not.toContain(fastmailToken);
    } finally {
      socket?.close();
      daemon.kill();
      await daemon.exited;
      await model.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  },
  15_000,
);
