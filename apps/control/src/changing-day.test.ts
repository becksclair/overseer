import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { OpenAiLiveGateway, type OwnerPlans } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import type { OwnerCardEntries, OwnerCardRefresh } from "./hindsight-collective.ts";
import {
  InstantConnectManager,
  type ManagedInstantConnectTicket,
} from "./instant-connect-manager.ts";
import { Ledger } from "./ledger.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { createOperatorRuntime } from "./runtime.ts";

type Frame = { type: string; content?: string };
type Chat = { id: string; text: string; at: string };
const zone = "Europe/Madrid";
/** 2026-12-23 at 09:00 in Madrid. */
const morning = Date.parse("2026-12-23T08:00:00.000Z");
const at = (time: string, day = "2026-12-23") => `${day}T${time}:00+01:00`;
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
  setSystemTime();
});

/** One private phone call on the production paths. Only the far ends are synthetic. */
const ticket = (id: string): ManagedInstantConnectTicket => ({
  id,
  expiresAtSeconds: Date.now() / 1_000 + 18_000,
  expiresAtMs: Date.now() + 18_000_000,
  createdAtMs: Date.now(),
  refreshedAtMs: Date.now(),
  answerSdp: "v=0\r\n",
  dcid: 4,
  transportType: "webrtc",
  startupMode: "auto",
});

