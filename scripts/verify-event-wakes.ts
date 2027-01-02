#!/usr/bin/env bun
/**
 * Runs the daemon as it is started for real, in an empty home of its own, and has connected apps
 * wake her: installed plugins, `events/subscribe`, signed webhooks over HTTP, her turn, a worker that
 * reads and answers with the app's tools, a killed daemon and repeated deliveries. Her model is a
 * script on loopback, so nothing is paid for and nothing leaves this computer.
 *
 *   bun scripts/verify-event-wakes.ts [--daemon <built overseerd>]
 *
 * With `--mcp` it connects another app that may send webhooks to loopback. It subscribes, says that
 * it is ready, waits for the app to send an event, and has a worker run `--code` with that app's
 * tools, in the namespace `app`. EVENT_WAKES_AUTHORIZATION is the Authorization header for the app.
 *
 *   bun scripts/verify-event-wakes.ts --mcp http://127.0.0.1:4100/mcp --event inbox \
 *     --arguments '{"agent":"kate"}' --code 'return await tools.app.read({ limit: 5 });'
 */
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CHAT_BURST } from "../apps/control/src/event-wakes.ts";
import { OWNER_LOOKUPS } from "../apps/control/src/brain-tool-search.ts";
import { signStandardWebhook } from "../apps/control/src/standard-webhooks.ts";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { freePort, until } from "../packages/test-support/src/index.ts";
import { createChatProjection } from "../packages/ui/src/chat-events.ts";
import { readable } from "../packages/ui/src/chat/model.ts";
import { operatorHealth, publishedToken } from "./smoke-offline-startup.ts";

const LETTER = `Dear Kate, ${"the ferns need care. ".repeat(4_700)}Did you water them?`;
const PAGE = 8_000;
const REPLY = "Kit asked about the ferns, and I answered.";

type Json = Record<string, unknown>;
type Subscription = { id: string; url: string; secret: string; name: string };

const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const tool = (name: string, properties: Json, readOnlyHint = true) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties },
  annotations: { readOnlyHint },
});

