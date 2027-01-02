/**
 * What she has on a call with somebody else, in the daemon as it starts for real. The apps, the
 * phone and the memory are invented. Nothing that is set up for calls alone is given, so a source
 * that only a fixture or a second configuration provides is missing here, and fails.
 */
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixtureCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { arrival, freePort, until } from "../packages/test-support/src/index.ts";
import { BRIEFED_ON_CALL, brainSubagentToolNames } from "../apps/control/src/brain-subagents.ts";
import type { CallFindings } from "../apps/control/src/call-summary.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import type { ConversationCard } from "../packages/protocol/src/index.ts";
import { exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { collective } from "./live-awareness-lab.ts";
import { scriptedCall, startLine } from "./scripted-call.ts";
import { syntheticConnector } from "./synthetic-connector.ts";

const CONTROL_TOKEN = "fixture-control-token";
/** A search with this in it gets no answer. */
const UNREACHABLE = "unreachable";
/** What each search finds. */
const SEARCHED = "https://www.wikipedia.org/";
const PHONE_CREDENTIAL = "p".repeat(43);

const apps = [
  {
    plugin: "fastmail-mcp",
    tool: "read_email",
    says: {
      subject: "Your table",
      body: "Booking reference QX-7741-LM. Customer code 88421. Verification code: 480216",
    },
  },
  {
    plugin: "whatsapp-mcp",
    tool: "search_messages",
    says: { messages: [{ from: "Priya Example", text: "Make it five of us tonight" }] },
  },
  {
    plugin: "obsidian-mcp",
    tool: "read_note",
    says: { text: "Prefers the quiet room at the back" },
  },
] as const;
/** The mail app has the whole calendar. The phone shares only a few days round its reading. */
const appointments = {
  tool: "list_calendar_events",
  nextWeek: { title: "Dentist", start: "2026-03-10T09:00:00Z", end: "2026-03-10T10:00:00Z" },
};
/** Anybody can send one, so she may not open a link just because it is in one. */
const visitText = "Your visit is on Thursday. Confirm at https://example.org/confirm";
const contact = { name: "Priya Example", numbers: ["+34600111222"] };
/** Saves an appointment at once, or after the owner has answered a card. */
const saves = [
  { name: "create_calendar_event", openWorldHint: false },
  { name: "invite_to_event", openWorldHint: true },
];
const memory = "The owner cannot eat sesame";
const goal = {
  title: "Get the internet connection repaired",
  goal: "Have the provider send somebody about the flashing router",
  next: { kind: "waiting", for: "event", text: "The provider rings back with a time" },
} as const;
const errand = {
  errandId: "errand-fixture",
  originatingSessionId: "fixture-owner",
  venueName: "Bicicletas Ejemplo",
  normalizedPhone: "+34900111222",
  goal: "Ask when the brake cable arrives",
  state: "awaiting_venue_callback",
} as const;

/** The internet as `loopback-only-preload.ts` shows it to the daemon: a web search and a map. */
function startInternet() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const host = request.headers.get("x-meant-for");
      if (host === "photon.komoot.io")
        return Response.json({
          features: [
            {
              geometry: { type: "Point", coordinates: [31.001, 12.001] },
              properties: { name: "Panadería Ejemplo", street: "Calle Inventada" },
            },
          ],
        });
      const body = host === "api.openai.com" ? await request.text() : "";
      if (!body.includes('"web_search"') || body.includes(UNREACHABLE))
        return new Response(null, { status: 503 });
      const { input } = JSON.parse(body) as { input: string };
      const url = SEARCHED;
      const citation = { type: "url_citation", url, title: `About ${input}` };
      const action = { type: "search", sources: [{ type: "url", url }] };
      return Response.json({
        id: "resp_fixture",
        status: "completed",
        output: [
          { type: "web_search_call", status: "completed", action },
          { type: "message", content: [{ type: "output_text", annotations: [citation] }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    },
  });
  return { url: server.url.origin, stop: () => server.stop(true) };
}

const requestJson = async (origin: string, path: string, body: unknown, bearer = CONTROL_TOKEN) => {
  const response = await fetch(origin + path, {
    method: path.includes("/devices/self/") ? "PUT" : "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};

/** How what is given to the writer of the work for a call begins. */
const CALL_WORK = '{"isPlaced":';

/** What came of the work for a call that came in, as the reader of that call is given it. */
const afterCall = (text: string): Pick<CallFindings, "findings"> | undefined =>
  text.startsWith('{"callClock":') ? JSON.parse(text).afterCall : undefined;

async function startDaemon() {
  const home = await mkdtemp(join(tmpdir(), "overseer-call-reads-"));
  const model = startCodexSseFixture();
  // Whoever writes of the work for a call repeats in the report what it was given.
  model.answer((text) => {
    if (text.startsWith(CALL_WORK)) return JSON.stringify({ report: text });
    const work = afterCall(text);
    return work && JSON.stringify({ isSpam: false, report: JSON.stringify(work) });
  });
  const line = startLine();
  const internet = startInternet();
  const calendar = { saved: [] as unknown[], reads: 0 };
  let mayAnswer: Promise<void> | undefined;
  const connectors = apps.map(({ plugin, tool, says }) =>
    syntheticConnector(
      plugin,
      plugin,
      [
        ...[tool, ...(plugin === "fastmail-mcp" ? [appointments.tool] : [])].map((name) => ({
          name,
          description: "Read it.",
          inputSchema: { type: "object" },
        })),
        ...(plugin === "fastmail-mcp" ? saves : []).map(({ name, openWorldHint }) => ({
          name,
          description: "Save it.",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint },
        })),
      ],
      async (name, { after, before, title }) => {
        if (saves.some((save) => save.name === name)) {
          calendar.saved.push(title);
          await mayAnswer;
          return { saved: title };
        }
        if (name !== appointments.tool) return says;
        calendar.reads++;
        await mayAnswer;
        const { nextWeek } = appointments;
        const inRange = nextWeek.start >= String(after) && nextWeek.start < String(before);
        return { events: inRange ? [nextWeek] : [] };
      },
    ),
  );
  for (const connector of connectors) await connector.setup(home);
  const remembered = await collective(home, [{ text: memory, domain: "private" }]);
  const database = join(home, "test.sqlite");
  const ledger = new Ledger(database);
  startSession(ledger, "fixture-owner");
  const asked = exchange(ledger, "fixture-owner", goal.goal, "I will.");
  const made = ledger.objectives.create(
    { ...goal, seenOpen: [] },
    { by: "kate", turn: { sessionId: "fixture-owner", id: asked }, sources: [] },
  );
  expect(made).toMatchObject({ ok: true });
  ledger.phoneErrands.createErrand(errand);
  ledger.close();
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const daemon = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      ...["loopback-only-preload.ts", "voice-rehearsal-preload.ts"].flatMap((preload) => [
        "--preload",
        join(import.meta.dir, preload),
      ]),
      join(import.meta.dir, "../apps/control/src/main.ts"),
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        OPENAI_API_KEY: "offline-fixture-placeholder",
        OVERSEER_TEST_INTERNET_URL: internet.url,
        OVERSEER_BACKGROUND_CHECKS: "0",
        OVERSEER_DATABASE: database,
        OVERSEER_PORT: String(port),
        OVERSEER_CONTROL_TOKEN: CONTROL_TOKEN,
        OVERSEER_T3_ORIGIN: "http://127.0.0.1:1",
        OVERSEER_T3_CREDENTIAL: join(home, "absent-t3.json"),
        OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
        OVERSEER_BRAIN_BASE_URL: model.baseUrl,
        OVERSEER_VOICE_REHEARSAL_URL: line.url,
        ...remembered.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let log = "";
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) log += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([drain(daemon.stdout), drain(daemon.stderr)]);
  const stop = async () => {
    daemon.kill();
    await daemon.exited;
    await drained;
    await model.stop();
    for (const server of [...connectors, remembered, line, internet]) await server.stop();
    await rm(home, { recursive: true, force: true });
  };
  try {
    await until(() => {
      if (daemon.exitCode !== null) throw new Error(log);
      return log.includes(`overseerd listening on 127.0.0.1:${port}\n`);
    }, "the daemon to listen");
    for (const { plugin } of apps) {
      await requestJson(origin, "/v1/plugins/enable", { plugin, enabled: true });
      await requestJson(origin, "/v1/plugins/permission", {
        plugin,
        permissionTier: "allow_low_risk",
      });
    }
    const { payload } = await requestJson(origin, "/v1/android/enrollment-tickets", {
      origin: "https://fixture.invalid/",
      displayName: "Fixture phone",
    });
    await requestJson(origin, "/v1/android/enroll", {
      ticket: JSON.parse(payload).ticket,
      deviceId: crypto.randomUUID(),
      displayName: "Fixture phone",
      credential: PHONE_CREDENTIAL,
    });
    await requestJson(
      origin,
      "/v1/android/devices/self/reading",
      {
        kind: "calendar",
        revision: 1,
        canRefresh: false,
        reading: {
          observedAt: "2026-03-01T10:00:00Z",
          timeZone: "Etc/UTC",
          events: [
            {
              title: "Pottery class",
              start: "2026-03-02T19:00:00Z",
              endExclusive: "2026-03-02T21:00:00Z",
              allDay: false,
              availability: "busy",
              responseStatus: "accepted",
            },
          ],
        },
      },
      PHONE_CREDENTIAL,
    );
    const at = "2026-03-01T10:00:00Z";
    await requestJson(
      origin,
      "/v1/android/devices/self/texts",
      {
        revision: 1,
        state: "on",
        codesHeldBack: false,
        since: at,
        texts: [{ id: 1, at, address: contact.numbers[0], text: visitText }],
      },
      PHONE_CREDENTIAL,
    );
    await requestJson(
      origin,
      "/v1/android/devices/self/contacts",
      { revision: 1, state: "on", readAt: at, version: "1", contacts: [contact] },
      PHONE_CREDENTIAL,
    );
    await requestJson(
      origin,
      "/v1/android/devices/self/files",
      { revision: 1, photos: "on", files: "on" },
      PHONE_CREDENTIAL,
    );
  } catch (error) {
    await stop();
    throw new Error(log, { cause: error });
  }

  const call = (direction: "inbound" | "outbound", name?: string, isNext?: boolean) =>
    scriptedCall({ origin, controlToken: CONTROL_TOKEN, line, model, direction, name, isNext });
  return {
    call,
    stop,
    log: () => log,
    /** What the thinking part was sent. */
    requests: model.requests,
    origin,
    calendar,
    /** Has the calendar keep its answers back, until the returned function runs. */
    holdCalendar() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayAnswer = promise;
      return resolve;
    },
    /** Has the worker with this job use a tool of the calendar. */
    jobTo(tool: string, title: string) {
      const message = `Use ${tool} for "${title}".`;
      const code = `return await tools["fastmail-mcp"].${tool}({ title: ${JSON.stringify(title)} });`;
      model.callToolFor(`${BRIEFED_ON_CALL}\n\n${message}`, "codemode", { code });
      return { task_name: title, plugins: ["fastmail-mcp"], message };
    },
  };
}

type Call = Awaited<ReturnType<Awaited<ReturnType<typeof startDaemon>>["call"]>>;

const connected = (
  call: Call,
  { plugin, tool }: { plugin: string; tool: string },
  args: Record<string, unknown> = {},
) =>
  call("read_connected_app", {
    plugin,
    server: plugin,
    tool,
    argumentsJson: JSON.stringify(args),
  });

const onEitherCall = [
  "end_phone_call",
  "send_dtmf",
  "public_web_search",
  "public_web_fetch",
  "read_open_matters",
  "note_on_open_goal",
  "find_nearby_place",
  "read_phone_calendar",
  // The phone that shares its calendar also saves what is agreed.
  "pa_calendar_create_event",
  "read_phone_texts",
  "read_phone_contacts",
  "find_phone_files",
  "open_phone_file",
  "watch_video",
  "list_connected_reads",
  "read_connected_app",
  "find_files",
  "read_file",
  "list_reminders",
  "list_routines",
  "list_watch_rules",
  "get_daemon_health",
  "get_call_weather",
  "list_connector_event_subscriptions",
  "list_t3_threads",
  "find_procedures",
  "read_procedure",
  "list_standing_instructions",
  "memory_recall",
  ...brainSubagentToolNames,
];

/** She asks the owner on a call that she placed, and sees whose call back it is on one that came in. */
const ownTool = { outbound: "escalate_to_owner", inbound: "match_pending_callback" };

test("a call with somebody else reads what the typed chat reads, whoever placed it", async () => {
  const daemon = await startDaemon();
  try {
    for (const direction of ["outbound", "inbound"] as const) {
      const call = await daemon.call(direction);
      const before = daemon.requests.length;
      const listed = await call("list_connected_reads");
      expect(listed.tools.toSorted()).toEqual([...onEitherCall, ownTool[direction]].toSorted());
      // It knows which apps there are before it asks.
      const told = daemon.requests[before]!.deviceContext;
      for (const { plugin } of apps) {
        expect(told).toContain(plugin);
        expect(listed.output).toContain(plugin);
      }

      const [mail, whatsapp, notes] = apps;
      const email = (await connected(call, mail)).output;
      // Also on a call that came in. What she hands on of it is hers to judge.
      expect(email).toContain("QX-7741-LM. Customer code 88421. Verification code: 480216");
      expect((await connected(call, whatsapp)).output).toContain("Make it five of us");
      expect((await connected(call, notes)).output).toContain("quiet room");

      const phone = (await call("read_phone_calendar")).output;
      expect(phone).toContain("Pottery class");
      expect(phone).not.toContain("Dentist");
      const texts = (await call("read_phone_texts", { from: "Priya" })).output;
      expect(texts).toContain(visitText);
      expect((await call("read_phone_contacts")).output).toContain(contact.numbers[0]!);
      // This daemon cannot wake a phone, and says so.
      expect((await call("find_phone_files")).output).toContain("not set up to wake phones");
      const opened = async (url: string) => (await call("public_web_fetch", { url })).output;
      const sent = "https://example.org/confirm";
      expect(await opened(sent)).not.toContain("Nothing was opened.");
      expect(await opened(`${sent}?on=thursday`)).toContain("Nothing was opened.");

      const nextWeek = { after: "2026-03-09T00:00:00Z", before: "2026-03-14T00:00:00Z" };
      const calendar = { plugin: mail.plugin, tool: appointments.tool };
      expect((await connected(call, calendar, nextWeek)).output).toContain("Dentist");
      expect((await call("memory_recall", { query: "sesame" })).output).toContain(memory);

      const matters = (await call("read_open_matters")).output;
      expect(matters).toContain(goal.title);
      expect(matters).toContain(errand.goal);
      expect((await call("read_open_matters", { id: errand.errandId })).output).toContain(
        errand.normalizedPhone,
      );

      // The daemon's own state too, as in the typed chat.
      expect((await call("get_daemon_health")).output).toContain('"ok":true');
      expect((await call("list_watch_rules")).output).toContain('"rules":[]');

      for (let lookup = 0; lookup < (direction === "outbound" ? 10 : 1); lookup++)
        expect(
          (await call("public_web_search", { query: `lamp repair ${lookup}` })).output,
        ).toContain(`About lamp repair ${lookup}`);
      expect(await opened(SEARCHED)).not.toContain("Nothing was opened.");
      const places = await call("find_nearby_place", {
        query: "bakery",
        center: { latitude: 12, longitude: 31 },
      });
      expect(places.output).toContain("Panadería Ejemplo");

      // She hears of what did not answer.
      expect((await call("public_web_search", { query: UNREACHABLE })).output).toContain(
        "HTTP 503",
      );
    }
  } catch (error) {
    throw new Error(daemon.log().slice(-4_000), { cause: error });
  } finally {
    await daemon.stop();
  }
});

/** The app of the owner, which shows the cards of all their conversations. */
async function ownersApp(origin: string) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new Socket(`${origin.replace("http", "ws")}/v1/control`, {
    headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
  });
  const cards: ConversationCard[] = [];
  const errors: string[] = [];
  /** What the owner reads in their chat. */
  const chat: string[] = [];
  const joined = Promise.withResolvers<void>();
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: "resume",
        provider: "openai",
        owner: "desktop",
        sessionId: "fixture-owner",
        afterSequence: 0,
        conversationCards: 1,
      }),
    ),
  );
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === "session") joined.resolve();
    if (message.type === "conversation.cards") cards.splice(0, cards.length, ...message.open);
    if (message.type === "event" && message.event.type === "AssistantTurnFinal")
      chat.push(message.event.payload.text);
    if (message.type === "error") errors.push(String(data));
  });
  await arrival(joined.promise, "the app of the owner");
  return {
    cards,
    errors,
    chat,
    approve({ sessionId, connectionEpoch, taskId, cardId }: ConversationCard) {
      const command = {
        protocolVersion: 1,
        provider: "openai",
        type: "ApprovalRespond",
        source: "desktop",
        ingestionPolicy: "exclude",
        createdAt: new Date().toISOString(),
        eventId: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
        sessionId,
        connectionEpoch,
        taskId,
        payload: { approvalId: cardId, decision: "approve" },
      };
      socket.send(JSON.stringify({ type: "conversation.answer", command }));
    },
  };
}