async function startDay(
  options: {
    persona?: "sky" | "marta" | "kate-public";
    connect?: "direct" | "instant";
    card?: OwnerCardEntries;
    refresh?: () => Promise<OwnerCardRefresh>;
    calendarShared?: boolean;
  } = {},
) {
  const { persona = "sky", connect = "direct", calendarShared = true } = options;
  setSystemTime(morning);
  const root = mkdtempSync(join(tmpdir(), "day-"));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  /** Replaces a note in one step, as a sync tool does. */
  const write = (path: string, text: string) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target + ".tmp", text);
    renameSync(target + ".tmp", target);
  };
  write("Home.md", "# Home\n![[Groceries]]\n![[Shopping]]\n");
  write("Groceries.md", "## Need Soon\n- [ ] Oat milk\n- [ ] Eggs\n");
  write("Shopping.md", "## Urgent\n- [ ] Desk lamp\n");
  write("00 System/Now.md", "## Focus\n- [ ] Pack the telescope\n");
  const vault = (await configureObsidianRead(root, () => {}))!;
  closers.push(() => vault[Symbol.dispose]());

  const world = {
    google: [
      { title: "Lunch with Nora", start: at("14:00"), endExclusive: at("15:00") },
      { title: "Budget review", start: at("16:00"), endExclusive: at("17:00") },
    ],
    /** Google has more events than it gave. */
    hasMore: false,
    chats: [] as Chat[],
    whatsappEnabled: true,
    /** Holds an answer back until it settles. */
    hold: {} as { google?: Promise<void>; whatsapp?: Promise<void>; chat?: Promise<void> },
    memories: [] as string[],
    card: options.card ?? [],
    reads: { google: 0, whatsapp: 0, card: 0, recall: 0, refused: 0 },
  };
  let refresh = options.refresh ?? (async () => "unchanged" as const);

  const ledger = new Ledger(":memory:", { ...DEFAULT_VOICE_SETTINGS, persona_id: persona });
  const legs: { id: string; frames: Frame[]; receive: (event: object) => void }[] = [];
  const warmed: string[] = [];
  /** The plans that each turn check received. */
  const judged: Array<OwnerPlans | undefined> = [];
  /** What the daemon would write to its log file. */
  const logged: string[] = [];
  const asked: string[] = [];
  const operators = new (class extends IdleOperatorManager {
    override availability() {
      return { status: "available" as const };
    }
    override async create(...target: Parameters<IdleOperatorManager["create"]>) {
      const operator = await super.create(...target);
      const { dispatch } = operator;
      operator.dispatch = (action) => {
        if (action.kind === "prompt") asked.push(JSON.stringify(action));
        return dispatch(action);
      };
      return operator;
    }
  })();
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    // Her turn ends soon after her words, so that the next ones start another.
    timing: { userTurnGapMs: 20, idleNudgeQuietMs: 60 },
    onFunctionCall() {},
    onError() {},
    onContextCompacted: (event) => runtime.handleOpenAiContextCompacted(event),
    onSceneSpeechStarted: (edge) => runtime.sceneSpeechStarted(edge),
    onMemoryRecall: (turn) => runtime.handleOpenAiMemoryRecall(turn),
    onDiagnostic: (event) => logged.push(JSON.stringify(event)),
    async classify({ ownerPlans }) {
      judged.push(ownerPlans);
      return "none";
    },
    fetch: async (url, init) => {
      if (!String(url).includes("/live/")) return new Response(null, { status: 503 });
      const body = init?.body;
      const session = body instanceof FormData ? String(body.get("session")) : String(body);
      legs.push({
        id: `live_${legs.length + 1}`,
        frames: [{ type: "instructions", content: session }],
        receive() {},
      });
      return Response.json({
        session: { id: legs.at(-1)!.id },
        transport: { sdp: "v=0\r\nanswer" },
      });
    },
    socketFactory: async (url) => {
      const id = url.split("/sessions/")[1]?.split("/attach")[0] ?? "";
      let leg = legs.find((each) => each.id === id);
      if (!leg) legs.push((leg = { id, frames: [], receive() {} }));
      return {
        on(event, callback) {
          if (event === "open") queueMicrotask(() => callback());
          if (event !== "message") return;
          leg.receive = (value) => callback(JSON.stringify(value));
          const instructions = warmed.at(-1);
          if (connect === "instant" && instructions)
            setTimeout(() =>
              callback(JSON.stringify({ type: "session.started", session: { id, instructions } })),
            );
        },
        send: (raw) => void leg.frames.push(JSON.parse(raw) as Frame),
        close() {},
      };
    },
  });
  /** Each time the turn check was told what she already knows. */
  const covered: Array<readonly string[] | undefined> = [];
  const setCoverage = gateway.setOwnerBriefingCoverage.bind(gateway);
  gateway.setOwnerBriefingCoverage = (call, areas, plans) => {
    covered.push(areas);
    setCoverage(call, areas, plans);
  };
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators,
    openAiRealtime: gateway,
    authenticate: () => ({ kind: "device", deviceId: "phone-a" }),
    instantConnect: new InstantConnectManager({
      client: {
        async createTicket({ session }) {
          warmed.push(String(session?.instructions));
          return ticket(`ticket_${warmed.length}`);
        },
        refreshTicket: async ({ ticketId }) => ({
          outcome: "extended",
          status: 200,
          ticket: ticket(ticketId),
        }),
        revokeTicket: async (ticketId) => ({
          ticketId,
          revoked: true,
          alreadyGone: false,
          status: 204,
        }),
      },
    }),
    dashboardRead: () => vault,
    googleCalendarRead: {
      bind: () => ({
        tools: [],
        async invoke(name) {
          expect(name).toBe(googleCalendarReadToolName);
          world.reads.google++;
          const events = world.google;
          await world.hold.google;
          return {
            kind: "untrusted",
            source: "google-calendar",
            data: {
              observedAt: new Date().toISOString(),
              timeZone: zone,
              coverage: "unknown",
              hasMore: world.hasMore,
              truncated: false,
              events: events.map(({ title, start, endExclusive }) => ({
                status: "confirmed" as const,
                allDay: false,
                title,
                start,
                endExclusive,
              })),
            },
          };
        },
      }),
    },
    whatsappEnabled: () => world.whatsappEnabled,
    whatsappRead: async (tool, args) => {
      world.reads.whatsapp++;
      const messages = world.chats.map(({ id, text, at: time }) => ({
        id,
        chat_id: "nora",
        text,
        time,
        kind: "text",
        from_me: false,
      }));
      await ("chat_id" in args ? world.hold.chat : world.hold.whatsapp);
      const chat = { id: "nora", kind: "direct", name: "Nora" };
      if (tool === "search_messages") return { chats: [chat], messages };
      return { chats: args.actionable || !messages.length ? [] : [{ ...chat, messages }] };
    },
    backgroundReads: {
      unread: true,
      weather: false,
      open: async () => {
        throw new Error("Nothing here asks an operator");
      },
    },
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      beginLiveCapture: () => () => {},
      savedMemories: 0,
      get recallGrant() {
        return world.reads.refused;
      },
      recallBackground: async () => {
        world.reads.recall++;
        return world.memories.map((text) => ({ text }));
      },
      ownerCard: {
        current: () => world.card,
        refresh() {
          world.reads.card++;
          return refresh();
        },
      },
    },
  });
  closers.push(async () => {
    await runtime.close();
    gateway.closeAll();
  });

  const sessionId = "day";
  const http = (path: string, body: object, method = "POST") =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/${path}`, {
      method,
      headers: { "content-type": "application/json", "x-client-id": "phone" },
      body: JSON.stringify({ sessionId, ...body }),
    });
  let socket: Awaited<ReturnType<typeof openSocket>> | undefined;
  let voiceCallId = "";
  const shareCalendar = (events: typeof world.google, scope?: string) =>
    socket!.send({
      type: "call.calendar",
      sessionId,
      connectionEpoch: socket!.epoch,
      ...(scope && { scope }),
      events: events.map((event) => ({ allDay: false, ...event })),
    });
  const stopSharing = () =>
    socket!.send({
      type: "call.calendar",
      sessionId,
      connectionEpoch: socket!.epoch,
      shared: false,
    });
  const connectCall = async (again?: "recovery" | "enter" | "exit") => {
    if (again === "enter" || again === "exit")
      expect(gateway.setAnalysisMode("day", again === "enter")).toBe(true);
    let response;
    if (connect === "instant" && !again) {
      const warm = await http("connections", { sdp: "v=0\r\n", dcid: 4, surface: "android" });
      expect(warm.status).toBe(201);
      response = await http("connections/activate", {
        connectionEpoch: socket!.epoch,
        voiceCallId,
        ticketId: ((await warm.json()) as { ticketId: string }).ticketId,
        providerSessionId: `instant_${legs.length + 1}`,
        surface: "android",
      });
    } else
      response = await http("calls", {
        connectionEpoch: socket!.epoch,
        voiceCallId,
        sdp: "v=0\r\n",
        ...(again && again !== "recovery" && { analysisSwap: again }),
      });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("fallbackReason");
  };
  const leg = () => legs.at(-1)!;
  const open = async () => {
    socket = await openSocket(runtime.port!, {
      type: legs.length ? "resume" : "start",
      ...(legs.length && { afterSequence: 0 }),
      sessionId,
      provider: "openai",
      owner: "android",
      voiceCallId,
      clientId: "phone",
      callDevice: { kind: "phone", name: "Pixel", timeZone: zone },
      ...(calendarShared && { callCalendar: 1 }),
    });
  };
  return {
    world,
    covered,
    judged,
    logged,
    write,
    ledger,
    runtime,
    shareCalendar,
    stopSharing,
    setRefresh: (next: typeof refresh) => (refresh = next),
    connectCall,
    async call() {
      voiceCallId = crypto.randomUUID();
      await open();
      if (calendarShared) shareCalendar(world.google);
      await Bun.sleep(10);
      await connectCall();
    },
    /** The network drops for a moment and the phone picks the same call up again. */
    async reconnect() {
      socket!.close();
      await open();
    },
    /** Someone else takes the session, or gives it back. */
    handOver(owner: "operator" | "android") {
      runtime.appendEvent(sessionId, socket!.epoch, {
        eventId: crypto.randomUUID(),
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner },
      });
    },
    async hangUp(reason?: "media-recovery") {
      const response = await http(
        "calls",
        {
          connectionEpoch: socket!.epoch,
          voiceCallId,
          providerSessionId: leg().id,
          ...(reason && { reason }),
        },
        "DELETE",
      );
      expect(response.status).toBe(200);
      if (!reason) socket!.close();
    },
    /** She starts to speak, which is when an answer is due. Live sends words, not a voice event. */
    async speak() {
      leg().receive({
        type: "session.input_transcript.delta",
        delta: "So",
        start_ms: 0,
        end_ms: 200,
      });
      await Bun.sleep(60);
    },
    compact() {
      for (const usage_ratio of [0.92, 0.31])
        leg().receive({
          type: "session.usage.updated",
          usage: { seconds: 60 },
          context_window: { usage_ratio },
        });
    },
    async message(id: string, text: string, delivery?: "nudge") {
      world.chats.push({ id, text, at: new Date().toISOString() });
      await runtime.whatsappActivity(
        { chat_id: "nora", chat_kind: "direct", kinds: ["message"] },
        new Date().toISOString(),
        delivery,
      );
    },
    /** She hands work over. Returns what the operator is told. */
    async delegate(instruction: string) {
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId: leg().id,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
      });
      await until(() => asked.length > 0);
      return asked.splice(0).join("\n");
    },
    /** Everything the voice model was given so far on this leg. */
    given: () =>
      leg()
        .frames.map(({ content }) => content ?? "")
        .join("\n"),
    /** The frames since the last look. */
    take: () => leg().frames.splice(0),
  };
}
const words = (frames: readonly Frame[]) => frames.map(({ content }) => content ?? "").join("\n");

const fact = (text: string) => ({ authority: "source_reported" as const, text });

/** Lets the reads settle that an event started. */
const settled = () => Bun.sleep(80);

describe.each([
  ["sky", "direct"],
  ["sky", "instant"],
  ["marta", "direct"],
  ["marta", "instant"],
] as const)("a day that changes during a call with %s (%s)", (persona, connect) => {
  const es = persona === "marta";

  test("lunch moves, the milk is bought and a meeting is cancelled, all in silence", async () => {
    const day = await startDay({
      persona,
      connect,
      card: [fact("Photographs birds")],
    });
    await day.call();
    await settled();
    const start = day.given();
    for (const known of ["Photographs birds", "Lunch with Nora", "Oat milk", "Desk lamp"])
      expect(start).toContain(known);
    day.take();

    // Everything changes while nobody asks about it.
    setSystemTime(morning + 5 * 60_000);
    const [lunch] = day.world.google;
    day.world.google = [{ ...lunch!, start: at("15:00"), endExclusive: at("16:00") }];
    day.shareCalendar(day.world.google);
    day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [ ] Eggs\n");
    await day.message("m1", "Running late, see you at three");
    await settled();
    await day.speak();
    // The phone sends its calendar at most once a second.
    await until(() => (day.given().match(/Budget review/gu) ?? []).length > 0);

    const frames = day.take();
    expect(new Set(frames.map(({ type }) => type))).toEqual(new Set(["session.thinking.append"]));
    const update = words(frames);
    expect(update.match(/^- .*Lunch with Nora/gmu)).toEqual([
      expect.stringMatching(
        es
          ? /Ahora: .*15:00 – 16:00: Lunch.*antes: .*14:00/u
          : /Now: .*3:00\sPM – 4:00\sPM: Lunch.*was: .*2:00\sPM/u,
      ),
    ]);
    expect(update.match(/^- .*Budget review/gmu)).toEqual([
      expect.stringContaining(
        es ? "Cancelado o quitado del calendario" : "Cancelled or taken off the calendar",
      ),
    ]);
    expect(update).toContain(es ? "Hecho o quitado: [Groceries" : "Done or removed: [Groceries");
    expect(update).toContain("Running late, see you at three");
    for (const settledFact of ["Eggs", "Desk lamp", "telescope", "Photographs birds"])
      expect(update).not.toContain(settledFact);

    // The same day, looked at again, is no news.
    await day.speak();
    await day.speak();
    expect(day.take()).toEqual([]);
  });

  test("nothing is read, sent or stored while nobody speaks", async () => {
    const day = await startDay({ persona, connect });
    await day.call();
    await settled();
    await day.speak();
    day.take();
    const reads = structuredClone(day.world.reads);
    const writes = () =>
      day.ledger.database.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const before = writes();
    setSystemTime(morning + 45 * 60_000);
    await Bun.sleep(300);
    expect(day.world.reads).toEqual(reads);
    expect(writes()).toBe(before);
    expect(day.take()).toEqual([]);

    // The first word after the pause asks each distant source once, however long she talks.
    await day.speak();
    await day.speak();
    expect(day.world.reads.google).toBe(reads.google + 1);
    expect(day.world.reads.whatsapp).toBe(reads.whatsapp + 2);
    expect(writes()).toBe(before);
    // Only the time has changed.
    expect(day.take()).toHaveLength(1);
  });
});

test("the next call starts from the day as it is and is told what changed since", async () => {
  const day = await startDay();
  await day.call();
  await settled();
  await day.hangUp();

  setSystemTime(morning + 60 * 60_000);
  const [lunch] = day.world.google;
  day.world.google = [{ ...lunch!, start: at("15:00"), endExclusive: at("16:00") }];
  day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [ ] Eggs\n");
  await day.call();
  await settled();
  const [instructions, ...later] = day.take();
  expect(instructions!.content).not.toContain("Oat milk");
  expect(instructions!.content).not.toContain("Budget review");
  const changes = words(later);
  expect(changes).toContain("Changed since Bex's last call:");
  expect(changes.match(/Now: .*Lunch with Nora/gu)).toHaveLength(1);
  expect(changes.match(/Cancelled or taken off the calendar: .*Budget review/gu)).toHaveLength(1);
  expect(changes).toContain("Done or removed: [Groceries · Need Soon] Oat milk");
  expect(changes).not.toContain("Desk lamp");

  await day.hangUp();
  await day.call();
  await settled();
  expect(words(day.take())).not.toContain("Changed since");
});

test("midnight brings the new day into range and tells her the time", async () => {
  const day = await startDay({ calendarShared: false });
  setSystemTime(Date.parse(at("23:50")));
  day.world.google = [
    { title: "Late film", start: at("22:00"), endExclusive: at("23:55") },
    { title: "Standup", start: at("11:55", "2026-12-25"), endExclusive: at("12:10", "2026-12-25") },
  ];
  await day.call();
  await settled();
  expect(day.given()).not.toContain("Standup");
  day.take();
  setSystemTime(Date.parse(at("00:20", "2026-12-24")));
  await day.speak();
  const update = words(day.take());
  expect(update).toContain("December 24");
  expect(update).toMatch(/^- .*Standup$/mu);
  expect(update).not.toContain("New: ");
  expect(update).not.toContain("Late film");
});

test("the time she would give is never more than about two minutes old", async () => {
  const day = await startDay();
  await day.call();
  await settled();
  day.take();
  setSystemTime(Date.parse(at("09:03")));
  await day.speak();
  await day.speak();
  const [clock, ...more] = day.take();
  expect(clock?.content).toMatch(/^Local date and time now: Wednesday.* 9:03/u);
  expect(more).toEqual([]);
});

test("messages that were edited, answered or deleted stop being pending", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.chats = [
    { id: "a", text: "Lunch at two?", at: new Date().toISOString() },
    { id: "b", text: "Bring the blue scarf", at: new Date().toISOString() },
  ];
  await day.call();
  await settled();
  expect(day.given()).toContain("Lunch at two?");
  day.take();
  setSystemTime(morning + 10 * 60_000);
  day.world.chats = [{ ...day.world.chats[0]!, text: "Lunch at three?" }];
  await day.speak();
  const update = words(day.take());
  expect(update).toMatch(/Now: .*Lunch at three\? \(was: .*Lunch at two\?\)/u);
  expect(update).toMatch(/Read, answered or deleted: .*blue scarf/u);
});

test("a calendar that stops being shared is withdrawn at once and forgotten", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await until(() => day.given().includes("Pottery class"));
  day.take();
  day.stopSharing();
  await until(() => day.given().includes("No longer available"));
  expect(words(day.take())).not.toContain("Pottery class");
  await day.hangUp();
  await day.call();
  await settled();
  expect(day.given()).not.toContain("Pottery class");
});

test("work she hands over learns that the call has a calendar, not what is in it", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await until(() => day.given().includes("Pottery class"));
  const told = await day.delegate("Is my class still on?");
  expect(told).toContain("already has the calendar that this device shares");
  expect(told).not.toContain("Pottery");
  // Background would keep what she says next out of her memory.
  expect(told).not.toContain('"background"');
});

test("a calendar whose last event is cancelled is known to be empty", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await until(() => day.given().includes("Pottery class"));
  setSystemTime(morning + 5_000);
  day.shareCalendar([]);
  await until(() => day.given().includes("Cancelled"));
  expect(day.covered.at(-1)).toContain("calendar");
  expect(await day.delegate("So is my class off?")).toContain("already has the calendar");
});

test("a page that stops early does not vouch for what comes after it", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await settled();
  expect(day.covered.at(-1)).toContain("calendar");
  day.take();
  day.world.google = [{ title: "Interview", start: at("09:30"), endExclusive: at("09:50") }];
  day.world.hasMore = true;
  setSystemTime(morning + 5 * 60_000);
  await day.speak();
  const update = words(day.take());
  expect(update).toContain("Interview");
  expect(update).toContain("Not everything else was checked again.");
  expect(update).not.toContain("The rest still holds.");
  expect(day.covered.at(-1)).not.toContain("calendar");
});

test("the turn check sees the plans she was told, and none once they are withdrawn", async () => {
  const day = await startDay();
  await day.call();
  await settled();
  const [lunch] = day.world.google;
  day.world.google = [{ ...lunch!, start: at("15:00"), endExclusive: at("16:00") }];
  setSystemTime(morning + 5 * 60_000);
  day.shareCalendar(day.world.google);
  await until(() => day.given().includes("Cancelled"));
  await settled();
  day.judged.length = 0;
  await day.speak();
  await until(() => day.judged.length > 0);
  expect(day.judged.at(-1)).toEqual({
    current: [expect.stringMatching(/3:00.*Lunch with Nora/u)],
    gone: [
      expect.stringMatching(/14:00.*Lunch with Nora/u),
      expect.stringMatching(/4:00.*Budget review/u),
    ],
  });

  // Google no longer answers, and the phone stops sharing.
  day.world.google = [];
  day.stopSharing();
  await until(() => day.given().includes("No longer available"));
  await settled();
  day.judged.length = 0;
  await day.speak();
  await until(() => day.judged.length > 0);
  expect(JSON.stringify(day.judged)).not.toMatch(/Budget review/u);

  const log = day.logged.join("\n");
  expect(log).toContain('"turn.verdict"');
  expect(log).toContain('"ownerPlans":{"current":1,"gone":2}');
  expect(log).not.toMatch(/Lunch with Nora|Budget review|Desk lamp/u);
});

test("a look that finds nothing new publishes nothing", async () => {
  const day = await startDay();
  await day.call();
  await settled();
  await day.speak();
  day.take();
  const published = day.covered.length;
  setSystemTime(morning + 5 * 60_000);
  const { google } = day.world.reads;
  await day.speak();
  await settled();
  expect(day.world.reads.google).toBe(google + 1);
  expect(day.covered).toHaveLength(published);
});

test("work she hands over hears of no calendar once it is not shared", async () => {
  const day = await startDay();
  await day.call();
  day.stopSharing();
  await until(() => day.given().includes("No longer available"));
  expect(await day.delegate("Is my class still on?")).not.toContain("device shares");
});

describe("the profile card", () => {
  test.each(["direct", "instant"] as const)(
    "a cached one opens the call while its refresh runs, and only its changes follow (%s)",
    async (connect) => {
      const answer = Promise.withResolvers<OwnerCardRefresh>();
      const day = await startDay({
        connect,
        card: [fact("Photographs birds"), fact("Lives in Vigo")],
        refresh: () => answer.promise,
      });
      await day.call();
      expect(day.given()).toContain("Photographs birds");
      await settled();
      day.take();
      day.world.card = [fact("Photographs birds"), fact("Lives in Porto")];
      answer.resolve("fresh");
      await settled();
      const update = words(day.take());
      expect(update).toMatch(/New: .*Lives in Porto/u);
      expect(update).toMatch(/No longer current: .*Lives in Vigo/u);
      expect(update).not.toContain("Photographs birds");
    },
  );

  test("a first one arrives by itself, and an unreachable service takes nothing away", async () => {
    const answer = Promise.withResolvers<OwnerCardRefresh>();
    const cold = await startDay({ refresh: () => answer.promise });
    await cold.call();
    await settled();
    expect(cold.given()).toContain("Oat milk");
    cold.take();
    cold.world.card = [fact("Photographs birds")];
    answer.resolve("fresh");
    await settled();
    expect(words(cold.take())).toContain("Photographs birds");

    // The next call has it from the start, though the service is now out of reach.
    cold.setRefresh(async () => "unavailable");
    await cold.hangUp();
    await cold.call();
    await settled();
    expect(cold.given().split("Photographs birds")).toHaveLength(2);
  });

  test("a card that was withdrawn while the call starts never reaches it", async () => {
    const answer = Promise.withResolvers<OwnerCardRefresh>();
    const day = await startDay({
      card: [fact("Photographs birds")],
      refresh: () => answer.promise,
    });
    await day.call();
    await settled();
    day.take();
    day.world.card = [];
    answer.resolve("cleared");
    await settled();
    const update = words(day.take());
    expect(update).toContain("No longer available");
    expect(update).not.toContain("Photographs birds");
    day.compact();
    await settled();
    expect(words(day.take())).not.toContain("Photographs birds");
  });
});

test.each(["direct", "instant"] as const)(
  "a new media connection starts from what is true now and repeats nothing (%s)",
  async (connect) => {
    const day = await startDay({
      connect,
      card: [fact("Photographs birds")],
    });
    await day.call();
    await settled();
    day.write("Groceries.md", "## Need Soon\n- [ ] Eggs\n");
    await day.speak();
    expect(day.given()).toContain("Done or removed");
    await day.hangUp("media-recovery");
    await day.connectCall("recovery");
    await settled();
    const [instructions, ...later] = day.take();
    for (const known of ["Photographs birds", "Lunch with Nora", "Eggs"])
      expect(instructions!.content).toContain(known);
    expect(instructions!.content).not.toContain("Oat milk");
    expect(words(later)).not.toContain("Eggs");
    expect(words(later)).not.toContain("Changed since");
  },
);

test.each(["direct", "instant"] as const)(
  "what changes while she is in Analysis waits until she is back (%s)",
  async (connect) => {
    const day = await startDay({ connect, card: [fact("Photographs birds")] });
    await day.call();
    await settled();
    await day.connectCall("enter");
    await settled();
    const analysis = day.given();
    for (const known of ["Photographs birds", "Lunch with Nora", "Oat milk"])
      expect(analysis).not.toContain(known);
    day.take();

    setSystemTime(morning + 5 * 60_000);
    const [lunch] = day.world.google;
    day.world.google = [{ ...lunch!, start: at("15:00"), endExclusive: at("16:00") }];
    day.shareCalendar(day.world.google);
    day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [ ] Eggs\n");
    await day.message("m1", "Running late, see you at three");
    await day.speak();
    await settled();
    expect(words(day.take())).not.toMatch(/Lunch|Oat milk|Running late/u);

    await day.connectCall("exit");
    await settled();
    await day.speak();
    const back = day.given();
    for (const known of ["Photographs birds", "Running late", "Eggs", "Desk lamp"])
      expect(back).toContain(known);
    expect(back).toMatch(/3:00\sPM – 4:00\sPM: Lunch with Nora/u);
    day.take();
    await day.speak();
    expect(day.take()).toEqual([]);
  },
);

describe.each(["direct", "instant"] as const)("who hears about it (%s)", (connect) => {
  test("a public persona learns nothing private", async () => {
    const day = await startDay({
      persona: "kate-public",
      connect,
      card: [fact("Photographs birds")],
    });
    day.world.memories = ["Lives in Vigo"];
    day.world.chats = [{ id: "a", text: "Lunch at two?", at: new Date().toISOString() }];
    await day.call();
    await settled();
    await day.message("m1", "Running late");
    day.shareCalendar([]);
    setSystemTime(morning + 10 * 60_000);
    await day.speak();
    day.compact();
    await settled();
    expect(day.given()).not.toMatch(
      /Photographs|Vigo|Lunch|Budget|Oat milk|Desk lamp|telescope|Running late/u,
    );
    // The message itself was read for her other devices.
    expect(day.world.reads).toEqual({ google: 0, whatsapp: 1, card: 0, recall: 0, refused: 0 });
  });

  test("a late answer still reaches a phone that reconnected", async () => {
    const answer = Promise.withResolvers<void>();
    const day = await startDay({ connect, calendarShared: false });
    await day.call();
    await settled();
    day.take();
    setSystemTime(morning + 10 * 60_000);
    day.world.hold.google = answer.promise;
    day.world.google = [];
    await day.speak();
    await day.reconnect();
    answer.resolve();
    await settled();
    expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Lunch with Nora/u);
    day.compact();
    await settled();
    expect(words(day.take())).toContain("Desk lamp");
  });

  test("a late answer does not reach whoever took the session over", async () => {
    const answer = Promise.withResolvers<void>();
    const day = await startDay({ connect, calendarShared: false });
    await day.call();
    await settled();
    day.take();
    setSystemTime(morning + 10 * 60_000);
    day.world.hold.google = answer.promise;
    day.world.google = [];
    await day.speak();
    await day.message("m1", "Bring the blue scarf", "nudge");
    const { recall } = day.world.reads;
    day.handOver("operator");
    day.handOver("android");
    answer.resolve();
    await settled();
    day.world.memories = ["Lives in Vigo"];
    await day.message("m2", "Running late");
    day.compact();
    await day.speak();
    await settled();
    const heard = day.take().filter(({ content }) => !content?.includes("blue scarf"));
    expect(words(heard)).not.toMatch(/Lunch|Running late|Desk lamp|Vigo/u);
    expect(day.world.reads.recall).toBe(recall);
  });

  test("a message waiting for a quiet moment is only read out to whoever it was for", async () => {
    const day = await startDay({ connect, calendarShared: false });
    await day.call();
    await settled();
    const aloud = () =>
      words(day.take().filter(({ type }) => type === "session.commentary.append"));
    await day.message("m1", "Running late", "nudge");
    expect(aloud()).toBe("");
    setSystemTime(morning + 1_000);
    await Bun.sleep(150);
    expect(aloud()).toContain("Running late");

    await day.message("m2", "Bring the blue scarf", "nudge");
    day.handOver("operator");
    day.handOver("android");
    setSystemTime(morning + 2_000);
    await Bun.sleep(150);
    expect(aloud()).toBe("");
  });
});

test("memories go when the memory service turns this daemon away", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.memories = ["Lives in Vigo"];
  await day.call();
  await settled();
  expect(day.given()).toContain("Lives in Vigo");
  day.take();
  day.world.reads.refused++;
  day.world.memories = [];
  await day.speak();
  day.compact();
  await settled();
  const after = words(day.take());
  expect(after).toContain("Desk lamp");
  expect(after).not.toContain("Vigo");
});

test("a calendar that is no longer chosen is dropped without quoting it", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  const pottery = { title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") };
  const choir = { title: "Choir", start: at("20:00"), endExclusive: at("21:00") };
  const drinks = { title: "Drinks", start: at("22:00"), endExclusive: at("23:00") };
  const [both, one] = ["0123456789abcdef", "fedcba9876543210"];
  day.shareCalendar([pottery, choir, drinks], both);
  await until(() => day.given().includes("Pottery class"));
  day.take();
  day.shareCalendar([choir, drinks], one);
  await until(() => day.given().includes("This replaces everything earlier"));
  expect(words(day.take())).not.toMatch(/Pottery|Cancelled/u);
  // The same calendars again, with one plan less.
  day.shareCalendar([choir], one);
  await until(() => day.given().includes("Drinks"));
  expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Drinks/u);
});

test("a message that comes in during an unfinished read is kept, and a deleted one is not", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.chats = [{ id: "a", text: "Bring the blue scarf", at: new Date().toISOString() }];
  await day.call();
  await settled();
  day.take();
  const answer = Promise.withResolvers<void>();
  day.world.hold.whatsapp = answer.promise;
  setSystemTime(morning + 10 * 60_000);
  await day.speak();
  day.world.chats = [];
  setSystemTime(morning + 10 * 60_000 + 1_000);
  await day.message("m1", "Running late");
  expect(words(day.take())).toContain("Running late");
  answer.resolve();
  await settled();
  expect(words(day.take())).not.toContain("Running late");

  // Nora deletes it, which only the next look can tell.
  day.world.hold = {};
  day.world.chats = [];
  setSystemTime(morning + 20 * 60_000);
  await day.speak();
  expect(words(day.take())).toMatch(/Read, answered or deleted: .*Running late/u);
  day.compact();
  await settled();
  expect(words(day.take())).not.toMatch(/Running late|scarf/u);
  await day.hangUp("media-recovery");
  await day.connectCall("recovery");
  await settled();
  expect(words(day.take())).not.toMatch(/Running late|scarf/u);
});

const lookUp = async (change: (day: Awaited<ReturnType<typeof startDay>>) => void) => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await settled();
  day.take();
  setSystemTime(morning + 10 * 60_000);
  const chat = Promise.withResolvers<void>();
  day.world.hold.chat = chat.promise;
  const message = day.message("m1", "Running late", "nudge");
  await Bun.sleep(5);
  change(day);
  setSystemTime(morning + 10 * 60_000 + 1_000);
  await day.speak();
  chat.resolve();
  await message;
  setSystemTime(morning + 10 * 60_000 + 2_000);
  await Bun.sleep(150);
  return day;
};

describe("a message that changes while it is being looked up", () => {
  test("stays deleted, unspoken and out of the phone's inbox", async () => {
    const day = await lookUp(({ world }) => (world.chats = []));
    expect(words(day.take())).not.toContain("Running late");
    expect(day.ledger.phoneErrands.getInboxSnapshot().unreadCount).toBe(0);
  });

  test("is told as it reads now", async () => {
    const day = await lookUp(({ world }) => {
      world.chats = [{ id: "m1", text: "Almost there", at: new Date().toISOString() }];
    });
    const aloud = day.take().filter(({ type }) => type === "session.commentary.append");
    expect(words(aloud)).toContain("Almost there");
    expect(words(aloud)).not.toContain("Running late");
  });
});

test("a message found before WhatsApp was turned off is not told once it is on again", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await settled();
  // One waits for a quiet moment, another is still being looked up.
  await day.message("m1", "Bring the blue scarf", "nudge");
  const chat = Promise.withResolvers<void>();
  day.world.hold.chat = chat.promise;
  setSystemTime(morning + 500);
  const message = day.message("m2", "Running late", "nudge");
  await Bun.sleep(5);
  day.world.whatsappEnabled = false;
  await day.speak();
  expect(words(day.take())).toContain("No longer available");

  // Both are read by now, so only what was found before could still bring them up.
  day.world.chats = [];
  day.world.whatsappEnabled = true;
  day.world.hold = {};
  setSystemTime(morning + 1_000);
  await day.message("m3", "Parking now");
  chat.resolve();
  await message;
  setSystemTime(morning + 2_000);
  await Bun.sleep(150);
  const later = words(day.take());
  expect(later).toContain("Parking now");
  expect(later).not.toMatch(/scarf|Running late/u);
});

test("a new message brings back none that were withdrawn or are out of date", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await settled();
  await day.message("m1", "Bring the blue scarf");
  day.world.whatsappEnabled = false;
  await day.speak();
  expect(words(day.take())).toContain("No longer available");
  day.world.whatsappEnabled = true;
  setSystemTime(morning + 1_000);
  await day.message("m2", "Running late");
  const update = words(day.take());
  expect(update).toContain("Running late");
  expect(update).not.toContain("blue scarf");

  // The first look after the compaction fails, and a message comes in.
  const inbox = Promise.withResolvers<void>();
  day.world.hold.whatsapp = inbox.promise;
  setSystemTime(morning + 10 * 60_000);
  day.compact();
  await day.message("m3", "Parking now");
  const later = words(day.take());
  expect(later).toContain("Parking now");
  expect(later).not.toContain("Running late");
  const told = await day.delegate("Read me my messages");
  inbox.resolve();
  expect(told).toContain("Parking now");
  expect(told).not.toContain("Running late");
});

test("messages are looked up again when Analysis cut the first look short", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.chats = [{ id: "a", text: "Bring the blue scarf", at: new Date().toISOString() }];
  const inbox = Promise.withResolvers<void>();
  day.world.hold.whatsapp = inbox.promise;
  await day.call();
  await day.connectCall("enter");
  await day.connectCall("exit");
  await settled();
  expect(day.given()).not.toContain("blue scarf");
  day.world.hold = {};
  setSystemTime(morning + 10 * 60_000);
  await day.speak();
  expect(day.given()).toContain("blue scarf");
});

test("a list taken off Home while she is in Analysis is gone when she is back", async () => {
  const day = await startDay();
  await day.call();
  await settled();
  await day.connectCall("enter");
  await settled();
  day.take();
  day.write("Home.md", "# Home\n![[Shopping]]\n");
  await day.connectCall("exit");
  await settled();
  expect(day.given()).toContain("Desk lamp");
  expect(day.given()).not.toMatch(/Oat milk|Eggs/u);
});

test("what her phone showed last is what the next call is compared with", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await until(() => day.given().includes("Pottery class"));
  await day.hangUp();
  await day.call();
  await settled();
  expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Pottery class/u);
});
