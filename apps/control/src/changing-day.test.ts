import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { OpenAiLiveGateway, openAiPrompts } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone } from "./brain-driver-daemon.ts";
import { task as typedTask } from "./brain-driver-fixture.ts";
import { googleCalendarRead, googleCalendarReadToolName } from "./google-calendar-read.ts";
import type { OwnerCardEntries, OwnerCardRefresh } from "./hindsight-collective.ts";
import { Ledger } from "./ledger.ts";
import { LiveContextBriefingBuilder } from "./live-context-briefing.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { calendarCoverage } from "./personal-read-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { FakeOperator, operatorFinish, operatorReply } from "./runtime-fixture.ts";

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

/** The looks at her day that are under way, without the ones that a test holds back. */
const looks = new Set<Promise<void>>();
function trackLooks() {
  const { read } = LiveContextBriefingBuilder.prototype;
  const spy = spyOn(LiveContextBriefingBuilder.prototype, "read");
  spy.mockImplementation(function (this: LiveContextBriefingBuilder, ...args) {
    const tasks = read.apply(this, args);
    for (const [source, task] of tasks) {
      if (source === "card" || source === "calendar") continue;
      looks.add(task);
      void task.then(() => looks.delete(task));
    }
    return tasks;
  });
  closers.push(() => {
    spy.mockRestore();
    looks.clear();
  });
}
/**
 * Every note has been read and the voice model told what it says. A call opens without waiting for
 * a note that the disk is slow to give, so what is in one may also follow right after the opening.
 */
const notesRead = async () => {
  while (looks.size) await Promise.all(looks);
};

