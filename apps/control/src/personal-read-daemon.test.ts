import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { CONTACT_LOOKUP_INSTRUCTION, DRIVE_LOOKUP_INSTRUCTION } from "@overseer/protocol";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { gmailLabelReadToolName } from "./gmail-label-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { googleContactsReadToolName } from "./google-contacts-read.ts";
import { googleDriveReadToolName } from "./google-drive-read.ts";

const token = "fixture-control-token";
const fastmail = {
  variable: "OVERSEER_FASTMAIL_READ_CONFIG",
  file: "fastmail.json",
  tool: fastmailReadToolName,
  disclosure: "selected Fastmail mailbox",
  config: {
    accountId: "fixture-account",
    mailboxId: "fixture-mailbox",
    apiUrl: "https://api.fastmail.com/jmap/api/",
    token: "fmu1-synthetic-daemon-token",
  },
};
const calendar = {
  variable: "OVERSEER_GOOGLE_CALENDAR_READ_CONFIG",
  file: "calendar.json",
  tool: googleCalendarReadToolName,
  disclosure: "selected Google calendar",
  config: {
    clientId: "fixture-client.apps.googleusercontent.com",
    clientSecret: "fixture-daemon-client-secret",
    refreshToken: "1//fixture-daemon-refresh-token",
    calendarId: "fixture-calendar@example.invalid",
  },
};
const gmail = {
  variable: "OVERSEER_GOOGLE_GMAIL_READ_CONFIG",
  file: "gmail.json",
  tool: gmailLabelReadToolName,
  disclosure: "selected Gmail label",
  config: {
    clientId: "fixture-client.apps.googleusercontent.com",
    clientSecret: "fixture-daemon-gmail-secret",
    refreshToken: "1//fixture-daemon-gmail-refresh",
    labelId: "Label_fixture",
  },
};
const prefix = "Fictitious Prefix";
const contacts = {
  variable: "OVERSEER_GOOGLE_CONTACTS_READ_CONFIG",
  file: "contacts.json",
  tool: googleContactsReadToolName,
  disclosure: "selected Google contact group",
  config: {
    clientId: "fixture-client.apps.googleusercontent.com",
    clientSecret: "fixture-contacts-secret",
    refreshToken: "1//fixture-contacts-refresh",
    groupResourceName: "contactGroups/fixtureGroup",
  },
};
const drive = {
  variable: "OVERSEER_GOOGLE_DRIVE_READ_CONFIG",
  file: "drive.json",
  tool: googleDriveReadToolName,
  disclosure: "selected Google Doc",
  config: {
    clientId: "fixture-client.apps.googleusercontent.com",
    clientSecret: "fixture-drive-secret",
    refreshToken: "1//fixture-drive-refresh",
    fileId: "fixture-drive-doc",
  },
};
const sources = [fastmail, calendar, gmail, contacts, drive];
const secrets = [
  fastmail.config.token,
  fastmail.config.mailboxId,
  calendar.config.clientSecret,
  calendar.config.refreshToken,
  calendar.config.calendarId,
  gmail.config.clientSecret,
  gmail.config.refreshToken,
  gmail.config.labelId,
  contacts.config.clientSecret,
  contacts.config.refreshToken,
  contacts.config.groupResourceName,
  drive.config.clientSecret,
  drive.config.refreshToken,
  drive.config.fileId,
  prefix,
];

type ModelRequest = {
  tools?: { name: string }[];
  input: { type?: string; name?: string; tools?: { name: string }[] }[];
};

function toolNames({ tools, input }: ModelRequest) {
  return [...(tools ?? []), ...input.flatMap((item) => item.tools ?? [])].map(({ name }) => name);
}

function modelReply(text: string, call?: { name: string; args: object }) {
  const id = call ? `fixture-call-${call.name}` : "fixture-reply";
  const item = call
    ? { type: "function_call", id, call_id: id, name: call.name }
    : { type: "message", id, role: "assistant", content: [] };
  const result = call
    ? { ...item, arguments: JSON.stringify(call.args) }
    : { ...item, content: [{ type: "output_text", text }] };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    call
      ? {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: JSON.stringify(call.args),
        }
      : { type: "response.output_text.delta", output_index: 0, delta: text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: result,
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

test.each([
  "configured",
  "selected contact",
  "selected doc",
  "unset",
  "unsafe Fastmail",
  "unsafe Calendar",
  "unsafe Gmail",
  "unsafe Contacts",
  "unsafe Drive",
] as const)(
  "a fresh daemon with %s personal read startup",
  async (configuration) => {
    const contactSelected = configuration === "selected contact";
    const docSelected = configuration === "selected doc";
    const home = await mkdtemp(join(tmpdir(), "overseerd-personal-read-"));
    const credentials = await fixtureCredentials();
    const unsafeSource = {
      "unsafe Fastmail": fastmail,
      "unsafe Calendar": calendar,
      "unsafe Gmail": gmail,
      "unsafe Contacts": contacts,
      "unsafe Drive": drive,
    }[configuration as string];
    for (const source of sources) {
      const path = join(home, source.file);
      await writeFile(path, JSON.stringify(source.config), { mode: 0o600 });
      // Explicit, so the process umask cannot turn the unsafe fixture into a private one.
      await chmod(path, source === unsafeSource ? 0o644 : 0o600);
    }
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
        const parsed = JSON.parse(body) as ModelRequest;
        requests.push(parsed);
        const searchedAlready = parsed.input.some(
          (item) => item.type === "function_call" && item.name === "tool_search",
        );
        if (toolNames(parsed).includes("tool_search") && !searchedAlready) {
          return modelReply("Searching tools.", {
            name: "tool_search",
            args: { query: "fastmail gmail google calendar contacts drive email", limit: 10 },
          });
        }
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
          ...(configuration !== "unset" &&
            Object.fromEntries(
              sources.map((source) => [source.variable, join(home, source.file)]),
            )),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let socket: WebSocket | undefined;
    try {
      const stderr = new Response(daemon.stderr).text();
      const started = await readUntil(daemon.stdout, `overseerd listening on 127.0.0.1:${port}\n`);
      if (unsafeSource) {
        expect(started.found).toBe(false);
        expect(await daemon.exited).not.toBe(0);
        const diagnostics = started.output + (await stderr);
        expect(diagnostics).toContain(unsafeSource.variable);
        for (const secret of secrets) expect(diagnostics).not.toContain(secret);
        expect(requests).toEqual([]);
        return;
      }
      expect(started.found).toBe(true);
      for (const { disclosure } of sources)
        expect(started.output.includes(disclosure)).toBe(configuration !== "unset");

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
              ingestionPolicy: contactSelected || docSelected ? "exclude" : "eligible",
              createdAt: new Date().toISOString(),
              payload: contactSelected
                ? { instruction: CONTACT_LOOKUP_INSTRUCTION, contactNamePrefix: prefix }
                : docSelected
                  ? { instruction: DRIVE_LOOKUP_INSTRUCTION, driveLookup: true }
                  : { instruction: "Is there mail about the synthetic order?" },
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
      const finalRequest = requests.at(-1)!;
      for (const { tool } of sources)
        expect(toolNames(finalRequest).includes(tool)).toBe(
          tool === googleContactsReadToolName
            ? contactSelected
            : tool === googleDriveReadToolName
              ? docSelected
              : configuration !== "unset",
        );
      for (const request of requests) {
        for (const secret of secrets) expect(JSON.stringify(request)).not.toContain(secret);
      }
      daemon.kill();
      await daemon.exited;
      const output = (await stderr) + (await started.rest);
      for (const secret of secrets) expect(output).not.toContain(secret);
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
