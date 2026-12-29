/**
 * What she can read on a call with somebody else, in the daemon as it starts for real. The apps, the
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
import { Ledger } from "../apps/control/src/ledger.ts";
import { exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { collective } from "./live-awareness-lab.ts";
import { syntheticConnector } from "./synthetic-connector.ts";

const CONTROL_TOKEN = "fixture-control-token";
/** A search with this in it gets no answer. */
const UNREACHABLE = "unreachable";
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

/**
 * GPT-Live as far as a call needs it to hand work over: `voice-rehearsal-preload.ts` has the daemon
 * open its sessions here. The other person says a line, and the voice delegates.
 */
function startLine() {
  const sockets = new Map<string, Bun.ServerWebSocket<string>>();
  const attached = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const attachmentOf = (id: string) => {
    const waiting = attached.get(id) ?? Promise.withResolvers<void>();
    attached.set(id, waiting);
    return waiting;
  };
  let sessions = 0;
  const server = Bun.serve<string>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      const { pathname } = new URL(request.url);
      const id = /\/sessions\/([^/]+)\/attach$/u.exec(pathname)?.[1];
      if (id)
        return bun.upgrade(request, { data: id }) ? undefined : new Response(null, { status: 426 });
      if (request.method !== "POST" || !pathname.endsWith("/sessions"))
        return new Response(null, { status: 404 });
      return Response.json({
        session: { id: `live_fixture_${++sessions}` },
        transport: { type: "webrtc", sdp: "v=0\r\n" },
      });
    },
    websocket: {
      open(socket) {
        sockets.set(socket.data, socket);
        socket.send(
          JSON.stringify({
            type: "session.started",
            session: { id: socket.data, status: "active" },
          }),
        );
        attachmentOf(socket.data).resolve();
      },
      message() {},
    },
  });
  let at = 0;
  return {
    url: `http://127.0.0.1:${server.port}`,
    async handOver(id: string, said: string) {
      await arrival(attachmentOf(id).promise, `the sideband of ${id}`);
      const send = (event: object) =>
        sockets.get(id)!.send(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
      at += 5_000;
      send({ type: "session.input_transcript.delta", delta: said, start_ms: at, end_ms: at + 900 });
      send({
        type: "session.delegation.created",
        offset_ms: at + 1_000,
        delegation: { id: `item_${crypto.randomUUID()}`, type: "delegation", target: "client" },
      });
    },
    stop: () => server.stop(true),
  };
}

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
      const url = "https://www.wikipedia.org/";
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
    method: path.endsWith("/reading") ? "PUT" : "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};

async function startDaemon() {
  const home = await mkdtemp(join(tmpdir(), "overseer-call-reads-"));
  const model = startCodexSseFixture();
  const line = startLine();
  const internet = startInternet();
  const connectors = apps.map(({ plugin, tool, says }) =>
    syntheticConnector(
      plugin,
      plugin,
      [tool, ...(plugin === "fastmail-mcp" ? [appointments.tool] : [])].map((name) => ({
        name,
        description: "Read it.",
        inputSchema: { type: "object" },
      })),
      (name, { after, before }) => {
        if (name !== appointments.tool) return says;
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
  const sockets: WebSocket[] = [];
  const stop = async () => {
    for (const socket of sockets) socket.close();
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
  } catch (error) {
    await stop();
    throw new Error(log, { cause: error });
  }

  /** A call whose thinking part does what the test says, one tool at a time. */
  async function call(callDirection: "inbound" | "outbound") {
    const sessionId = `fixture-${callDirection}`;
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${port}/v1/control`, {
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    sockets.push(socket);
    const epoch = Promise.withResolvers<number>();
    const voice = Promise.withResolvers<{ callId: string }>();
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          sessionChannel: "phone_call",
          callDirection,
        }),
      ),
    );
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === "session") epoch.resolve(message.connectionEpoch);
      if (message.type === "session.call") voice.resolve(message.call);
      if (message.type === "error") epoch.reject(new Error(JSON.stringify(message)));
    });
    const connectionEpoch = await arrival(epoch.promise, "the call session");
    await requestJson(origin, "/v1/openai/calls", {
      sessionId,
      connectionEpoch,
      sdp: "v=0\r\n",
      sessionChannel: "phone_call",
      callDirection,
    });
    const { callId } = await arrival(voice.promise, "the voice of the call");
    // Each request has the earlier results of the call in front of it too.
    let results = 0;
    return async (tool: string, args: Record<string, unknown> = {}) => {
      const before = model.requests.length;
      model.callNext(tool, args);
      await line.handOver(callId, `Could you look at ${tool} for me?`);
      const answered = await until(
        () =>
          model.requests.slice(before).findLast(({ toolOutputs }) => toolOutputs.length > results),
        `${tool} on the ${callDirection} call`,
      );
      results = answered.toolOutputs.length;
      return { tools: answered.tools, output: answered.toolOutputs.at(-1)! };
    };
  }
  return { call, stop, log: () => log };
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
  "lookup_personal_context",
  "public_web_search",
  "public_web_fetch",
  "read_open_matters",
  "find_nearby_place",
  "read_phone_calendar",
  "list_connected_reads",
  "read_connected_app",
  "find_files",
  "read_file",
  "list_reminders",
  "list_standing_instructions",
  "memory_recall",
];

/** She asks the owner on a call that she placed, and sees whose call back it is on one that came in. */
const ownTool = { outbound: "escalate_to_owner", inbound: "match_pending_callback" };

test("a call with somebody else reads what the typed chat reads, whoever placed it", async () => {
  const daemon = await startDaemon();
  try {
    for (const direction of ["outbound", "inbound"] as const) {
      const call = await daemon.call(direction);
      const listed = await call("list_connected_reads");
      expect(listed.tools.toSorted()).toEqual([...onEitherCall, ownTool[direction]].toSorted());
      for (const { plugin } of apps) expect(listed.output).toContain(plugin);

      const [mail, whatsapp, notes] = apps;
      const email = (await connected(call, mail)).output;
      expect(email).toContain("QX-7741-LM. Customer code 88421.");
      // A stranger who calls gets no code out of her, so none is in front of her then.
      expect(email.includes("480216")).toBe(direction === "outbound");
      expect((await connected(call, whatsapp)).output).toContain("Make it five of us");
      expect((await connected(call, notes)).output).toContain("quiet room");

      const phone = (await call("read_phone_calendar")).output;
      expect(phone).toContain("Pottery class");
      expect(phone).not.toContain("Dentist");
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

      for (let lookup = 0; lookup < (direction === "outbound" ? 10 : 1); lookup++)
        expect(
          (await call("public_web_search", { query: `lamp repair ${lookup}` })).output,
        ).toContain(`About lamp repair ${lookup}`);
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