/** What the message about a call has of the work for it, which this model repeats. */
const workIn = (text: string): Pick<CallFindings, "findings"> | undefined => {
  const work = text
    .split("\n")
    .find((line) => line.startsWith(CALL_WORK) || line.startsWith('{"findings":'));
  return work && JSON.parse(work);
};

test.each(["outbound", "inbound"] as const)(
  "her subagents work for an %s call, during it and after it",
  async (direction) => {
    const daemon = await startDaemon();
    try {
      const app = await ownersApp(daemon.origin);
      const call = await daemon.call(direction);
      const now = await call("spawn_agent", daemon.jobTo("create_calendar_event", "Router visit"));
      expect(now.output).toContain("Router visit");
      expect(daemon.calendar.saved).toEqual(["Router visit"]);

      // What asks on a card in the typed chat asks here, on the owner's own device.
      await call.begin("spawn_agent", daemon.jobTo("invite_to_event", "Visit with a guest"));
      const card = await until(() => app.cards[0], "the card in the owner's app");
      expect(JSON.stringify(card)).toContain("Visit with a guest");
      expect(daemon.calendar.saved).toEqual(["Router visit"]);
      let release = daemon.holdCalendar();
      app.approve(card);
      await until(() => {
        expect(app.errors).toEqual([]);
        return daemon.calendar.saved.length === 2;
      }, "the approved invitation");

      // They hang up while it is being saved. The owner still learns that it was.
      await call.hangUp();
      release();
      await until(
        () => app.chat.some((text) => workIn(text)?.findings.length),
        "the message to the owner",
      );

      // One that she does not wait for ends after her answer, and nobody on the call hears of it.
      release = daemon.holdCalendar();
      const next = await daemon.call(direction, "-next");
      const begun = { ...daemon.jobTo(appointments.tool, "Free days"), wait: false };
      expect((await next("spawn_agent", begun)).output).toContain("beforeYouAnswer");
      await until(() => daemon.calendar.reads, "the worker to look");
      await until(() => next.ended() === 1, "her answer without the worker");
      release();

      // The same after the next call on the session has begun a thread of its own.
      release = daemon.holdCalendar();
      const { reads } = daemon.calendar;
      const late = { ...daemon.jobTo(appointments.tool, "Other days"), wait: false };
      await next("spawn_agent", late);
      await until(() => daemon.calendar.reads > reads, "the second worker to look");
      await until(() => next.ended() === 2, "her answer without the second");
      await next.hangUp();
      const after = await daemon.call(direction, "-next", true);
      expect((await after("list_reminders")).tools).toContain("spawn_agent");
      release();
      await until(
        () =>
          // All that came of the call is in one message.
          app.chat.some((text) => workIn(text)?.findings.length === 2),
        "what both workers did",
      );
    } catch (error) {
      throw new Error(daemon.log().slice(-4_000), { cause: error });
    } finally {
      await daemon.stop();
    }
  },
);
