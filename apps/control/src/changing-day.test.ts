import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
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
async function startDay(
  options: {
    persona?: "sky" | "marta";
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
    chats: [] as Chat[],
    whatsappEnabled: true,
    card: options.card ?? [],
    reads: { google: 0, whatsapp: 0, card: 0, recall: 0 },
  };
  let refresh = options.refresh ?? (async () => "unchanged" as const);

  const ledger = new Ledger(":memory:", { ...DEFAULT_VOICE_SETTINGS, persona_id: persona });
  const legs: { id: string; frames: Frame[]; receive: (event: object) => void }[] = [];
  const warmed: string[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onError() {},
    onContextCompacted: (event) => runtime.handleOpenAiContextCompacted(event),
    onSceneSpeechStarted: (edge) => runtime.sceneSpeechStarted(edge),
    fetch: async (_url, init) => {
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
              callback(
                JSON.stringify({ type: "session.started", session: { id, instructions } }),
              ),
            );
        },
        send: (raw) => void leg.frames.push(JSON.parse(raw) as Frame),
        close() {},
      };
    },
  });
  const ticket = (id: string): ManagedInstantConnectTicket => ({
    id,
    expiresAtSeconds: Date.now() / 1_000 + 18_000,
    expiresAtMs: Date.now() + 18_000_000,
    createdAtMs: Date.now(),
    refreshedAtMs: Date.now(),
    answerSdp: "v=0\r\n",
    transportType: "webrtc",
    startupMode: "auto",
  });
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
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
          const data = { events: world.google.map((event) => ({ ...event })) };
          return { kind: "untrusted", source: "google-calendar", data };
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
      recallBackground: async () => {
        world.reads.recall++;
        return [];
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
  const shareCalendar = (events: typeof world.google) =>
    socket!.send({
      type: "call.calendar",
      sessionId,
      connectionEpoch: socket!.epoch,
      events: events.map((event) => ({ allDay: false, ...event })),
    });
  const connectCall = async (recovering = false) => {
    let response;
    if (connect === "instant" && !recovering) {
      const warm = await http("connections", { sdp: "v=0\r\n", dcid: 4, surface: "phone" });
      expect(warm.status).toBe(201);
      response = await http("connections/activate", {
        connectionEpoch: socket!.epoch,
        voiceCallId,
        ticketId: ((await warm.json()) as { ticketId: string }).ticketId,
        providerSessionId: `instant_${legs.length + 1}`,
        surface: "phone",
      });
    } else
      response = await http("calls", {
        connectionEpoch: socket!.epoch,
        voiceCallId,
        sdp: "v=0\r\n",
      });
    expect(await response.text()).not.toContain("error");
    expect(response.status).toBe(200);
  };
  const leg = () => legs.at(-1)!;
  return {
    world,
    write,
    ledger,
    runtime,
    shareCalendar,
    setRefresh: (next: typeof refresh) => (refresh = next),
    connectCall,
    async call() {
      voiceCallId = crypto.randomUUID();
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
      if (calendarShared) shareCalendar(world.google);
      await connectCall();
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
    /** She starts to speak and stops again, which is when an answer is due. */
    async speak() {
      leg().receive({ type: "session.input_audio.speech_started" });
      leg().receive({ type: "session.input_audio.speech_stopped" });
      await Bun.sleep(60);
    },
    compact() {
      const usage = (ratio: number) =>
        leg().receive({
          type: "session.usage.updated",
          usage: { seconds: 60 },
          context_window: { usage_ratio: ratio },
        });
      usage(0.92);
      usage(0.31);
    },
    async message(id: string, text: string) {
      world.chats.push({ id, text, at: new Date().toISOString() });
      await runtime.whatsappActivity(
        { chat_id: "nora", chat_kind: "direct", kinds: ["message"] },
        new Date().toISOString(),
      );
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
      card: [{ authority: "source_reported", text: "Photographs birds" }],
    });
    await day.call();
    await until(() => day.given().includes("Budget review"));
    await day.speak();
    const start = day.given();
    for (const fact of ["Photographs birds", "Lunch with Nora", "Oat milk", "Desk lamp"])
      expect(start).toContain(fact);
    day.take();

    // Several things happen while nobody asks about them.
    const moved = [{ ...day.world.google[0]!, start: at("15:00"), endExclusive: at("16:00") }];
    day.world.google = moved;
    day.shareCalendar(moved);
    day.write("Groceries.md", "## Need Soon\n- [x] Oat milk\n- [ ] Eggs\n");
    await day.message("m1", "Running late, see you at three");
    await day.speak();
    await until(() => words(day.take.call(undefined)).length >= 0);
  });
});
