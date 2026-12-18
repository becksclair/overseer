import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { obsidianFindNotesToolName, obsidianReadNoteToolName } from "./obsidian-read.ts";

const query = "orchard visit";
const notePath = "Plans/October.md";
const noteText = "The orchard visit is on October 12. <private-fixture-marker>";
const token = "fixture-control-token";
const readerLoading = "The fixture reader is loading.";

type Item = { type: string; name?: string; output?: unknown; tools?: { name: string }[] };
type ModelRequest = { tools?: { name: string }[]; input: Item[] };

function allToolNames({ tools, input }: ModelRequest) {
  return [...(tools ?? []), ...input.flatMap((item) => item.tools ?? [])].map(({ name }) => name);
}

function obsidianTools(request: ModelRequest) {
  return allToolNames(request)
    .filter((name) => name.startsWith("obsidian_"))
    .toSorted();
}

function toolOutput(request: ModelRequest): string {
  const output = request.input.findLast((item) => item.type === "function_call_output")?.output;
  return Array.isArray(output) ? output.map((part) => part.text).join("") : String(output);
}

function obsidianOutput(request: ModelRequest, initial: ModelRequest) {
  const text = toolOutput(request);
  const fence = /^<(untrusted_data_[a-f0-9]{32}) source="obsidian">(.*)<\/\1>$/su.exec(text);
  if (!fence) throw new Error(`Unexpected Obsidian fixture response: ${text}`);
  const [, tag, payload] = fence;
  expect(JSON.stringify(initial)).toContain(tag!);
  expect(payload).not.toContain("<");
  return JSON.parse(payload!);
}