/** An app with a mailbox, whose events only say that there is mail, and a WhatsApp with one friend. */
function standInApps() {
  const answered: string[] = [];
  const read: number[] = [];
  const subscriptions: Subscription[] = [];
  const messages: { id: string; time: string }[] = [];
  const apps = {
    app: {
      tools: [
        tool("read_mail", { offset: { type: "number" } }),
        tool("answer_mail", { text: { type: "string" } }, false),
      ],
      events: ["inbox"],
      call(name: string, args: Json) {
        if (name === "answer_mail") {
          answered.push(String(args.text));
          return text("Sent");
        }
        const offset = Number(args.offset ?? 0);
        const next = offset + PAGE;
        read.push(offset);
        return text(
          JSON.stringify({
            text: LETTER.slice(offset, next),
            ...(next < LETTER.length && { nextOffset: next }),
          }),
        );
      },
    },
    whatsapp: {
      tools: ["search_messages", "get_unread_messages", "list_chats"].map((name) => tool(name, {})),
      events: ["whatsapp.chat_activity", "whatsapp.send_failed"],
      call(name: string) {
        const chat = { id: "friend", kind: "direct", name: "Ilo" };
        const found = messages.map((message) => ({
          ...message,
          chat_id: "friend",
          from_me: false,
          kind: "text",
          text: `Lunch? ${message.id}`,
        }));
        const data =
          name === "search_messages" ? { chats: [chat], messages: found } : { chats: [] };
        return { ...text(JSON.stringify(data)), structuredContent: data };
      },
    },
  };

  /** Posts to the daemon as the app would, and returns its answer. */
  async function post({ url, secret, id }: Subscription, webhookId: string, payload: Json) {
    const body = JSON.stringify(payload);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mcp-subscription-id": id,
        ...signStandardWebhook({
          id: webhookId,
          timestampSec: Math.floor(Date.now() / 1_000),
          body,
          secrets: [secret],
        }),
      },
      body,
    });
    return { status: response.status, body: (await response.json()) as Json };
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const app = apps[new URL(request.url).pathname.split("/")[1] as keyof typeof apps];
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const {
        id,
        method,
        params = {},
      } = (await request.json()) as {
        id?: number;
        method: string;
        params?: Json;
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const answer = async (): Promise<Json> => {
        switch (method) {
          case "initialize":
            return {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {}, events: {} },
              serverInfo: { name: "stand-in", version: "1.0.0" },
            };
          case "tools/list":
            return { tools: app.tools };
          case "tools/call":
            return app.call(String(params.name), (params.arguments ?? {}) as Json);
          case "events/list":
            return {
              events: app.events.map((name) => ({
                name,
                description: `Something is new: ${name}`,
                delivery: ["webhook"],
                inputSchema: { type: "object" },
              })),
            };
          case "events/subscribe": {
            const { url, secret } = params.delivery as { url: string; secret: string };
            const name = String(params.name);
            const subscription = { id: `remote-${name}`, url, secret, name };
            const challenge = crypto.randomUUID();
            const verified = await post(subscription, crypto.randomUUID(), {
              type: "verification",
              challenge,
            });
            if (verified.body.challenge !== challenge) throw new Error("The daemon did not verify");
            subscriptions.push(subscription);
            return {
              resultType: "complete",
              id: subscription.id,
              refreshBefore: new Date(Date.now() + 3_600_000).toISOString(),
              cursor: null,
              truncated: false,
            };
          }
          default:
            return {};
        }
      };
      return Response.json({ jsonrpc: "2.0", id, result: await answer() });
    },
  });
  return {
    answered,
    read,
    url: (app: keyof typeof apps) => `http://127.0.0.1:${server.port}/${app}/mcp`,
    isSubscribed: (name: string) => subscriptions.some((one) => one.name === name),
    /** Sends an event, or the same one again, and says whether the daemon knew it already. */
    async send(name: string, eventId: string, data: Json) {
      const subscription = subscriptions.findLast((one) => one.name === name)!;
      const { status, body } = await post(subscription, eventId, {
        eventId,
        name,
        timestamp: new Date().toISOString(),
        data,
      });
      if (status !== 200) throw new Error(`The daemon answered ${status}: ${JSON.stringify(body)}`);
      return body.duplicate === true;
    },
    friendWrites: (id: string) => void messages.push({ id, time: new Date().toISOString() }),
    stop: () => server.stop(true),
  };
}

const { values } = parseArgs({
  options: {
    daemon: { type: "string" },
    mcp: { type: "string" },
    event: { type: "string", default: "inbox" },
    arguments: { type: "string", default: "{}" },
    code: { type: "string" },
  },
});
if (values.mcp && !values.code) throw new Error("--mcp needs --code");

const READ_AND_ANSWER = `
let [offset, whole] = [0, ""];
while (offset !== undefined) {
  const page = JSON.parse(await tools.app.read_mail({ offset }));
  whole += page.text;
  offset = page.nextOffset;
}
await tools.app.answer_mail({ text: "Read " + whole.length + " characters. " + whole.slice(-24) });
return whole.length;`;

const command = values.daemon
  ? [resolve(values.daemon)]
  : [process.execPath, resolve(import.meta.dir, "../apps/control/src/main.ts")];
const home = await mkdtemp(join(tmpdir(), "overseer-event-wakes-"));
const database = join(home, "overseer.sqlite");
const port = freePort();
const origin = `http://127.0.0.1:${port}`;
using cleanup = new DisposableStack();
const apps = standInApps();
cleanup.defer(apps.stop);