/** One private phone call on the production paths. Only the far ends are synthetic. */
async function startDay(
  options: {
    persona?: "sky" | "marta" | "kate-public";
    card?: OwnerCardEntries;
    refresh?: () => Promise<OwnerCardRefresh>;
    calendarShared?: boolean;
    calendarLookup?: boolean;
    /** Her phone also answers the phone line, so a caller can come up on her session. */
    isPhoneLine?: boolean;
    /** What a look into the opening hours for a plan of hers replies. */
    visitReply?: () => string;
  } = {},
) {
  const { persona = "sky", calendarShared = true, isPhoneLine = false } = options;
  setSystemTime(morning);
  trackLooks();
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
    /** Google does not answer. */
    isGoogleAway: false,
    google: [
      { title: "Lunch with Nora", start: at("14:00"), endExclusive: at("15:00") },
      { title: "Budget review", start: at("16:00"), endExclusive: at("17:00") },
    ],
    /** The titles that Google has marked as free. The phone does not say so. */
    free: [] as string[],
    /** Google has more events than it gave. */
    hasMore: false,
    chats: [] as Chat[],
    whatsappEnabled: true,
    /** Holds an answer back until it settles. */
    hold: {} as {
      google?: Promise<void>;
      whatsapp?: Promise<void>;
      chat?: Promise<void>;
      recall?: Promise<void>;
    },
    memories: [] as string[],
    card: options.card ?? [],
    reads: { google: 0, whatsapp: 0, card: 0, recall: 0, refused: 0 },
  };
  let refresh = options.refresh ?? (async () => "unchanged" as const);

  const settings = { ...DEFAULT_VOICE_SETTINGS, persona_id: persona };
  const ledger = new Ledger(":memory:", settings);
  // Only a session from before public personas left the owner's settings can have one.
  const earlier = persona === "kate-public";
  if (earlier) ledger.startSessionConnection("day", "openai", "android", settings, "phone-a");
  if (isPhoneLine) {
    const line = ledger.phoneLineSettings();
    ledger.setPhoneLineSettings(line.revision, { ...line, fullLineDeviceId: "phone-a" });
  }
  const legs: { id: string; frames: Frame[]; receive: (event: object) => void }[] = [];
  const asked: string[] = [];
  /** What the voice model's handoffs came to. */
  const handedOver: string[] = [];
  let checks = 0;
  /** Holds the judge's answer back until it settles. */
  let judged: Promise<void> | undefined;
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
    timing: { userTurnGapMs: 20, delegatedTurnGapMs: 20, idleNudgeQuietMs: 60 },
    onFunctionCall: ({ name }) => void handedOver.push(name),
    onError() {},
    onContextCompacted: (event) => runtime.handleOpenAiContextCompacted(event),
    onSceneSpeechStarted: (edge) => runtime.sceneSpeechStarted(edge),
    onMemoryRecall: (turn) => runtime.handleOpenAiMemoryRecall(turn),
    fetch: async (url, init) => {
      if (String(url).endsWith("/decisions") && String(init?.body).includes('"settled_by"')) {
        await judged;
        return Response.json({
          answers: [
            { choice: "delegate", confidence: 0.95 },
            { choice: "todays_plans", confidence: 0.8 },
          ],
        });
      }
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
        },
        send: (raw) => void leg.frames.push(JSON.parse(raw) as Frame),
        close() {},
      };
    },
  });
  /** Each time the turn check was told what she already knows. */
  const covered: Array<readonly string[] | undefined> = [];
  /** What of the owner's things the voice model was told, and as whose words. */
  const labels: { brief: string; trust: unknown; sources: unknown }[] = [];
  const addBackground = gateway.addBackground.bind(gateway);
  gateway.addBackground = (told) => {
    const { brief, trust, sources } = told;
    if (brief) labels.push({ brief, trust, sources });
    return addBackground(told);
  };
  const setCoverage = gateway.setOwnerBriefingCoverage.bind(gateway);
  gateway.setOwnerBriefingCoverage = (call, areas) => {
    covered.push(areas);
    setCoverage(call, areas);
  };
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators,
    openAiRealtime: gateway,
    authenticate: () => ({ kind: "device", deviceId: "phone-a" }),
    dashboardRead: () => vault,
    googleCalendarRead: {
      bind: () => ({
        tools: options.calendarLookup
          ? googleCalendarRead("fixture@example.invalid", async () => ({})).bind(() => true).tools
          : [],
        async invoke(name) {
          expect(name).toBe(googleCalendarReadToolName);
          world.reads.google++;
          const events = world.google;
          await world.hold.google;
          if (world.isGoogleAway) return { kind: "unavailable", reason: "test" };
          return {
            kind: "untrusted",
            source: "google-calendar",
            data: {
              observedAt: new Date().toISOString(),
              timeZone: zone,
              coverage: "unknown",
              ...calendarCoverage,
              hasMore: world.hasMore,
              truncated: false,
              events: events.map(({ title, start, endExclusive }) => ({
                status: "confirmed" as const,
                availability: world.free.includes(title) ? ("free" as const) : ("busy" as const),
                responseStatus: null,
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
      visits: !!options.visitReply,
      open: async ({ kind }) => {
        if (kind !== "visit") throw new Error("Nothing here asks an operator");
        const operator = new FakeOperator();
        const { dispatch } = operator;
        operator.dispatch = (action) => {
          queueMicrotask(() => {
            operatorReply(operator, "reply", options.visitReply!());
            operatorFinish(operator, "done");
          });
          return dispatch.call(operator, action);
        };
        return { operator, close: async () => {} };
      },
    },
    hindsight: {
      bind: () => ({
        tools: [],
        invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
      }),
      spoke() {},
      savedMemories: 0,
      get recallGrant() {
        return world.reads.refused;
      },
      recallBackground: async () => {
        world.reads.recall++;
        await world.hold.recall;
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
  // Files and sockets take the time they need, and the call's own timers go by only when asked.
  const timers = stoppedClock();
  closers.push(() => timers[Symbol.dispose]());

  const sessionId = "day";
  const http = (path: string, body: object, method = "POST") =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/${path}`, {
      method,
      headers: { "content-type": "application/json", "x-client-id": "phone" },
      body: JSON.stringify({ sessionId, ...body }),
    });
  let socket: Awaited<ReturnType<typeof openSocket>> | undefined;
  let voiceCallId = "";
  type Shared = (typeof world.google)[number] & {
    responseStatus?: "accepted" | "declined";
    availability?: "busy" | "free";
  };
  const shareCalendar = (events: Shared[], scope?: string) =>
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
  /** Who is on the line, if the call is on the phone line. */
  let caller: object = {};
  const connectCall = async (again?: "recovery" | "enter" | "exit") => {
    if (again === "enter" || again === "exit")
      expect(gateway.setAnalysisMode("day", again === "enter")).toBe(true);
    const response = await http("calls", {
      connectionEpoch: socket!.epoch,
      voiceCallId,
      sdp: "v=0\r\n",
      ...caller,
      ...(again && again !== "recovery" && { analysisSwap: again }),
    });
    expect(response.status).toBe(200);
  };
  const leg = () => legs.at(-1)!;
  /** Lets time go by on the call, with what an event started and what the notes say by now. */
  const settled = async (ms = 80) => {
    await timers.pass(ms, socket!.socket);
    await notesRead();
  };
  /** Everything the voice model was given so far on this leg. */
  const given = () =>
    leg()
      .frames.map(({ content }) => content ?? "")
      .join("\n");
  const open = async () => {
    socket = await openSocket(runtime.port!, {
      type: legs.length || earlier ? "resume" : "start",
      afterSequence: 0,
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
    /** Whose words the update was that says this, and what it drew on. */
    labelled: (text: string) => labels.find(({ brief }) => brief.includes(text)),
    write,
    ledger,
    runtime,
    shareCalendar,
    stopSharing,
    setRefresh: (next: typeof refresh) => (refresh = next),
    connectCall,
    settled,
    /** Without a number it is the owner who calls, in the app. */
    async call(callerNumber?: string) {
      caller = callerNumber
        ? { sessionChannel: "phone_call", callDirection: "inbound", callerNumber }
        : {};
      voiceCallId = crypto.randomUUID();
      await open();
      if (calendarShared) shareCalendar(world.google);
      await settled(10);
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
    /** The assistant ends the call. It closes once her goodbye is out. */
    endCall: () =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId: leg().id,
        providerCallId: crypto.randomUUID(),
        name: "end_voice_call",
        reason: "Goodbye",
      }),
    /** She starts to speak, which is when an answer is due. Live sends words, not a voice event. */
    async speak() {
      leg().receive({
        type: "session.input_transcript.delta",
        delta: "So",
        start_ms: 0,
        end_ms: 200,
      });
      await settled(60);
    },
    /** The voice model hands over, so notes wait until it has begun to answer. */
    handsOver: () =>
      leg().receive({
        type: "session.delegation.created",
        delegation: { id: `item_${++checks}`, type: "delegation", target: "client" },
      }),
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
    /**
     * She asks for a check of today's plans and the voice model hands it over. `meanwhile` happens
     * before the judge answers. Returns what became of it.
     */
    async check(text: string, meanwhile: () => void) {
      const { promise, resolve } = Promise.withResolvers<void>();
      judged = promise;
      leg().receive({
        type: "session.input_transcript.delta",
        delta: text,
        start_ms: 0,
        end_ms: 900,
      });
      leg().receive({
        type: "session.delegation.created",
        delegation: { id: `item_${++checks}`, type: "delegation", target: "client" },
      });
      await settled(60);
      meanwhile();
      await settled(60);
      resolve();
      await settled(60);
      return handedOver.splice(0);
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
    /** The owner types in the app during the call. Returns what the operator is told. */
    async type(instruction: string) {
      const id = crypto.randomUUID();
      socket!.send({ ...typedTask(sessionId, socket!.epoch, id, instruction), source: "android" });
      await until(() => asked.length > 0);
      return asked.splice(0).join("\n");
    },
    /** A plan she tells of is held against the opening hours of the place, until the look is over. */
    looksInto: (conversation: string) =>
      runtime.handleOpenAiVisit({
        voiceSessionId: sessionId,
        providerSessionId: leg().id,
        conversation: () => conversation,
        said: conversation,
      }),
    /** The voice model has a quiet look taken at what the conversation is about. */
    async wonder(instruction: string) {
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId: leg().id,
        providerCallId: crypto.randomUUID(),
        name: "prepare_context",
        instruction,
      });
    },
    given,
    /** Lets time go by until the voice model was given this. */
    async told(text: string) {
      for (let waited = 0; !given().includes(text); waited += 50) {
        if (waited > 5_000) throw new Error(`Never told: ${text}`);
        await settled(50);
      }
    },
    /** The frames since the last look. */
    take: () => leg().frames.splice(0),
  };
}
const words = (frames: readonly Frame[]) => frames.map(({ content }) => content ?? "").join("\n");

const fact = (text: string) => ({ authority: "source_reported" as const, text });

describe.each(["sky", "marta"] as const)("a day that changes during a call with %s", (persona) => {
  const es = persona === "marta";

  test("an event marked as free is told once, though the phone shares it without that", async () => {
    const day = await startDay({ persona });
    day.world.free = ["Lunch with Nora"];
    await day.call();
    await day.settled();
    await day.speak();
    // The phone's calendar can only come after this.
    await day.message("m1", "See you there");
    await day.told("See you there");
    const mark = es ? "(marcado como libre)" : "(marked as free)";
    const told = day.given().replaceAll("\\n", "\n");
    expect(told.match(/Lunch with Nora.*/gu)).toEqual([`Lunch with Nora ${mark}`]);
  });

  test("lunch moves, the milk is bought and a meeting is cancelled, all in silence", async () => {
    const day = await startDay({
      persona,
      card: [fact("Photographs birds")],
    });
    await day.call();
    await day.settled();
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
    await day.settled();
    await day.speak();
    // The phone sends its calendar at most once a second.
    await day.told("Budget review");

    const frames = day.take();
    expect(new Set(frames.map(({ type }) => type))).toEqual(new Set(["session.thinking.append"]));
    const update = words(frames);
    expect(update.match(/^- .*Lunch with Nora/gmu)).toEqual([
      expect.stringMatching(
        es
          ? /Cambiado a: .*15:00 – 16:00: Lunch.*antes: .*14:00/u
          : /Changed to: .*3:00\sPM – 4:00\sPM: Lunch.*was: .*2:00\sPM/u,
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
    const day = await startDay({ persona });
    await day.call();
    await day.settled();
    await day.speak();
    day.take();
    const reads = structuredClone(day.world.reads);
    const writes = () =>
      day.ledger.database.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const before = writes();
    setSystemTime(morning + 45 * 60_000);
    await day.settled(300);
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
  await notesRead();
  await day.hangUp();

  setSystemTime(morning + 60 * 60_000);
  const [lunch] = day.world.google;
  day.world.google = [{ ...lunch!, start: at("15:00"), endExclusive: at("16:00") }];
  day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [ ] Eggs\n");
  await day.call();
  await notesRead();
  const [instructions, ...later] = day.take();
  expect(instructions!.content).not.toContain("Oat milk");
  expect(instructions!.content).not.toContain("Budget review");
  const changes = words(later);
  expect(changes).toContain("Changed since Bex's last call:");
  expect(changes.match(/Changed to: .*Lunch with Nora/gu)).toHaveLength(1);
  expect(changes.match(/Cancelled or taken off the calendar: .*Budget review/gu)).toHaveLength(1);
  expect(changes).toContain("Done or removed: [Groceries · Need Soon] Oat milk");
  // The list that stayed the same is told once, in the opening or after it, and never as a change.
  expect(words([instructions!, ...later]).split("Desk lamp")).toHaveLength(2);
  for (const { content = "" } of later)
    expect(content.split("Changed since Bex's last call:")[1] ?? "").not.toContain("Desk lamp");

  await day.hangUp();
  await day.call();
  await notesRead();
  expect(words(day.take())).not.toContain("Changed since");
});

test("the next call knows what moved or was cancelled in the one before, for that day", async () => {
  const day = await startDay();
  const [lunch, pottery] = [
    { title: "Lunch", start: at("14:00"), endExclusive: at("15:00") },
    { title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") },
  ];
  day.world.google = [];
  await day.call();
  day.shareCalendar([lunch, pottery]);
  await day.told("Pottery class");
  const lunchAt3 = { ...lunch, start: at("15:00"), endExclusive: at("16:00") };
  day.shareCalendar([lunchAt3]);
  await day.told("Cancelled");
  // Bex still says goodbye after the assistant has ended the call.
  await day.endCall();
  await day.speak();
  expect(day.given()).not.toContain("No longer available");
  await day.hangUp();

  const again = async (events: (typeof lunch)[]) => {
    await day.call();
    day.shareCalendar(events);
    await day.told("Lunch");
    await day.settled(150);
    return day.given();
  };
  const told =
    /earlier today, before this call:\n- Changed to: .*15:00.*Lunch.*\n- Cancelled.*Pottery class/u;
  expect(await again([lunchAt3])).toMatch(told);
  await day.hangUp();
  // It goes on to the call after that one, until sharing ends or the day does.
  expect(await again([lunchAt3])).toMatch(told);
  await day.hangUp();
  setSystemTime(Date.parse(at("09:00", "2026-12-24")));
  expect(await again([lunchAt3])).not.toContain("before this call");
});

test("sharing that stops while the call is ending leaves nothing for the next one", async () => {
  const day = await startDay();
  day.world.google = [];
  const lunch = { title: "Lunch", start: at("14:00"), endExclusive: at("15:00") };
  const pottery = { title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") };
  await day.call();
  day.shareCalendar([lunch, pottery]);
  await day.told("Pottery class");
  day.shareCalendar([lunch]);
  await day.told("Cancelled");
  await day.endCall();
  day.stopSharing();
  await day.told("No longer available");
  await day.hangUp();

  await day.call();
  day.shareCalendar([lunch]);
  await day.told("Lunch");
  await day.settled(150);
  expect(day.given()).not.toContain("Pottery class");
});

test("midnight brings the new day into range and tells her the time", async () => {
  const day = await startDay({ calendarShared: false });
  setSystemTime(Date.parse(at("23:50")));
  day.world.google = [
    { title: "Late film", start: at("22:00"), endExclusive: at("23:55") },
    { title: "Standup", start: at("11:55", "2026-12-25"), endExclusive: at("12:10", "2026-12-25") },
  ];
  await day.call();
  await day.settled();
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

test("the time she would give is never more than about a minute old", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  day.take();
  setSystemTime(Date.parse(at("09:03")));
  await day.speak();
  await day.speak();
  const [clock, ...more] = day.take();
  expect(clock?.content).toMatch(/^Local date and time now: Wednesday.* 9:03/u);
  expect(more).toEqual([]);
  setSystemTime(Date.parse(at("09:03")) + 50_000);
  await day.speak();
  expect(day.take()).toEqual([]);
  setSystemTime(Date.parse(at("09:04")));
  await day.speak();
  expect(words(day.take())).toMatch(/^Local date and time now: Wednesday.* 9:04/u);
});

test("the clock says how long is left until today's plans, and follows one that moves", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  const clock = () => day.take().find(({ content }) => content?.startsWith("Local date"))?.content;
  await day.speak();
  expect(clock()).toContain("Until 14:00 it is 5 h 0 min.");

  setSystemTime(Date.parse(at("09:04")));
  await day.speak();
  const before = clock();
  expect(before).toContain("Until 14:00 it is 4 h 56 min. Until 16:00 it is 6 h 56 min.");
  expect(before).not.toContain("Nora");

  // The phone may share again after a second.
  await day.settled(1_050);
  day.shareCalendar([{ ...day.world.google[0]!, start: at("15:30"), endExclusive: at("16:45") }]);
  await day.settled();
  // Before Bex asks: the change, that it is news to her, and the time that is left now.
  const told = words(day.take());
  expect(told).toContain("Bex may not know yet");
  expect(told).toContain("Until 15:30 it is 6 h 26 min.");
  expect(told.indexOf("Changed to:")).toBeLessThan(told.indexOf("Until 15:30"));
  expect(told).not.toContain("Until 14:00");

  day.stopSharing();
  await day.settled();
  expect(clock()).toMatch(/ 9:04(?!.*Until)/u);
});

test("the phone's own calendar says what Bex declined, and no time is counted down to it", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  const lunch = { title: "Lunch", start: at("14:00"), endExclusive: at("15:00") };
  const pottery = { title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") };
  const errand = { title: "Errands", start: at("20:00"), endExclusive: at("21:00") };
  const rest = [
    { ...errand, availability: "free" as const },
    { title: "Late film", start: at("22:00"), endExclusive: at("23:30") },
  ];
  day.shareCalendar([
    { ...lunch, responseStatus: "accepted", availability: "busy" },
    { ...pottery, responseStatus: "declined" },
    ...rest,
  ]);
  await day.told("Pottery class");
  await day.speak();
  const told = words(day.take());
  expect(told.match(/(?<=· )(?:Lunch|Pottery|Errands|Late).*/gu)).toEqual([
    "Lunch",
    "Pottery class (invitation declined)",
    "Errands (marked as free)",
    "Late film",
  ]);
  expect(told).toContain("Until 14:00 it is 5 h 0 min. Until 22:00 it is 13 h 0 min. This");

  // The phone may share again after a second.
  await day.settled(1_050);
  day.shareCalendar([lunch, { ...pottery, responseStatus: "accepted" }, ...rest]);
  await day.told("Until 18:00 it is 9 h 0 min.");
  expect(words(day.take())).toMatch(
    /Changed to: .*Pottery class \(was: .*Pottery class \(invitation declined/u,
  );
});

test.each(["is in Google too", "is only on the phone"])(
  "what Bex accepted is not declined because another calendar says so (%s)",
  async (where) => {
    const day = await startDay();
    const lunch = { title: "Lunch", start: at("14:00"), endExclusive: at("15:00") };
    day.world.google = where === "is in Google too" ? [lunch] : [];
    await day.call();
    day.shareCalendar([
      { ...lunch, responseStatus: "accepted" },
      { ...lunch, responseStatus: "declined" },
      { title: "Late film", start: at("22:00"), endExclusive: at("23:30") },
    ]);
    await day.told("Late film");
    await day.speak();
    const told = words(day.take());
    expect(told).toContain("Until 14:00 it is 5 h 0 min.");
    expect(told).not.toContain("declined");
  },
);

test("a time that Google already moved is not counted down to from the phone's older copy", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  day.world.google = [{ ...day.world.google[0]!, start: at("15:30"), endExclusive: at("16:45") }];
  setSystemTime(Date.parse(at("09:03")));
  await day.speak();
  await day.settled();
  expect(words(day.take())).toMatch(/Lunch with Nora \(was: /u);
  setSystemTime(Date.parse(at("09:05")));
  await day.speak();
  const told = words(day.take());
  expect(told).toContain("9:05");
  expect(told).not.toContain("Until 14:00");
});

test("whoever takes the session does not get the time left until her plans", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  await day.settled(1_050);
  day.handOver("operator");
  day.handOver("android");
  day.take();
  day.shareCalendar([{ ...day.world.google[0]!, start: at("18:00"), endExclusive: at("19:00") }]);
  await day.settled();
  expect(words(day.take())).not.toContain("Until");
});

test("a compacted call hears again how long is left", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  await day.speak();
  day.take();
  day.compact();
  await day.settled();
  setSystemTime(morning + 5_000);
  await day.speak();
  expect(words(day.take())).toContain("Until 14:00 it is 5 h 0 min.");
});

test("a day that begins right after she was told the time is told at once", async () => {
  const day = await startDay();
  setSystemTime(Date.parse(at("23:59")));
  await day.call();
  await day.settled();
  day.take();
  setSystemTime(Date.parse(at("00:00", "2026-12-24")));
  await day.speak();
  expect(words(day.take())).toContain("December 24");
});

test("messages that were edited, answered or deleted stop being pending", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.chats = [
    { id: "a", text: "Lunch at two?", at: new Date().toISOString() },
    { id: "b", text: "Bring the blue scarf", at: new Date().toISOString() },
  ];
  await day.call();
  await day.settled();
  expect(day.given()).toContain("Lunch at two?");
  day.take();
  setSystemTime(morning + 10 * 60_000);
  day.world.chats = [{ ...day.world.chats[0]!, text: "Lunch at three?" }];
  await day.speak();
  const update = words(day.take());
  expect(update).toMatch(/Changed to: .*Lunch at three\? \(was: .*Lunch at two\?\)/u);
  expect(update).toMatch(/Read, answered or deleted: .*blue scarf/u);
});

test("a calendar that stops being shared is withdrawn at once and forgotten", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await day.told("Pottery class");
  day.take();
  day.stopSharing();
  await day.told("No longer available");
  expect(words(day.take())).not.toContain("Pottery class");
  await day.hangUp();
  await day.call();
  await day.settled();
  expect(day.given()).not.toContain("Pottery class");
});

test("a check of today's plans rests on what they are when it is answered", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  const pottery = (from: string, to: string) =>
    day.shareCalendar([{ title: "Pottery class", start: at(from), endExclusive: at(to) }]);
  pottery("18:00", "19:00");
  await day.told("Pottery class");
  day.take();

  // The daemon passes on one calendar a second.
  await day.settled(1_050);

  const answer = openAiPrompts("en").knownPlans;
  expect(await day.check("Is pottery still at six?", () => pottery("19:30", "20:30"))).toEqual([]);
  const told = words(day.take());
  expect(told.indexOf("Changed to: 2026-12-23 19:30")).toBeGreaterThan(-1);
  expect(told.indexOf(answer)).toBeGreaterThan(told.indexOf("Changed to: 2026-12-23 19:30"));

  expect(await day.check("And is it still on?", day.stopSharing)).toEqual(["delegate_to_operator"]);
  const ended = day.take();
  expect(words(ended)).not.toContain(answer);
  // The calendar is in her instructions, so what takes it back has to weigh as much.
  expect(ended.find(({ content }) => content?.includes("No longer available"))?.type).toBe(
    "session.instructions.append",
  );
  expect(await day.delegate("Is my class still on?")).toContain("stopped sharing its calendar");
});

/** Among what the work can look in by itself. */
const SHARED = "own tools (calendar shared with the call";

test("work handed over can check the calendar that the voice has directly", async () => {
  const day = await startDay({ calendarShared: false, calendarLookup: true });
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  await day.told("Lunch with Nora");
  const told = await day.delegate("Am I free this afternoon?");
  expect(told).not.toContain("for-voice");
  expect(told).toContain("Out of reach: mail and notes, so what is there is unknown here");
  expect(told).toContain("The voice assistant on this call was given some of the owner's notes.");
  expect(told).toContain("own tools (calendar,");
  expect(told).not.toContain("A request typed in an Overseer app");
  expect(told).not.toContain("Lunch with Nora");
});

test("work she hands over can read a calendar that the call shares", async () => {
  const day = await startDay();
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  await day.told("Lunch with Nora");
  const told = await day.delegate("Am I free this afternoon?");
  expect(told).toContain(SHARED);
  expect(told).toContain("Out of reach: mail and notes, so what is there is unknown here");
});

test("a question about a time tomorrow is one that she can answer, and so can the work", async () => {
  const day = await startDay();
  day.world.google = [];
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  day.shareCalendar([
    { title: "Dentist", start: at("10:00", "2026-12-24"), endExclusive: at("10:45", "2026-12-24") },
  ]);
  await day.told("Dentist");
  // She has the plans, how far they reach and that there is nowhere else to look.
  const given = day.given();
  expect(given).toContain("2026-12-24 10:00 – 2026-12-24 10:45 · Dentist");
  expect(given).toContain(
    "This device sent its shared calendars on 2026-12-23 09:00. From two days before that to three days after it, they showed nothing besides the plans you have been told.",
  );
  expect(given).toMatch(/Read Wed 9:00\sAM\. In the 36 hours from then, the one Google calendar/u);
  const told = await day.delegate("Does the time that the roofer wrote work for me?");
  expect(told).toContain(SHARED);
  expect(told).not.toContain("Dentist");
});

test("a shared calendar without plans is known to be empty", async () => {
  const day = await startDay();
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  day.shareCalendar([]);
  await day.told("they showed nothing besides the plans");
  expect(day.covered.at(-1)).toContain("calendar");
  expect(await day.delegate("Am I free tomorrow?")).toContain(SHARED);
});

test("a page that stops early does not send her to someone who cannot look either", async () => {
  const day = await startDay({ calendarShared: false });
  enrollPhone(day.ledger, "phone-a");
  day.world.hasMore = true;
  await day.call();
  await day.told("More events follow the plans you were given from it");
  expect(day.given()).not.toContain("lists nothing besides");
  expect(day.covered.at(-1)).not.toContain("calendar");
  // The operator must not wait for her either.
  const told = await day.delegate("Am I free tomorrow evening?");
  expect(told).toContain("Out of reach: calendar, mail, and notes, so what is there is unknown");
  expect(told).toContain("was given some of the owner's calendar and notes.");
});

test("a page that stops before any plan is not taken for an empty calendar", async () => {
  const day = await startDay({ calendarShared: false });
  Object.assign(day.world, { google: [], hasMore: true });
  await day.call();
  await day.told("it was cut short before the first plan");
  expect(day.given()).not.toContain("lists nothing besides");
  expect(day.covered.at(-1)).not.toContain("calendar");
});

test("a calendar that cannot be read any more is in doubt after a while, until it can", async () => {
  const day = await startDay({ calendarShared: false });
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  await day.settled();
  day.take();
  day.world.isGoogleAway = true;
  const failsAt = async (minutes: number) => {
    setSystemTime(morning + minutes * 60_000);
    const { google } = day.world.reads;
    await day.speak();
    await day.settled();
    expect(day.world.reads.google).toBe(google + 1);
    return words(day.take());
  };
  // One look that fails says little.
  expect(await failsAt(3)).not.toContain("Last read");
  expect(day.covered.at(-1)).toContain("calendar");

  const doubt = await failsAt(12);
  expect(doubt).toMatch(
    /Last read Wed 9:00\sAM\. Later tries failed, so what is in it now is unknown/u,
  );
  expect(doubt).not.toMatch(/still holds|Cancelled|Lunch|was:/u);
  expect(day.covered.at(-1)).not.toContain("calendar");
  const told = await day.delegate("Am I free this afternoon?");
  expect(told).not.toContain("already has");
  expect(told).toContain("was given some of the owner's calendar and notes.");
  // It is said once.
  expect(await failsAt(15)).not.toContain("Last read");

  day.world.isGoogleAway = false;
  const again = await failsAt(18);
  expect(again).toMatch(/Read Wed 9:18\sAM\. In the 36 hours from then/u);
  expect(again).not.toMatch(/Cancelled|New:|Lunch|was:/u);
  expect(day.covered.at(-1)).toContain("calendar");
});

test.each([
  ["soon", 3],
  ["long", 12],
])(
  "after a compaction %s into an outage she hears why there are no plans, and later no news of them",
  async (_, minutes) => {
    const day = await startDay({ calendarShared: false });
    await day.call();
    await day.settled();
    day.world.isGoogleAway = true;
    setSystemTime(morning + minutes * 60_000);
    await day.speak();
    await day.settled();
    day.take();
    day.compact();
    await day.settled();
    const outage = words(day.take());
    expect(outage).toMatch(/Last read Wed 9:00\sAM\. Later tries failed/u);
    expect(outage).not.toContain("Lunch with Nora");

    day.world.isGoogleAway = false;
    setSystemTime(morning + (minutes + 6) * 60_000);
    await day.speak();
    await day.settled();
    const found = words(day.take());
    expect(found).toMatch(/^- Wed 2:00.*Lunch with Nora$/mu);
    expect(found).not.toMatch(/New:|may not know yet/u);
  },
);

const lunchCancelled = /Cancelled or taken off the calendar: .*Lunch with Nora/u;
/** She was told of the day, lost it to a compaction, and no read has brought it back. */
const lostDay = async () => {
  const day = await startDay({ calendarShared: false });
  const plans = day.world.google;
  // The call before knew of none of them.
  day.world.google = [];
  await day.call();
  await day.settled();
  await day.hangUp();
  day.world.google = plans;
  setSystemTime(morning + 10 * 60_000);
  await day.call();
  await day.settled();
  day.world.isGoogleAway = true;
  setSystemTime(morning + 22 * 60_000);
  await day.speak();
  day.take();
  day.compact();
  await day.settled();
  // That it cannot be read now does not take anything off it.
  expect(words(day.take())).not.toContain("Lunch with Nora");
  return day;
};

describe("a compaction during an outage", () => {
  test("does not swallow a plan that is cancelled meanwhile", async () => {
    const day = await lostDay();
    day.world.isGoogleAway = false;
    day.world.google = [];
    setSystemTime(morning + 28 * 60_000);
    await day.speak();
    await day.settled();
    const found = words(day.take());
    expect(found).toMatch(lunchCancelled);
    expect(found).toContain(
      "Changed since you were last told of it in this call: Bex may not know",
    );
    // It is said once.
    setSystemTime(morning + 34 * 60_000);
    await day.speak();
    await day.settled();
    expect(words(day.take())).not.toContain("Lunch with Nora");
  });

  test.each([
    ["is no news to the next call", true],
    ["is told to the next call if it was cancelled meanwhile", false],
  ])("and a hang-up: what she knew %s", async (_, stands) => {
    const day = await lostDay();
    await day.hangUp();
    day.world.isGoogleAway = false;
    if (!stands) day.world.google = [];
    await day.call();
    await day.settled();
    if (stands) expect(day.given()).toContain("Lunch with Nora");
    else expect(day.given()).toMatch(lunchCancelled);
    expect(day.given()).not.toContain("New:");
  });
});

test("a last look on an earlier day is told with its date", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await day.settled();
  await day.hangUp();
  day.world.isGoogleAway = true;
  setSystemTime(morning + 7 * 24 * 60 * 60_000);
  await day.call();
  await day.told("Later tries failed");
  expect(day.given()).toMatch(/Last read Wed, Dec 23, 9:00\sAM\. Later tries failed/u);
});

test("a calendar that never answered is unknown, though the one of the device is empty", async () => {
  const day = await startDay();
  Object.assign(day.world, { google: [], isGoogleAway: true });
  await day.call();
  await day.told("The Google calendar that Bex selected could not be read.");
  expect(day.given()).not.toContain("lists nothing besides");
  day.take();
  day.world.isGoogleAway = false;
  day.world.google = [{ title: "Interview", start: at("15:00"), endExclusive: at("15:30") }];
  setSystemTime(morning + 5 * 60_000);
  await day.speak();
  await day.settled();
  // What could not be read before did not change since.
  const found = words(day.take());
  expect(found).toMatch(/^- Wed 3:00\sPM – 3:30\sPM: Interview$/mu);
  expect(found).toMatch(/Read Wed 9:05\sAM/u);
  expect(found).not.toMatch(/Changed since|New:/u);
});

const outside = (kind: string) => ({
  trust: "untrusted",
  sources: [expect.objectContaining({ kind })],
});
test("a calendar that does not answer the next call cancels nothing, and still tells what changed", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await day.settled();
  await day.hangUp();
  day.world.isGoogleAway = true;
  setSystemTime(morning + 4 * 60_000);
  await day.call();
  await day.told("Later tries failed");
  expect(day.given()).not.toMatch(/Cancelled|Lunch with Nora/u);
  day.take();

  day.world.isGoogleAway = false;
  day.world.google = day.world.google.slice(0, 1);
  setSystemTime(morning + 8 * 60_000);
  await day.speak();
  await day.settled();
  const found = words(day.take());
  expect(found).toMatch(/^- Wed 2:00.*Lunch with Nora$/mu);
  expect(found).toMatch(/Cancelled or taken off the calendar: .*Budget review/u);
  expect(found).not.toMatch(/New:/u);
});

test("what the calendar and a list said before they were empty stays the words of others", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.google = day.world.google.slice(0, 1);
  await day.call();
  await day.settled();
  day.world.google = [];
  day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [x] Eggs\n");
  setSystemTime(morning + 5 * 60_000);
  await day.speak();
  await day.settled();
  expect(day.labelled("Cancelled or taken off the calendar")).toMatchObject(outside("calendar"));
  expect(day.labelled("Eggs")).toMatchObject(outside("notes"));

  // The next call is told of what went in between.
  day.world.google = [{ title: "Interview", start: at("15:00"), endExclusive: at("15:30") }];
  setSystemTime(morning + 10 * 60_000);
  await day.speak();
  await day.settled();
  await day.hangUp();
  day.world.google = [];
  setSystemTime(morning + 15 * 60_000);
  await day.call();
  await day.settled();
  const since = day.labelled("Changed since Bex's last call");
  expect(since?.brief).toContain("Interview");
  expect(since).toMatchObject(outside("calendar"));
});

test("a request typed during a call is answered in the chat, with no note for the voice", async () => {
  const day = await startDay();
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  await day.told("Lunch with Nora");
  const typed = await day.type("The roofer can come tomorrow at 10:15.");
  expect(typed).not.toContain("for-voice");
  expect(typed).not.toContain("leave that question to the voice assistant");
  // It can look in the calendar itself. For the notes it knows whom the owner could ask.
  expect(typed).toContain("own tools (calendar shared with the call,");
  expect(typed).toContain("Out of reach: mail and notes, so what is there is unknown");
  expect(typed).toContain("was given some of the owner's notes.");
});

test("work from a public persona is not told where the owner's things are", async () => {
  const day = await startDay({ persona: "kate-public", calendarShared: false });
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  const told = await day.delegate("Is there anything on this afternoon?");
  expect(told).toContain("Overseer conversation device: Android phone.");
  expect(told).not.toContain("calendar");
  expect(told).not.toContain("reach");
});

test("work she hands over learns that the call has a calendar, not what is in it", async () => {
  const day = await startDay();
  day.world.google = [];
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await day.told("Pottery class");
  const told = await day.delegate("Is my class still on?");
  expect(told).toContain(SHARED);
  expect(told).not.toContain("Pottery");
  // Background would keep what she says next out of her memory.
  expect(told).not.toContain('"background"');
});

test("a calendar whose last event is cancelled is known to be empty", async () => {
  const day = await startDay();
  day.world.google = [];
  enrollPhone(day.ledger, "phone-a");
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await day.told("Pottery class");
  setSystemTime(morning + 5_000);
  day.shareCalendar([]);
  await day.told("Cancelled");
  expect(day.covered.at(-1)).toContain("calendar");
  expect(await day.delegate("So is my class off?")).toContain(SHARED);
});

test("a page that stops early does not vouch for what comes after it", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await day.settled();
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

test("a look that finds nothing new publishes nothing", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  await day.speak();
  day.take();
  const published = day.covered.length;
  setSystemTime(morning + 5 * 60_000);
  const { google } = day.world.reads;
  await day.speak();
  await day.settled();
  expect(day.world.reads.google).toBe(google + 1);
  expect(day.covered).toHaveLength(published);
});

test("work she hands over hears of no calendar once it is not shared", async () => {
  const day = await startDay();
  await day.call();
  day.stopSharing();
  await day.told("No longer available");
  expect(await day.delegate("Is my class still on?")).not.toContain("device shares");
});

const lookedAgain = async (day: Awaited<ReturnType<typeof startDay>>, minutes: number) => {
  setSystemTime(morning + minutes * 60_000);
  await day.speak();
  await day.settled();
  return words(day.take());
};

describe.each(["new media", "Analysis"])("a plan she had told of, over %s", (what) => {
  /** The connection goes, and `meanwhile` happens before the next one starts. */
  const reopen = async (
    day: Awaited<ReturnType<typeof startDay>>,
    meanwhile: () => void = () => {},
  ) => {
    if (what === "Analysis") await day.connectCall("enter");
    else await day.hangUp("media-recovery");
    meanwhile();
    // A phone's calendar is taken once a second.
    await day.settled(1_000);
    await day.connectCall(what === "Analysis" ? "exit" : "recovery");
    await day.settled();
  };
  test.each([
    ["is told as cancelled once the calendar can be read again", false],
    ["is no news if it still stands", true],
  ])("%s", async (_, stands) => {
    const day = await startDay({ calendarShared: false });
    await day.call();
    await day.settled();
    expect(day.given()).toContain("Lunch with Nora");
    day.world.isGoogleAway = true;
    await lookedAgain(day, 22);
    await reopen(day);
    expect(words(day.take())).not.toContain("Lunch with Nora");

    day.world.isGoogleAway = false;
    if (!stands) day.world.google = [];
    const found = await lookedAgain(day, 28);
    if (stands) {
      expect(found).toMatch(/^- Wed 2:00.*Lunch with Nora$/mu);
      expect(found).not.toMatch(/New:|may not know yet/u);
    } else expect(found).toMatch(lunchCancelled);
    expect(await lookedAgain(day, 34)).not.toContain("Lunch with Nora");
  });

  test("is told as cancelled if the calendar already says so at the start", async () => {
    const day = await startDay();
    await day.call();
    await day.settled();
    expect(day.given()).toContain("Lunch with Nora");
    await reopen(day, () => {
      setSystemTime(morning + 5 * 60_000);
      day.world.google = [];
      day.shareCalendar([]);
    });
    await day.speak();
    await day.settled();
    const told = words(day.take());
    expect(told).toMatch(lunchCancelled);
    expect(told.split("Lunch with Nora")).toHaveLength(2);
  });
});

describe("the profile card", () => {
  test("a cached one opens the call while its refresh runs, and only its changes follow", async () => {
    const answer = Promise.withResolvers<OwnerCardRefresh>();
    const day = await startDay({
      card: [fact("Photographs birds"), fact("Lives in Vigo")],
      refresh: () => answer.promise,
    });
    await day.call();
    expect(day.given()).toContain("Photographs birds");
    await day.settled();
    day.take();
    day.world.card = [fact("Photographs birds"), fact("Lives in Porto")];
    answer.resolve("fresh");
    await day.settled();
    const update = words(day.take());
    expect(update).toMatch(/New: .*Lives in Porto/u);
    expect(update).toMatch(/No longer current: .*Lives in Vigo/u);
    expect(update).not.toContain("Photographs birds");
  });

  test("a first one arrives by itself, and an unreachable service takes nothing away", async () => {
    const answer = Promise.withResolvers<OwnerCardRefresh>();
    const cold = await startDay({ refresh: () => answer.promise });
    await cold.call();
    await cold.settled();
    expect(cold.given()).toContain("Oat milk");
    cold.take();
    cold.world.card = [fact("Photographs birds")];
    answer.resolve("fresh");
    await cold.settled();
    expect(words(cold.take())).toContain("Photographs birds");

    // The next call has it from the start, though the service is now out of reach.
    cold.setRefresh(async () => "unavailable");
    await cold.hangUp();
    await cold.call();
    await cold.settled();
    expect(cold.given().split("Photographs birds")).toHaveLength(2);
  });

  test("a card that was withdrawn while the call starts never reaches it", async () => {
    const answer = Promise.withResolvers<OwnerCardRefresh>();
    const day = await startDay({
      card: [fact("Photographs birds")],
      refresh: () => answer.promise,
    });
    await day.call();
    await day.settled();
    day.take();
    day.world.card = [];
    answer.resolve("cleared");
    await day.settled();
    const update = words(day.take());
    expect(update).toContain("No longer available");
    expect(update).not.toContain("Photographs birds");
    day.compact();
    await day.settled();
    expect(words(day.take())).not.toContain("Photographs birds");
  });
});

test("a new media connection starts from what is true now and has nothing to say again", async () => {
  const day = await startDay({
    card: [fact("Photographs birds")],
  });
  await day.call();
  await day.settled();
  day.write("Groceries.md", "## Need Soon\n- [ ] Eggs\n");
  day.shareCalendar(day.world.google.slice(0, 1));
  day.world.google.pop();
  setSystemTime(morning + 5 * 60_000);
  await day.settled(1_000);
  await day.speak();
  await day.settled();
  const cancelled = "Cancelled or taken off the calendar: ";
  expect(day.given()).toContain("Done or removed");
  expect(day.given().split(cancelled)).toHaveLength(2);
  await day.hangUp("media-recovery");
  await day.connectCall("recovery");
  await day.settled();
  const [instructions, ...later] = day.take();
  for (const known of ["Photographs birds", "Lunch with Nora"])
    expect(instructions!.content).toContain(known);
  const told = words([instructions!, ...later]);
  // Her notes are in the opening or follow it, but are not in both.
  for (const known of ["Photographs birds", "Lunch with Nora", "Eggs"])
    expect(told.split(known)).toHaveLength(2);
  expect(told).not.toContain("Oat milk");
  expect(words(later)).not.toContain("Changed since");
  // The plan that went is only for her to know. Nothing of it is for her to say aloud.
  const again = later.filter(({ content }) => content?.includes(cancelled));
  expect(again.map(({ type }) => type)).toEqual(["session.thinking.append"]);
  expect(again[0]!.content).toMatch(
    /as you were already told in this call\. .*\n- Cancelled or taken off the calendar: .*Budget review/u,
  );
  expect(again[0]!.content).not.toContain("may not know yet");
});

test("what changes while she is in Analysis waits until she is back", async () => {
  const day = await startDay({ card: [fact("Photographs birds")] });
  await day.call();
  await day.settled();
  await day.connectCall("enter");
  await day.settled();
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
  await day.settled();
  expect(words(day.take())).not.toMatch(/Lunch|Oat milk|Running late/u);

  await day.connectCall("exit");
  await day.settled();
  await day.speak();
  const back = day.given();
  for (const known of ["Photographs birds", "Running late", "Eggs", "Desk lamp"])
    expect(back).toContain(known);
  expect(back).toMatch(/3:00\sPM – 4:00\sPM: Lunch with Nora/u);
  day.take();
  await day.speak();
  expect(day.take()).toEqual([]);
});

describe("who hears about it", () => {
  test("a public persona learns nothing private", async () => {
    const day = await startDay({
      persona: "kate-public",
      card: [fact("Photographs birds")],
    });
    day.world.memories = ["Lives in Vigo"];
    day.world.chats = [{ id: "a", text: "Lunch at two?", at: new Date().toISOString() }];
    await day.call();
    await day.settled();
    await day.message("m1", "Running late");
    day.shareCalendar([]);
    setSystemTime(morning + 10 * 60_000);
    await day.speak();
    day.compact();
    await day.settled();
    expect(day.given()).not.toMatch(
      /Photographs|Vigo|Lunch|Budget|Oat milk|Desk lamp|telescope|Running late/u,
    );
    // The message itself was read for her other devices.
    expect(day.world.reads).toEqual({ google: 0, whatsapp: 1, card: 0, recall: 0, refused: 0 });
  });

  test("a late answer still reaches a phone that reconnected", async () => {
    const answer = Promise.withResolvers<void>();
    const day = await startDay({ calendarShared: false });
    await day.call();
    await day.settled();
    day.take();
    setSystemTime(morning + 10 * 60_000);
    day.world.hold.google = answer.promise;
    day.world.google = [];
    await day.speak();
    await day.reconnect();
    answer.resolve();
    await day.settled();
    expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Lunch with Nora/u);
    day.compact();
    await day.settled();
    expect(words(day.take())).toContain("Desk lamp");
  });

  test("a late answer does not reach whoever took the session over", async () => {
    const answer = Promise.withResolvers<void>();
    const day = await startDay({ calendarShared: false });
    await day.call();
    await day.settled();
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
    await day.settled();
    day.world.memories = ["Lives in Vigo"];
    await day.message("m2", "Running late");
    day.compact();
    await day.speak();
    await day.settled();
    const heard = day.take().filter(({ content }) => !content?.includes("blue scarf"));
    expect(words(heard)).not.toMatch(/Lunch|Running late|Desk lamp|Vigo/u);
    expect(day.world.reads.recall).toBe(recall);
  });

  const STRANGER = "+34600000002";

  test.each([
    ["the owner is told", undefined, true],
    ["a caller on the session is not", STRANGER, false],
  ])("of a reminder that comes due during a call, %s", async (_, callerNumber, isTold) => {
    const day = await startDay({ calendarShared: false, isPhoneLine: true });
    await day.call();
    await day.settled();
    await day.hangUp();
    await day.call(callerNumber);
    await day.settled();
    day.take();
    const { reminders } = day.ledger;
    const dueAt = morning + 5 * 60_000;
    reminders.create(
      { title: "Water the lemon tree", dueAt: new Date(dueAt).toISOString() },
      Date.now(),
    );
    setSystemTime(dueAt);
    expect(reminders.fireDue(dueAt, morning)).toHaveLength(1);
    // Her day is looked at again when somebody speaks, and told again when the call is shortened.
    await day.speak();
    day.compact();
    await day.settled();
    expect(day.given().includes("Water the lemon tree")).toBe(isTold);
  });

  test.each([
    ["the call it was for", undefined, true],
    ["a caller who is on the session by then", STRANGER, false],
  ])("what a quiet look-up finds is told to %s", async (_, callerNumber, isTold) => {
    const day = await startDay({ calendarShared: false, isPhoneLine: true });
    await day.call();
    await day.settled();
    const found = Promise.withResolvers<void>();
    day.world.hold.recall = found.promise;
    day.world.memories = ["Lives in Vigo"];
    const { recall } = day.world.reads;
    await day.wonder("Her: I have to update my address.");
    expect(day.world.reads.recall).toBe(recall + 1);
    if (callerNumber) {
      await day.hangUp();
      await day.call(callerNumber);
      await day.settled();
    }
    found.resolve();
    await day.settled();
    expect(day.given().includes("Lives in Vigo")).toBe(isTold);
  });

  test("a message waiting for a quiet moment is only read out to whoever it was for", async () => {
    const day = await startDay({ calendarShared: false });
    await day.call();
    await day.settled();
    const aloud = () =>
      words(day.take().filter(({ type }) => type === "session.commentary.append"));
    await day.message("m1", "Running late", "nudge");
    expect(aloud()).toBe("");
    setSystemTime(morning + 1_000);
    await day.settled(150);
    expect(aloud()).toContain("Running late");

    await day.message("m2", "Bring the blue scarf", "nudge");
    day.handOver("operator");
    day.handOver("android");
    setSystemTime(morning + 2_000);
    await day.settled(150);
    expect(aloud()).toBe("");
  });
});

test("memories go when the memory service turns this daemon away", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.memories = ["Lives in Vigo"];
  await day.call();
  await day.settled();
  expect(day.given()).toContain("Lives in Vigo");
  day.take();
  day.world.reads.refused++;
  day.world.memories = [];
  await day.speak();
  day.compact();
  await day.settled();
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
  await day.told("Pottery class");
  day.take();
  day.shareCalendar([choir, drinks], one);
  await day.told("This replaces everything earlier");
  expect(words(day.take())).not.toMatch(/Pottery|Cancelled/u);
  // The same calendars again, with one plan less.
  day.shareCalendar([choir], one);
  await day.told("Drinks");
  expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Drinks/u);
});

test("a message that comes in during an unfinished read is kept, and a deleted one is not", async () => {
  const day = await startDay({ calendarShared: false });
  day.world.chats = [{ id: "a", text: "Bring the blue scarf", at: new Date().toISOString() }];
  await day.call();
  await day.settled();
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
  await day.settled();
  expect(words(day.take())).not.toContain("Running late");

  // Nora deletes it, which only the next look can tell.
  day.world.hold = {};
  day.world.chats = [];
  setSystemTime(morning + 20 * 60_000);
  await day.speak();
  expect(words(day.take())).toMatch(/Read, answered or deleted: .*Running late/u);
  day.compact();
  await day.settled();
  expect(words(day.take())).not.toMatch(/Running late|scarf/u);
  await day.hangUp("media-recovery");
  await day.connectCall("recovery");
  await day.settled();
  expect(words(day.take())).not.toMatch(/Running late|scarf/u);
});

const lookUp = async (change: (day: Awaited<ReturnType<typeof startDay>>) => void) => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await day.settled();
  day.take();
  setSystemTime(morning + 10 * 60_000);
  const chat = Promise.withResolvers<void>();
  day.world.hold.chat = chat.promise;
  const message = day.message("m1", "Running late", "nudge");
  await day.settled(5);
  change(day);
  setSystemTime(morning + 10 * 60_000 + 1_000);
  await day.speak();
  chat.resolve();
  await message;
  setSystemTime(morning + 10 * 60_000 + 2_000);
  await day.settled(150);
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
  await day.settled();
  // One waits for a quiet moment, another is still being looked up.
  await day.message("m1", "Bring the blue scarf", "nudge");
  const chat = Promise.withResolvers<void>();
  day.world.hold.chat = chat.promise;
  setSystemTime(morning + 500);
  const message = day.message("m2", "Running late", "nudge");
  await day.settled(5);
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
  await day.settled(150);
  const later = words(day.take());
  expect(later).toContain("Parking now");
  expect(later).not.toMatch(/scarf|Running late/u);
});

test("a new message brings back none that were withdrawn or are out of date", async () => {
  const day = await startDay({ calendarShared: false });
  await day.call();
  await day.settled();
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
  await day.settled();
  expect(day.given()).not.toContain("blue scarf");
  day.world.hold = {};
  setSystemTime(morning + 10 * 60_000);
  await day.speak();
  expect(day.given()).toContain("blue scarf");
});

test("a list taken off Home while she is in Analysis is gone when she is back", async () => {
  const day = await startDay();
  await day.call();
  await day.settled();
  await day.connectCall("enter");
  await day.settled();
  day.take();
  day.write("Home.md", "# Home\n![[Shopping]]\n");
  await day.connectCall("exit");
  await day.settled();
  expect(day.given()).toContain("Desk lamp");
  expect(day.given()).not.toMatch(/Oat milk|Eggs/u);
});

test("what her phone showed last is what the next call is compared with", async () => {
  const day = await startDay();
  day.world.google = [];
  await day.call();
  day.shareCalendar([{ title: "Pottery class", start: at("18:00"), endExclusive: at("19:00") }]);
  await day.told("Pottery class");
  await day.hangUp();
  await day.call();
  await day.settled();
  expect(words(day.take())).toMatch(/Cancelled or taken off the calendar: .*Pottery class/u);
});

const visitAt = (time: string) => `Her: I'll drop by Fernhollow Books at ${time}.`;
const countOf = (frames: Frame[], text: string) =>
  frames.filter(({ content }) => content?.includes(text)).length;

describe("what came of looks into opening hours", () => {
  test.each(["Plan holds: Open from 9 to 8.", "Not known: It was not found."])(
    "is given to her for each look, also in the same words: %p",
    async (reply) => {
      const day = await startDay({ visitReply: () => reply });
      await day.call();
      await day.settled();
      day.take();
      for (const time of ["eleven", "noon"]) {
        await day.looksInto(visitAt(time));
        await day.settled();
        expect(countOf(day.take(), reply.split(": ")[1]!)).toBe(1);
      }
    },
  );

  test("is only the last of them if she could not be given the others", async () => {
    let hours = "9 to 8";
    const day = await startDay({ visitReply: () => `Plan holds: Open from ${hours}.` });
    await day.call();
    await day.settled();
    day.take();
    day.handsOver();
    await day.looksInto(visitAt("eleven"));
    hours = "10 to 6";
    await day.looksInto(visitAt("noon"));
    expect(countOf(day.take(), "Open from")).toBe(0);
    await day.told("Open from 10 to 6");
    expect(day.given()).not.toContain("Open from 9 to 8");
  });
});