function modelReply(
  index: number | string,
  call?: { name: string; args: object },
  output = "The orchard visit is on October 12.",
) {
  const id = `fixture-${index}`;
  const item = call
    ? { type: "function_call", id, call_id: id, name: call.name }
    : { type: "message", id, role: "assistant", content: [] };
  const result = call
    ? { ...item, arguments: JSON.stringify(call.args) }
    : { ...item, content: [{ type: "output_text", text: output }] };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    call
      ? {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: JSON.stringify(call.args),
        }
      : { type: "response.output_text.delta", output_index: 0, delta: output },
    { type: "response.output_item.done", output_index: 0, item: result },
    {
      type: "response.completed",
      response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
    },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function waitForListener(stdout: ReadableStream<Uint8Array>, port: number) {
  const listenerLine = `overseerd listening on 127.0.0.1:${port}\n`;
  const reader = stdout.getReader();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error("Fixture daemon did not start")), 5_000);
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes(listenerLine)) {
      const { done, value } = await Promise.race([reader.read(), deadline.promise]);
      if (done) throw new Error("Fixture daemon exited before announcing its listener");
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

test.each(["exact-only", "invalid-discovery", "discovery"] as const)(
  "a fresh daemon offers the expected Obsidian tools with %s startup",
  async (configuration) => {
    const discovery = configuration === "discovery";
    const home = await mkdtemp(join(tmpdir(), "overseerd-discovery-"));
    const credentials = await fixtureCredentials();
    const root = join(home, "vault");
    const completion = Promise.withResolvers<string>();
    const requests: ModelRequest[] = [];
    let t3Requests = 0;
    let warmupRequests = 0;
    const model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/backend-api/codex/responses") {
          t3Requests++;
          return new Response(null, { status: 404 });
        }
        const bytes = new Uint8Array(await request.arrayBuffer());
        const body = JSON.parse(
          new TextDecoder().decode(
            request.headers.get("content-encoding") === "zstd"
              ? Bun.zstdDecompressSync(bytes)
              : bytes,
          ),
        ) as ModelRequest;
        // The socket and listening log can precede the optional root check, and Obsidian tools
        // are deferred behind tool_search until discovered. Search once per dispatch before
        // checking whether the vault finished loading.
        if (requests.length === 0 && !obsidianTools(body).includes(obsidianReadNoteToolName)) {
          const searchedThisDispatch = body.input.some(
            (item) => item.type === "function_call" && item.name === "tool_search",
          );
          if (allToolNames(body).includes("tool_search") && !searchedThisDispatch) {
            return modelReply(`search-${++warmupRequests}`, {
              name: "tool_search",
              args: { query: "obsidian notes", limit: 5 },
            });
          }
          return modelReply(`warmup-${++warmupRequests}`, undefined, readerLoading);
        }
        const index = requests.push(body) - 1;
        if (index === 0) {
          return modelReply(
            index,
            discovery
              ? { name: obsidianFindNotesToolName, args: { query: 123 } }
              : { name: obsidianReadNoteToolName, args: { path: notePath } },
          );
        }
        if (index === 1 && discovery)
          return modelReply(index, { name: obsidianFindNotesToolName, args: { query: true } });
        if (index === 2 && discovery)
          return modelReply(index, { name: obsidianFindNotesToolName, args: { query } });
        if (index === 3 && discovery) {
          const result = obsidianOutput(body, requests[0]!);
          return modelReply(index, {
            name: obsidianReadNoteToolName,
            args: { path: result.paths[0] },
          });
        }
        return modelReply(index);
      },
    });
    let child: Bun.Subprocess | undefined;
    let socket: WebSocket | undefined;
    try {
      await mkdir(join(root, "Plans"), { recursive: true });
      await writeFile(join(root, notePath), noteText);
      await writeFile(join(root, "Decoy.md"), query);
      await writeFile(join(root, ".hidden.md"), query);
      await writeFile(join(home, "Outside.md"), query);
      await symlink(join(home, "Outside.md"), join(root, "Linked.md"));
      const reservation = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(),
      });
      const port = reservation.port!;
      await reservation.stop(true);
      const daemon = Bun.spawn(
        [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts")],
        {
          cwd: home,
          env: {
            HOME: home,
            OPENAI_API_KEY: "offline-fixture-placeholder",
            // The daemon may judge a final reply. Route non-loopback HTTP/S to a closed local port.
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
            OVERSEER_OBSIDIAN_VAULT_ROOT: root,
            ...(discovery && {
              OVERSEER_OBSIDIAN_DISCOVERY_PATHS: JSON.stringify(["Linked.md", notePath]),
            }),
            ...(configuration === "invalid-discovery" && {
              OVERSEER_OBSIDIAN_DISCOVERY_PATHS: '["private-fixture-error"',
            }),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      child = daemon;
      const stderr = new Response(daemon.stderr).text();
      await waitForListener(daemon.stdout, port);
      const Socket = WebSocket as unknown as new (
        url: string,
        options: Bun.WebSocketOptions,
      ) => WebSocket;
      const connection = new Socket(`ws://127.0.0.1:${port}/v1/control`, {
        headers: { authorization: `Bearer ${token}` },
      });
      socket = connection;
      const sessionId = "fixture-desktop";
      let connectionEpoch: number;
      let dispatches = 0;
      const submit = () => {
        if (connection.readyState !== WebSocket.OPEN) return;
        const id = `fixture-${++dispatches}`;
        connection.send(
          JSON.stringify({
            protocolVersion: 1,
            sessionId,
            provider: "openai",
            connectionEpoch,
            eventId: `event-${id}`,
            commandId: `command-${id}`,
            taskId: `task-${id}`,
            type: "TaskSteer",
            source: "desktop",
            ingestionPolicy: "eligible",
            createdAt: new Date().toISOString(),
            payload: { instruction: discovery ? "When is the orchard visit?" : `Read ${notePath}` },
          }),
        );
      };
      connection.addEventListener("open", () =>
        connection.send(
          JSON.stringify({
            type: "start",
            sessionId,
            provider: "openai",
            owner: "desktop",
          }),
        ),
      );
      connection.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.type === "session") {
          connectionEpoch = message.connectionEpoch;
          submit();
        }
        if (message.type === "error") completion.reject(new Error(JSON.stringify(message.error)));
        if (message.type === "event") {
          if (message.event.type === "TaskCompleted") {
            const summary = message.event.payload.summary;
            if (summary === readerLoading) setTimeout(submit, 50).unref?.();
            else completion.resolve(summary);
          }
          if (message.event.type === "TaskFailed")
            completion.reject(new Error("Fixture task failed"));
        }
      });
      const reply = await Promise.race([
        completion.promise,
        Bun.sleep(7_000).then(() => undefined),
      ]);
      expect(reply).toContain("October 12");
      expect(t3Requests).toBe(0);
      expect(requests).toHaveLength(discovery ? 5 : 2);
      expect(obsidianTools(requests[0]!)).toEqual(
        discovery
          ? [obsidianFindNotesToolName, obsidianReadNoteToolName]
          : [obsidianReadNoteToolName],
      );
      if (discovery) {
        // A scan started by either bad value would consume this dispatch's only attempt.
        expect(requests.slice(1, 3).map(toolOutput)).toEqual([
          "The tool failed",
          "The tool failed",
        ]);
        expect(obsidianOutput(requests[3]!, requests[0]!)).toEqual({
          coverage: "configured-paths",
          paths: [notePath],
          incomplete: true,
        });
      }
      expect(obsidianOutput(requests.at(-1)!, requests[0]!)).toEqual({
        path: notePath,
        text: noteText,
      });
      socket.close();
      daemon.kill("SIGTERM");
      expect(await daemon.exited).toBe(0);
      const logs = await stderr;
      expect(logs.includes("Obsidian note discovery has invalid configuration")).toBe(
        configuration === "invalid-discovery",
      );
      expect(logs).not.toContain("private-fixture-error");
      expect(logs).not.toContain("private-fixture-marker");
    } finally {
      socket?.close();
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child?.exited;
      await model.stop(true);
      await rm(home, { recursive: true, force: true });
      await rm(dirname(credentials), { recursive: true, force: true });
    }
  },
  15_000,
);