/** She has a worker read mail and answer it, and has nothing to say to other events. */
const codex = startCodexSseFixture();
cleanup.defer(codex.stop);
/** What each of her turns that an event began was given. */
const woken: string[] = [];
/** No phone, team calendar or mailbox is connected here. */
const NOT_SET_UP = [
  "find_phone_files",
  "open_phone_file",
  "read_phone_location",
  "calendar_list_upcoming",
  "fastmail_search_subjects",
  "read_phone_texts",
];
/** The tools that the last of them had in sight as it began. */
let inSight: string[] = [];
const results: string[] = [];
/** Runs once, as a worker of hers next begins with its mail. */
let asWorkerBegins: (() => void) | undefined;
const call = (name: string, args: Json) => [{ name, args: JSON.stringify(args) }];
codex.script(() => {
  const { tools, userTexts, userBlocks, toolOutputs } = codex.requests.at(-1)!;
  if (tools.includes("read_open_matters") && !tools.includes("spawn_agent"))
    return toolOutputs.length ? toolOutputs.join("\n") : call("read_errand_lists", {});
  const isWorker = tools.includes("report_result");
  if (isWorker) {
    if (toolOutputs.length === 0) {
      asWorkerBegins?.();
      asWorkerBegins = undefined;
      return call("codemode", { code: values.code ?? READ_AND_ANSWER });
    }
    results.push(toolOutputs.at(-1)!);
    return "Done.";
  }
  const isWake = userTexts.at(-1)?.startsWith("Something happened in an app");
  // A restart cut her off at the last event, and she goes on with that.
  const isResumed = userTexts.at(-1)?.startsWith("Your last attempt at this ended");
  if (!isWake && !isResumed) return "Fine.";
  const given = isResumed ? woken.at(-1)! : userBlocks.join("\n");
  if (!woken.includes(given)) {
    woken.push(given);
    inSight = tools;
  }
  const isMail = given.includes(`"event": "${values.event}"`);
  // The thread keeps what earlier turns called, so this one's calls are those since the last wake.
  const isDone = results.length >= woken.filter((one) => one.includes(`"${values.event}"`)).length;
  if (!isMail) return "<nothing-to-add/>";
  return isDone
    ? REPLY
    : call("spawn_agent", {
        task_name: "Mail",
        message: "Read the mail and answer it.",
        plugins: ["app"],
      });
});

const temporary = join(home, "tmp");
await mkdir(temporary);
const vault = join(home, "vault");
await mkdir(vault);
await writeFile(join(vault, "Groceries.md"), "- [ ] oat milk\n");
const credentials = join(home, "brain.json");
await writeFile(credentials, JSON.stringify(fakeCodexCredentials()), { mode: 0o600 });
const environment = {
  PATH: "/usr/bin:/bin",
  HOME: home,
  TMPDIR: temporary,
  OVERSEER_DATABASE: database,
  OPENAI_API_KEY: "stand-in",
  ...(values.daemon && { OVERSEER_BACKGROUND_CHECKS: "0" }),
  OVERSEER_BACKGROUND_INSTANCE: "codexo",
  OVERSEER_AMBIENT_VAULT_ROOT: vault,
  OVERSEER_OBSIDIAN_VAULT_ROOT: vault,
  OVERSEER_OBSIDIAN_DISCOVERY_PATHS: JSON.stringify(["Groceries.md"]),
  OVERSEER_BRAIN_CREDENTIALS: credentials,
  OVERSEER_BRAIN_BASE_URL: codex.baseUrl,
  OVERSEER_PORT: String(port),
  OVERSEER_EVENTS_ALLOW_LOOPBACK: "1",
  OVERSEER_EVENTS_ORIGIN: origin,
  // Whatever is not on loopback finds nobody.
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1",
};
let daemon: Bun.Subprocess | undefined;
let token = "";
const log = Bun.file(join(home, "daemon.log"));
let socket: WebSocket | undefined;
const cards: unknown[] = [];

const schema = (kind: string) => `https://agent-plugins.org/schemas/1.0.0/${kind}.schema.json`;

async function install(name: string, url: string, authorization?: string) {
  const folder = join(home, "packages", name);
  await mkdir(folder, { recursive: true });
  const server = name === "whatsapp-mcp" ? "whatsapp" : name;
  await writeFile(
    join(folder, "plugin.json"),
    JSON.stringify({ $schema: schema("plugin"), name, version: "1.0.0", description: name }),
  );
  const headers = authorization ? { Authorization: authorization } : undefined;
  await writeFile(
    join(folder, "mcp.json"),
    JSON.stringify({
      $schema: schema("mcp"),
      mcpServers: { [server]: { type: "streamable-http", url, headers } },
    }),
  );
  const done = Bun.spawn(
    [...command, "plugins", "install", folder, "--permission", "full_access"],
    { cwd: home, env: environment, stdout: "ignore", stderr: "inherit" },
  );
  if ((await done.exited) !== 0) throw new Error(`${name} could not be installed`);
}

async function start() {
  const run = values.daemon
    ? command
    : [
        process.execPath,
        "--preload",
        join(import.meta.dir, "unasked-judge.ts"),
        ...command.slice(1),
      ];
  daemon = Bun.spawn(run, {
    cwd: home,
    env: environment,
    stdin: "ignore",
    stdout: log,
    stderr: log,
  });
  await operatorHealth(port, daemon);
  token = await publishedToken(join(home, ".overseer", `control-token-${port}`), daemon);
}

/** The owner's desktop app, which stays connected. */
async function connect(type: "start" | "resume" = "resume") {
  const own = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: { authorization: `Bearer ${token}` },
  } as never);
  let isReady = false;
  own.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as Json;
    if (message.type === "session") isReady = true;
    if (message.type === "error") console.error("The desktop was refused:", message.error);
    if (message.type === "action.approval" && message.approval) cards.push(message.approval);
  });
  own.addEventListener("open", () =>
    own.send(JSON.stringify({ type, provider: "openai", owner: "desktop", sessionId: "desk" })),
  );
  await until(() => isReady, "the desktop's session");
  socket = own;
}

function inLedger<Row>(sql: string) {
  using ledger = new Database(database, { readonly: true });
  return ledger.query<Row, []>(sql).all();
}
/** The turns that events began, with how each ended and what it told the owner. */
const turns = () =>
  inLedger<{ shown: string; end: string | null; said: string | null }>(`
    WITH began AS (SELECT envelope_json ->> '$.taskId' AS task,
        envelope_json ->> '$.payload.wake.text' AS shown, created_at FROM session_events
      WHERE event_type = 'TaskAccepted' AND envelope_json -> '$.payload.wake' IS NOT NULL)
    SELECT shown,
      (SELECT event_type FROM session_events WHERE envelope_json ->> '$.taskId' = task
        AND event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')) AS end,
      (SELECT envelope_json ->> '$.payload.text' FROM session_events
        WHERE envelope_json ->> '$.taskId' = task AND event_type = 'AssistantTurnFinal') AS said
    FROM began ORDER BY created_at`);
/** What a chat that reads it all again shows of these turns, work lines included. */
function shownInChat() {
  const projection = createChatProjection();
  const rows = inLedger<{ event: string }>(
    "SELECT envelope_json AS event FROM session_events WHERE session_id = 'desk' ORDER BY sequence",
  ).flatMap(({ event }) => projection.rows(JSON.parse(event)));
  return readable(rows.map((row) => Object.assign(row, { id: row.id! }))).map(
    (row) => row.speaker ?? row.text,
  );
}
const ended = (count: number, what: string) =>
  until(() => turns().filter(({ end }) => end).length >= count, what);
function check(what: string, isTrue: boolean, found?: unknown) {
  if (!isTrue) throw new Error(`Not so: ${what}. Found ${JSON.stringify(found)}`);
  console.log(`ok  ${what}`);
}

async function subscribe() {
  const response = await fetch(`${origin}/v1/plugins/events/subscriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      plugin: "app",
      server: "app",
      eventName: values.event,
      arguments: JSON.parse(values.arguments),
    }),
  });
  if (response.status !== 201) throw new Error(`Not subscribed: ${await response.text()}`);
}

async function withStandIns() {
  await until(() => apps.isSubscribed("whatsapp.send_failed"), "WhatsApp's own subscriptions");
  check("WhatsApp is subscribed by itself", apps.isSubscribed("whatsapp.chat_activity"));

  await apps.send("inbox", "mail-1", { mailbox: "kate", from: "kit" });
  await apps.send("inbox", "mail-1b", { mailbox: "kate", from: "kit" });
  check("a repeated delivery is known", await apps.send("inbox", "mail-1", { mailbox: "kate" }));
  await ended(1, "the turn for the mail");
  check("a burst is one turn", turns().length === 1, turns());
  check("she tells the owner", turns()[0]!.said === REPLY, turns());
  const whole = `Read ${LETTER.length} characters. ${LETTER.slice(-24)}`;
  check(
    `all ${LETTER.length} characters are read and answered once`,
    Bun.deepEquals(apps.answered, [whole]),
    apps.answered,
  );
  check("no card was put up", cards.length === 0, cards);

  apps.friendWrites("hello");
  const chat = { chat_id: "friend", chat_kind: "direct", kinds: ["message"] };
  await apps.send("whatsapp.chat_activity", "chat-1", chat);
  await ended(2, "the turn for the message");
  check(
    "a WhatsApp message comes with its words",
    woken.at(-1)!.includes("Lunch? hello"),
    woken.at(-1),
  );
  if (!values.daemon)
    check(
      "both apps brought the owner's lists",
      woken.every((turn) => turn.includes("oat milk")),
    );
  check("she can open the owner's lists", inSight.includes("read_errand_lists"), inSight);
  check(
    "every lookup for it that is set up here is in sight",
    Bun.deepEquals(
      OWNER_LOOKUPS.filter((name) => !inSight.includes(name)),
      NOT_SET_UP,
    ),
    inSight,
  );
  await apps.send("whatsapp.send_failed", "failed-1", { proposal_id: "draft" });
  await ended(3, "the turn for the failed message");
  check("a failed WhatsApp message wakes her too", woken.at(-1)!.includes("send_failed"));
  const shown = shownInChat();
  check(
    "the chat shows the mail above her message, and nothing of the turns without one",
    shown.length === 2 && shown[0]!.startsWith("Event · ") && shown[1] === REPLY,
    shown,
  );

  await apps.send("inbox", "mail-2", { mailbox: "kate", from: "kit", n: 2 });
  daemon!.kill("SIGKILL");
  await daemon!.exited;
  check("the daemon is killed before the turn begins", turns().length === 3, turns());
  await start();
  await connect();
  check(
    "the app's next try is known",
    await apps.send("inbox", "mail-2", { mailbox: "kate", n: 2 }),
  );
  await ended(4, "the turn after the restart");
  check("the mail is answered once more", apps.answered.length === 2, apps.answered);

  asWorkerBegins = () => daemon!.kill("SIGKILL");
  await apps.send("inbox", "mail-3", { mailbox: "kate", from: "kit", n: 3 });
  await until(() => !asWorkerBegins, "the worker at the next mail");
  await daemon!.exited;
  check("the daemon is killed in the middle of a turn", apps.answered.length === 2, apps.answered);
  await start();
  await connect();
  await ended(5, "the rest of that turn");
  check(
    "it goes on with its tools and answers the mail",
    apps.answered.length === 3 && turns().at(-1)!.said === REPLY,
    [apps.answered, turns()],
  );

  daemon!.kill("SIGKILL");
  await daemon!.exited;
  await start();
  await apps.send("inbox", "mail-3", { mailbox: "kate", n: 3 });
  await apps.send("whatsapp.chat_activity", "chat-2", chat);
  // Longer than either burst, in which something that came twice would have begun its turn.
  await Bun.sleep(CHAT_BURST.pause + 2_000);
  check("nothing comes twice", turns().length === 5 && apps.answered.length === 3, turns());
}

let isGood = false;
try {
  await install("app", values.mcp ?? apps.url("app"), process.env.EVENT_WAKES_AUTHORIZATION);
  if (!values.mcp) await install("whatsapp-mcp", apps.url("whatsapp"));
  await start();
  await connect("start");
  await subscribe();
  check(`${values.event} is subscribed`, true);
  if (values.mcp) {
    console.log("Ready. Have the app send an event now.");
    for (const deadline = Date.now() + 300_000; !turns().some(({ end }) => end);)
      if (Date.now() > deadline) throw new Error("No event came in five minutes");
      else await Bun.sleep(200);
    console.log(JSON.stringify({ given: woken, results, turns: turns(), cards }, null, 2));
  } else await withStandIns();
  isGood = true;
} finally {
  socket?.close();
  if (!isGood) console.error((await log.text().catch(() => "")).slice(-6_000));
  daemon?.kill("SIGKILL");
  await daemon?.exited;
  await rm(home, { recursive: true, force: true });
}
process.exit(0);
