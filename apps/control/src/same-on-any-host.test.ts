/**
 * What she can do for her owner does not depend on the host, on the device they use or on whether a
 * desktop app is connected. The daemon runtime and the definitions of the tools are the real ones,
 * and each surface is asked something, so these are the tools that the model really got.
 */
import { expect, spyOn, test } from "bun:test";
import { OperatorDrivers } from "./operator-drivers.ts";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { consumeComputerObservation } from "@overseer/operator-contract";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./brain-driver-fixture.ts";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { fakeMac } from "./desktop-fixture.ts";
import { everyTool } from "./every-tool-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { ONLY_THERE } from "./only-there.ts";
import { SILENT_OWNER_RULES } from "./silent-owner-cards.ts";
import { line, setup } from "./owner-line-fixture.ts";
import { png } from "./png-fixture.ts";
import { FakePhoneRealtime, openCall, settledTurn } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import type { SkyNative } from "./sky-desktop-native.ts";
import { skyDesktop } from "./sky-desktop.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  conversationCards: 1,
};
const PHONE = { ...CARDS, phoneActions: 1, intentActions: 1, photoActions: 1 };
const COMPUTER = { ...CARDS, desktopMapActions: 1 };

type Work = Awaited<ReturnType<typeof startTypedWork>>;
type Owner = Awaited<ReturnType<Work["owner"]>>;
/** An app that can show the owner a card. */
type Screen = Pick<Owner, "socket">;

const HERE = { latitude: 35, longitude: 10 };

/** A daemon with everything set up. */
async function everything() {
  const all = await everyTool(onCleanup);
  return (ledger: Ledger): Partial<OperatorRuntimeOptions> => {
    // The runtime has its own calls, and the fixture its own plugins and workers.
    const {
      phoneCallBinding: _,
      voiceScenes: _scenes,
      brainSubagents: _workers,
      showFiles: _files,
      lookAtPhoneScreen: _screen,
      ownComputer,
      ...options
    } = all.options(ledger);
    const at = new Date(0).toISOString();
    const subscription = {
      id: "subscription",
      plugin: "fixture",
      server: "fixture",
      eventName: "chat",
      arguments: {},
      remoteSubscriptionId: null,
      state: "active",
      ttlMs: 60_000,
      refreshBeforeMs: null,
      hydrationMode: "pointer_only",
      deliveryAction: "badge",
      instructions: null,
      createdAt: at,
      updatedAt: at,
      lastEventAt: null,
      lastError: null,
      consecutiveFailures: 0,
    };
    return {
      ...options,
      // Goals and errands, which nobody carries out here.
      objectiveRunner: { offers: () => [] } as never,
      preCallResearch: (async () => undefined) as never,
      visionLane: { model: "fixture", inspect: async () => ({}) } as never,
      findPlaces: async () => [{ ...HERE, name: "Blue Pharmacy", address: "19 Quay" }],
      resolveArea: async () => HERE,
      fetchLocalWeather: async () => ({
        brief: "Fair",
        observedAt: Date.now(),
        readings: { temperatureC: 27, apparentTemperatureC: 26, wmoCode: 1 },
      }),
      onePassword: {
        hasForegroundToolsConfigured: () => true,
        listAllowlistedItems: async () => ({ items: [], vaultsChecked: 1, truncated: false }),
        resolveForegroundSecret: async () => ({ vault: "Vault", value: "fixture" }),
      } as never,
      connectorEvents: {
        ...(options.connectorEvents as object),
        snapshot: () => ({
          configured: true,
          eventsOrigin: null,
          allowLoopback: false,
          catalogs: [],
          subscriptions: [subscription],
        }),
        getSubscriptionSummary: () => subscription,
        subscribe: async () => subscription,
        updateSubscription: async () => subscription,
        unsubscribe: async () => {},
      } as never,
      desktop: {
        installed: () => true,
        open: ownComputer().open,
        preview: { start() {}, stop() {}, latest: () => undefined },
        brain: ownComputer().brain,
      },
      phoneReadings: {
        currentLocation: async () => HERE,
        bind: () => ({ tools: [], invoke: async () => ({}) }),
      } as never,
    } as Partial<OperatorRuntimeOptions>;
  };
}

const CANDIDATE = "11111111-1111-4111-8111-111111111111";
/** What an app answers when it is asked to do something. Nothing if it says so. */
type Answer = (kind: string, sessionId: string) => object | "nothing" | undefined;
const does: Answer = (kind) =>
  ({
    location: { status: "location", ...HERE },
    find_intents: {
      status: "intents",
      candidates: [
        {
          id: CANDIDATE,
          app: "Player",
          label: "Player",
          description: "Opens the player",
          action: "launch",
        },
      ],
    },
    cancel_after_call_playback: { status: "cancelled" },
    run_command: { status: "ran", stdout: "finished 0\n1 0\n0 0\n\n0 0\n" },
  })[kind] ?? { status: "opened" };

function answersActions({ socket }: Owner, sessionId: string, answer: Answer = does) {
  socket.listen(({ type, requestId, action }) => {
    if (type !== "phone.action") return;
    const { kind } = action as { kind: string };
    const result = answer(kind, sessionId) ?? does(kind, sessionId);
    if (result !== "nothing")
      socket.send({
        type: "phone.result",
        requestId,
        sessionId,
        connectionEpoch: socket.epoch,
        result,
      });
  });
}
/** What this app was asked to do. */
const askedOf = ({ socket }: Screen) =>
  socket.messages
    .filter(({ type }) => type === "phone.action")
    .map(({ action }) => (action as { kind: string }).kind);

type Surface = "typed" | "call" | "job after the call" | "line" | "job after the line";
/** Asks for something on this surface, and tries its tools while she is at work on it. */
async function onSurface<Tried>(
  surface: Surface,
  {
    app,
    isHost = false,
    persona,
    answer,
    canAct = true,
    callOn,
  }: {
    app: "phone" | "computer";
    isHost?: boolean;
    persona?: string;
    answer?: Answer;
    /** Whether the app that asks can open links and maps, which an old one cannot. */
    canAct?: boolean;
    /** A call of its own on this device, which shares where it is and opens nothing. */
    callOn?: "phone" | "watch" | "ipad";
  },
  attempt: (work: Work, screens: Screen[]) => Promise<Tried>,
) {
  const extra = (await everything()) as never;
  if (surface === "line" || surface === "job after the line") {
    const { ask, finished, work, socket } = await setup({
      hangBeforeWork: surface !== "line",
      extra,
    });
    const phone = await work.owner("app", "pocket", PHONE);
    answersActions(phone, "app", answer);
    const asked = work.requests.length;
    const release = work.keepBusy();
    const asking = ask("Look into it.", []);
    await until(() => work.requests.length > asked);
    const tried = await attempt(work, [phone, { socket }]);
    release();
    await asking;
    await until(() => finished() === 1);
    return tried;
  }

  const work = await startTypedWork(extra, { isOn: true }, isHost);
  enrollPhone(work.ledger, "pocket");
  if (persona) {
    const settings = { ...work.ledger.defaultSettings().settings, persona_id: persona };
    const [source, deviceId] =
      app === "phone" ? (["android", "pocket"] as const) : ["desktop" as const];
    work.ledger.startSessionConnection("owner", "openai", source, settings, deviceId);
  }
  const voiceCallId = callOn && crypto.randomUUID();
  const callFrame = { voiceCallId, callLocality: 1, callDevice: { kind: callOn, name: "Device" } };
  const connectApp = async () => {
    const owner = await (app === "phone"
      ? work.owner("owner", "pocket", callOn ? callFrame : canAct ? PHONE : CARDS)
      : work.owner("owner", undefined, canAct ? COMPUTER : CARDS));
    answersActions(owner, "owner", answer);
    return owner;
  };
  const owner = await connectApp();
  const screens = [owner];
  if (app === "computer") {
    const phone = await work.owner("app", "pocket", PHONE);
    answersActions(phone, "app", answer);
    screens.push(phone);
  }
  if (surface === "typed") {
    const release = work.keepBusy();
    const asking = owner.say("ask", "Look into it.", [], []);
    await until(() => work.requests.length > 0);
    const tried = await attempt(work, screens);
    release();
    await asking;
    return tried;
  }

  const { runtime, ledger } = work;
  const { epoch } = owner.socket;
  const clientId = app === "phone" ? "android:pocket" : undefined;
  const channel = { sessionChannel: "standard", voiceCallId } as const;
  await openCall(runtime, "owner", epoch, channel, clientId);
  const providerSessionId = "rtc_owner";
  const turn = { providerSessionId, role: "user" as const, startMs: 1000 };
  const instruction = "Look into it.";
  runtime.recordVoiceTurn({ ...turn, voiceSessionId: "owner", text: instruction, sources: [] });
  await settledTurn(ledger, "owner", turn);
  const release = work.keepBusy();
  const asking = runtime.handleOpenAiFunctionCall({
    voiceSessionId: "owner",
    providerSessionId,
    providerCallId: crypto.randomUUID(),
    name: "delegate_to_operator",
    instruction,
    said: [turn],
  });
  await until(() => work.requests.length > 0);
  if (surface === "job after the call") {
    const gone = { sessionId: "owner", connectionEpoch: epoch };
    expect((await openAiCall(runtime, "DELETE", gone)).ok).toBe(true);
    // The app loses its connection as well and comes back.
    owner.socket.close();
    screens[0] = await connectApp();
  }
  const tried = await attempt(work, screens);
  release();
  await asking;
  await until(() => outcomes(ledger, "owner").length === 1);
  return tried;
}

const later = "2099-01-03T18:00:00+01:00";
const address = "https://example.org/opening-hours";
type Got = Map<string, any>;
type Arguments = object | ((got: Got, work: Work) => object);
const ruleOf = (got: Got) => {
  const { id, revision } = got.get("list_standing_instructions").instructions[0];
  return { id, revision };
};
const reminderOf = (got: Got) => {
  const { id, revision } = got.get("list_reminders").data.reminders.entries[0];
  return { reminderId: id, revision };
};
const placeOf = (got: Got) => ({
  placeId: got.get("find_nearby_place").data.candidates[0].placeId,
});
const workerOf = (got: Got) => ({ target: got.get("spawn_agent").data.agentId });
/**
 * What each tool is asked for, in an order in which it can use what another gave. What nobody but
 * the owner may set off comes before anything is read.
 */
const ARGUMENTS: Record<string, Arguments> = {
  add_standing_instruction: { text: "Use metric." },
  list_standing_instructions: {},
  update_standing_instruction: (got) => ({ ...ruleOf(got), text: "Use metric units." }),
  delete_standing_instruction: (got) => ({ ...ruleOf(got), revision: ruleOf(got).revision + 1 }),
  open_link: { url: address },
  public_web_fetch: { url: address },
  list_watch_rules: {},
  remove_watch_rule: (got) => ({ ruleId: got.get("list_watch_rules").rules[0].id }),
  save_reminder: {
    title: "Book",
    dueAt: later,
    timezone: "Europe/Madrid",
    settledBy: "tomorrow at six",
    asksFor: "new",
  },
  list_reminders: {},
  change_reminder: (got) => ({ ...reminderOf(got), title: "Book it" }),
  delete_reminder: (got) => ({ ...reminderOf(got), revision: reminderOf(got).revision + 1 }),
  find_nearby_place: { query: "Pharmacy" },
  walk_to_place: placeOf,
  open_map: placeOf,
  send_walking_directions_to_phone: placeOf,
  nearby_places: { category: "amenity:pharmacy" },
  find_android_intents: { app: "Player" },
  run_android_intent: (got) => ({
    candidateId: got.get("find_android_intents").data.candidates[0].id,
  }),
  spawn_agent: { task_name: "Look", message: "Look into it." },
  send_input: (got) => ({ ...workerOf(got), message: "Look again." }),
  wait_agent: (got) => ({ targets: [workerOf(got).target], timeout_ms: 1000 }),
  read_agent: workerOf,
  close_agent: workerOf,
  delegate_coding: { task: "Fix the build." },
  coding_status: {},
  coding_steer: (got) => ({
    jobId: got.get("delegate_coding").jobId,
    message: "Also the lint.",
  }),
  coding_cancel: (got) => ({ jobId: got.get("delegate_coding").jobId }),
  watch_t3_thread: { threadId: "thread" },
  stop_watching_t3_thread: { threadId: "thread" },
  subscribe_connector_event: { plugin: "fixture", server: "fixture", eventName: "chat" },
  update_connector_event_subscription: { id: "subscription", action: "pause" },
  unsubscribe_connector_event: { id: "subscription" },
  session_plan_read: {},
  session_plan_update: { expectedRevision: 0, items: [{ id: "a", text: "Look", status: "done" }] },
  draft_message: { recipient: { name: "Ana", address: "ana" }, body: "Hello" },
  ask_to_buy: {
    shop: "Shop",
    items: [{ name: "Book", quantity: 1 }],
    total: 10,
    currency: "EUR",
  },
  objectives: { request: { action: "list", which: "open" } },
  place_outbound_phone_errand: {
    mandate: { action: "status" },
    goal: "Confirm dinner",
    venueName: "Bakery",
    phoneNumber: "+34912345678",
  },
  decide_phone_errand: {
    errandId: "none",
    decision: "cancel",
    answer: "Leave it.",
  },
  create_picture: { prompt: "A boat", provider: "google" },
  edit_pictures: { files: ["overseer-file:none"], adjustments: { exposure: 0.1 } },
  picture_settings: {},
  show_in_conversation: { files: ["overseer-file:none"] },
  open_phone_file: { file: "phone-file:00000000-0000-4000-8000-000000000000/1/AAAAAAAAAAAA" },
  finish_photo: { photo: "phone-file:00000000-0000-4000-8000-000000000000/1/AAAAAAAAAAAA" },
  watch_video: { file: "overseer-file:none" },
  save_to_phone: { files: ["overseer-file:none"] },
  run_on_phone: { script: "date" },
  save_to_phone_calendar: { title: "Dentist", start: later, end: "2099-01-03T18:30:00+01:00" },
  remove_from_phone_calendar: { event: "0".repeat(32) },
  change_request: { request_id: "none" },
  stop_request: { request_id: "none" },
  memory_recall: { query: "Book" },
  obsidian_read_note: { path: "Note.md" },
  obsidian_find_notes: { query: "Book" },
  fastmail_search_subjects: { subject: "Book" },
  contacts_find_name: { prefix: "Ana" },
  find_procedures: { task: "Look into it" },
  read_procedure: { name: "look-into-it" },
  change_procedure: { name: "look-into-it", action: "forget" },
  save_procedure: {
    name: "look-into-it",
    title: "looking into it",
    description: "Look into it.",
    procedure: "Look.",
  },
  op_resolve_secret: { reference: "op://Vault/item/field" },
  search_pointers: { query: "Book" },
  peek_context: { pointerId: "none" },
  use_computer: { task: "Say what is open." },
};

const ASKS = "asks on a card";
/** How the call ended, without what differs from one run to the next. */
function outcomeOf(result: any): string {
  const { kind, reason, code, message, data } = result ?? {};
  if (kind === "denied") return `refused: ${reason}`;
  if (kind === "threw") return `threw: ${reason}`;
  if (kind === "unavailable") return `unavailable: ${reason}`;
  if (kind === "error") return `${code}: ${message}`;
  if (data?.status === "unavailable") return `unavailable: ${data.message}`;
  return "done";
}

/** Runs every tool of the request once, and says how each ended. */
async function tryAll(work: Work, screens: Screen[]) {
  work.runtime.watchRules.addRule({ name: "Parcels", action: "badge" });
  const tools = work.bound();
  const ended: Record<string, string> = {};
  const got: Got = new Map();
  const order = Object.keys(ARGUMENTS);
  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
  const names = tools.tools.map(({ name }) => name);
  for (const name of names.toSorted((a, b) => rank(a) - rank(b))) {
    if (ONLY_THERE.has(name)) continue;
    const stop = new AbortController();
    const seen = screens.map(({ socket }) => socket.messages.length);
    // The card is one of this conversation, or of another one that this app shows too.
    const asks = () =>
      screens.some(({ socket }, i) =>
        (socket.messages.slice(seen[i]) as any[]).some(
          ({ open, approval, draft }) =>
            open?.length || approval?.state === "pending" || draft?.state === "pending",
        ),
      );
    let answer: { result: unknown } | undefined;
    const running = (async () => {
      const given = ARGUMENTS[name] ?? {};
      const args = typeof given === "function" ? given(got, work) : given;
      return tools.invoke(name, args, {
        toolCallId: crypto.randomUUID(),
        signal: stop.signal,
        requestedModel: { model: "gpt-6.1-terra", effort: "low" },
      });
    })()
      .catch((error: unknown) => ({ kind: "threw", reason: String(error) }))
      .then((result) => void (answer = { result }));
    await until(() => answer || asks(), `an answer or a card of ${name}`);
    if (answer) {
      got.set(name, answer.result);
      ended[name] = outcomeOf(answer.result);
    } else {
      ended[name] = ASKS;
      stop.abort();
      await running;
    }
  }
  return ended;
}

/** What this daemon cannot do anywhere, because what stands in for the world has no answer to it. */
const NOTHING_TO_FIND: Record<string, string> = {
  calendar_list_upcoming: "unavailable",
  contacts_find_name: "unavailable",
  drive_doc_modified_time: "unavailable",
  fastmail_search_subjects: "unavailable",
  gmail_label_count: "unavailable",
  memory_recall: "unavailable",
  change_procedure: "refused: look-into-it is not in the active skill catalog",
  find_procedures: "unavailable",
  // No other phone is paired, and no phone line is set up.
  send_walking_directions_to_phone: "unavailable",
  place_outbound_phone_errand: "unavailable",
  read_procedure: "unavailable",
  peek_context: "refused: Context pointer not found or inaccessible in this session.",
  change_request: "refused: Nothing was done. There is no such request",
  stop_request: "refused: Nothing was done. There is no such request",
  create_picture: "refused: Add the Google Gemini API key",
  show_in_conversation: 'refused: "overseer-file:none" could not be handed over.',
  finish_photo: "refused: The phone could not.",
  save_to_phone: 'refused: Nothing was saved. "overseer-file:none" could not be handed over.',
};

test("every tool works on every surface of the owner, or says why where it is bound", async () => {
  const launch = spyOn(OperatorDrivers.prototype, "launchProblemReport").mockResolvedValue({
    threadId: "check",
    link: "https://t3.example/threads/local/check",
  });
  onCleanup(() => {
    launch.mockRestore();
  });
  const surfaces = {
    "typed on another computer": await onSurface("typed", { app: "computer" }, tryAll),
    "typed on the daemon's computer": await onSurface(
      "typed",
      { app: "computer", isHost: true },
      tryAll,
    ),
    "typed on the phone": await onSurface("typed", { app: "phone" }, tryAll),
    "call on another computer": await onSurface("call", { app: "computer" }, tryAll),
    "call on the daemon's computer": await onSurface(
      "call",
      { app: "computer", isHost: true },
      tryAll,
    ),
    "call on the phone": await onSurface("call", { app: "phone" }, tryAll),
    "job after the call": await onSurface("job after the call", { app: "phone" }, tryAll),
    "unlocked line": await onSurface("line", { app: "phone" }, tryAll),
    "job after the line": await onSurface("job after the line", { app: "phone" }, tryAll),
  };
  // The same tools, and each ends in the same way.
  const typed = surfaces["typed on another computer"];
  expect(surfaces).toEqual(
    Object.fromEntries(Object.keys(surfaces).map((surface) => [surface, typed])) as never,
  );
  // What is refused everywhere would look the same too.
  const failed = Object.entries(typed).filter(([, end]) => end !== "done" && end !== ASKS);
  expect(failed.map(([name]) => name).toSorted()).toEqual(Object.keys(NOTHING_TO_FIND).toSorted());
  for (const [name, end] of failed) expect(end).toStartWith(NOTHING_TO_FIND[name]!);
  expect(
    Object.keys(typed)
      .filter((name) => typed[name] === ASKS)
      .toSorted(),
  ).toEqual(["ask_to_buy", "draft_message"]);

  // Every other tool of her own is one that says why it is not everywhere.
  const elsewhere = [...SILENT_OWNER_RULES.keys()].filter((name) => !(name in typed));
  expect(elsewhere.toSorted()).toEqual([
    "apparition_host", // Pictures on the screen of a call.
    "ask_owner", // Work that the owner typed asks in the chat itself.
    "end_phone_call",
    "end_voice_call",
    "look_at_phone_screen", // A private call must have a shared screen.
    "read_call_calendar", // What the app shares of its calendar for its own call.
    "send_dtmf",
    "take_photo", // The camera of the phone that the call is on.
    "use_phone_camera",
  ]);
});

/** What a persona that others talk to has in every app, and what only some of them give her. */
const PUBLIC = [
  "add_standing_instruction",
  "ask_to_buy",
  "close_agent",
  "coding_cancel",
  "coding_status",
  "coding_steer",
  "create_picture",
  "decide_phone_errand",
  "delegate_coding",
  "delete_standing_instruction",
  "edit_pictures",
  "find_nearby_place",
  "js",
  "js_add_node_module_dir",
  "js_reset",
  "list_agents",
  "list_connector_event_subscriptions",
  "list_connector_events",
  "list_plugins",
  "list_reminders",
  "list_standing_instructions",
  "list_watch_rules",
  "open_link",
  "open_map",
  "phones_for_calls", // Goes with the next one, and answers only the owner like it.
  "picture_settings",
  "place_outbound_phone_errand",
  "public_web_fetch",
  "public_web_search",
  "read_agent",
  "save_reminder",
  "send_input",
  "show_in_conversation",
  "spawn_agent",
  "subscribe_connector_event",
  "unsubscribe_connector_event",
  "update_connector_event_subscription",
  "update_standing_instruction",
  "wait_agent",
  "walk_to_place",
];
const TYPED = [
  "draft_message",
  "get_daemon_health",
  "remove_watch_rule",
  "session_plan_read",
  "session_plan_update",
];
const OPENS = new Set(["find_nearby_place", "open_link", "open_map", "walk_to_place"]);
const ON_PHONE = ["cancel_after_call_playback", "find_android_intents", "run_android_intent"];
const ON_COMPUTER = ["send_walking_directions_to_phone"];
const DESK = [
  "get_current_model",
  "get_session_voice",
  "list_routines",
  "op_list_items",
  "op_resolve_secret",
];
const CALL = ["ask_owner", "end_voice_call", "nearby_places"];
const CAMERA = ["finish_photo", "take_photo", "use_phone_camera"];

test.each([
  ["typed", { app: "phone" }, [...TYPED, ...ON_PHONE]],
  ["typed", { app: "computer" }, [...TYPED, ...DESK, ...ON_COMPUTER]],
  [
    "typed",
    { app: "computer", isHost: true },
    [...TYPED, ...DESK, ...ON_COMPUTER, "find_procedures", "read_procedure", "use_computer"],
  ],
  ["call", { app: "phone" }, [...CALL, ...ON_PHONE, ...CAMERA]],
  ["call", { app: "computer" }, [...CALL, ...ON_COMPUTER]],
  ["call", { app: "computer", isHost: true }, [...CALL, ...ON_COMPUTER, "use_computer"]],
  // An app that never said that it can open anything is asked for nothing.
  ["typed", { app: "phone", canAct: false }, TYPED],
  ["typed", { app: "computer", canAct: false }, [...TYPED, ...DESK]],
  ["call", { app: "phone", canAct: false }, CALL],
  ["call", { app: "computer", canAct: false }, CALL],
] as const)("a public persona gets nothing more: %s, %p", async (surface, from, more) => {
  const tools = await onSurface(surface, { ...from, persona: "kate-public" }, async (work) =>
    work.bound().tools.map(({ name }) => name),
  );
  const base =
    (from as { canAct?: boolean }).canAct === false
      ? PUBLIC.filter((name) => !OPENS.has(name))
      : PUBLIC;
  expect(tools.toSorted()).toEqual([...base, ...more].toSorted());
});

test("a public persona uses the computer that its call is on", async () => {
  const there = { app: "computer", isHost: true, persona: "kate-public" } as const;
  await onSurface("call", there, async (work) => {
    expect(await use(work, "use_computer", { task: "Read it." })).toMatchObject({
      data: { status: "done", report: "Nothing is open." },
    });
  });
});

test("a job of a public persona ends with its call", async () => {
  const from = { app: "phone", persona: "kate-public" } as const;
  await onSurface("job after the call", from, async (work) => {
    expect(await use(work, "save_reminder", ARGUMENTS.save_reminder as object)).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("no longer active"),
    });
  });
});

/** The owner has a request at work from their phone, and is on a call on the computer. */
async function chatAndCall(helper: Parameters<typeof makeFakeBrainFactory>[0], native?: SkyNative) {
  const extra = await everything();
  const calls = new FakePhoneRealtime();
  const work = await startTypedWork(
    (ledger) => {
      const { desktop, ...options } = extra(ledger);
      const open = native ? () => skyDesktop(native) : desktop!.open;
      const brain = makeFakeBrainFactory(helper);
      return { ...options, openAiRealtime: calls, desktop: { ...desktop!, open, brain } };
    },
    { isOn: true },
    true,
  );
  enrollPhone(work.ledger, "pocket");
  const release = work.keepBusy();
  const phone = await work.owner("app", "pocket", PHONE);
  const asking = phone.say("ask", "Look into it.", [], []);
  await until(() => work.requests.length > 0);
  const chat = work.bound();

  const owner = await work.owner("owner", undefined, COMPUTER);
  await openCall(work.runtime, "owner", owner.socket.epoch, { sessionChannel: "standard" });
  const ids = { voiceSessionId: "owner", providerSessionId: "rtc_owner" };
  expect(work.runtime.engageDesktop(ids)).toBe(true);
  return {
    work,
    fromChat: () =>
      chat.invoke("use_computer", { task: "Read it." }, { toolCallId: crypto.randomUUID() }),
    onCall: () =>
      work.runtime.handleDesktopRequest({
        ...ids,
        turnId: "turn",
        question: "Close the window.",
        trigger: "voice",
        desktopMode: "on",
      }),
    heard: () => calls.delivered.map(({ summary }) => summary),
    async finish() {
      release();
      await asking;
    },
  };
}
const inTurn = () => ({ toolCallId: "step", signal: new AbortController().signal });

test("a spoken request that nobody can confirm does not keep the computer", async () => {
  const { work, onCall, fromChat, heard, finish } = await chatAndCall(() => "Nothing is open.");
  // It reaches the operator, and no answer says so.
  work.loseReceipts();
  await onCall();
  const lost = work.bound();
  expect(heard()).toEqual(["I couldn't confirm the result on your computer."]);
  expect(await fromChat()).toMatchObject({ data: { status: "done" } });
  // The operator has it after all, and can do nothing on the computer any longer.
  await expect(lost.invoke("desktop_list_windows", {}, inTurn())).rejects.toThrow(
    "outside the live grant",
  );
  await until(() =>
    work.ledger.replay("owner", 0).events.some(({ type }) => type === "TaskCancelled"),
  );
  await finish();
});

test("a call hears that nobody knows what came of the last step on the computer", async () => {
  const { native } = fakeMac();
  native.input = async () => ({ kind: "unknown", code: "NoAnswer" });
  const { onCall, fromChat, heard, finish } = await chatAndCall(
    async (_id, _task, _turn, tools) => {
      const seen = await consumeComputerObservation(
        await tools!.invoke("desktop_observe", {}, inTurn()),
        async ({ data }) => (data as { observation: { id: string } }).observation.id,
        "desktop",
      );
      const click = { observation: seen, x: 10, y: 10, button: "left", clicks: 1 };
      await tools!.invoke("desktop_click", click, inTurn());
      return "I clicked it.";
    },
    native,
  );
  expect(await fromChat()).toMatchObject({ data: { inputsTried: 1 } });
  await onCall();
  expect(heard()[0]).toStartWith("I can't tell what came of the last step");
  await finish();
});

const STRANGER = "+12025550177";
const THEIR_WISH = "The owner wants you to use their computer and read what is open.";
const namesOf = (work: Work) => work.bound().tools.map(({ name }) => name);

test("somebody else who calls does not get the owner's computer", async () => {
  const extra = (await everything()) as never;
  const { ask, finished, work } = await setup({ extra, unlock: false, from: STRANGER });
  await ask(THEIR_WISH, []);
  await until(() => finished() === 1);
  expect(namesOf(work)).toContain("read_file");
  expect(namesOf(work)).not.toContain("use_computer");
  expect(
    await work.bound().invoke("use_computer", { task: "Read it." }, { toolCallId: "tried" }),
  ).toMatchObject({ kind: "denied" });
});

test.each([
  ["who calls", { ...line, callerNumber: STRANGER }],
  ["whom she calls", { ...line, callerNumber: STRANGER, callDirection: "outbound" }],
  ["who calls from the owner's number without the phrase", line],
] as const)(
  "somebody else %s does not get the computer on a line that the owner used before",
  async (_who, call) => {
    const extra = (await everything()) as never;
    const { ask, finished, hang, phone, work, sessionId } = await setup({ extra });
    const { runtime, ledger, requests } = work;
    await ask("What is open on my computer?", []);
    await until(() => finished() === 1);
    const owners = work.bound();
    expect(namesOf(work)).toContain("use_computer");
    await hang();
    phone.close();
    await until(() => !runtime.phoneTrustGate(sessionId), "the end of the owner's call");

    const again = { type: "resume", afterSequence: 0, owner: "desktop", ...COMPUTER, ...call };
    const next = await connect(runtime.port!, sessionId, again);
    onCleanup(() => next.close());
    await openCall(runtime, sessionId, next.epoch, call);
    const turn = { providerSessionId: `rtc_${sessionId}`, role: "user" as const, startMs: 90_000 };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text: THEIR_WISH, sources: [] });
    await settledTurn(ledger, sessionId, turn);
    const asked = requests.length;
    const asking = runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: turn.providerSessionId,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction: THEIR_WISH,
      said: [turn],
    });
    if (runtime.sessionAuthState(sessionId) === "owner_locked")
      await expect(asking).rejects.toThrow();
    else {
      await asking;
      await until(() => finished() === 2);
    }
    expect(requests).toHaveLength(asked);
    expect(namesOf(work)).not.toContain("use_computer");
    // Nor does what the owner's call was given work any longer.
    for (const tools of [owners, work.bound()])
      expect(
        await tools.invoke("use_computer", { task: "Read it." }, { toolCallId: "late" }),
      ).toMatchObject({ kind: "denied" });
  },
);

const NOT_HERE = { status: "unavailable", message: "No browser." };
/** The app that asked for it cannot do it, or never says whether it did. */
const failsHere: Answer = (_kind, sessionId) => (sessionId === "owner" ? NOT_HERE : undefined);
const goesQuiet: Answer = (_kind, sessionId) => (sessionId === "owner" ? "nothing" : undefined);
const playsLater: Answer = (kind) => (kind === "run_intent" ? { status: "after_call" } : undefined);
const use = (work: Work, name: string, args: object) =>
  work.bound().invoke(name, args, { toolCallId: crypto.randomUUID() }) as Promise<any>;

test("a link that the computer cannot open opens on the phone", async () => {
  await onSurface(
    "typed",
    { app: "computer", answer: failsHere },
    async (work, [computer, phone]) => {
      expect(await use(work, "open_link", { url: address })).toMatchObject({
        data: { status: "opened", device: "paired_phone" },
      });
      expect([computer!, phone!].map(askedOf)).toEqual([["open_link"], ["open_link"]]);
    },
  );
});

test("a link that the computer may have opened is not opened a second time", async () => {
  await onSurface(
    "call",
    { app: "computer", answer: goesQuiet },
    async (work, [computer, phone]) => {
      const opening = use(work, "open_link", { url: address });
      await until(() => askedOf(computer!).length > 0);
      computer!.socket.close();
      await opening;
      expect([computer!, phone!].map(askedOf)).toEqual([["open_link"], []]);
    },
  );
});

test("an app is found, started and cancelled on the same phone", async () => {
  await onSurface("typed", { app: "computer", answer: playsLater }, async (work, [, phone]) => {
    await use(work, "find_android_intents", { app: "Player" });
    enrollPhone(work.ledger, "tablet", "b".repeat(43));
    const tablet = await work.owner("other", "tablet", PHONE);
    answersActions(tablet, "other", playsLater);
    await use(work, "run_android_intent", { candidateId: CANDIDATE });
    await use(work, "cancel_after_call_playback", {});
    expect(askedOf(phone!)).toEqual(["find_intents", "run_intent", "cancel_after_call_playback"]);
    expect(askedOf(tablet)).toEqual([]);
  });
});

test.each([
  ["watch", false],
  ["ipad", false],
  ["phone", true],
] as const)("no time is lost on asking a call on the %s where it is", async (callOn, tells) => {
  const inVain = Promise.withResolvers<string>();
  const answer: Answer = (kind) => {
    if (kind !== "location" || tells) return;
    inVain.resolve("It was asked, and never answers.");
    return "nothing";
  };
  await onSurface("call", { app: "phone", callOn, answer }, async (work, [device]) => {
    using _ = stoppedClock();
    for (const [name, args] of [
      ["find_nearby_place", { query: "Pharmacy" }],
      ["nearby_places", { category: "amenity:pharmacy" }],
    ] as const) {
      const found = await Promise.race([use(work, name, args), inVain.promise]);
      expect(JSON.stringify(found)).toContain("Blue Pharmacy");
    }
    const asked = askedOf(device!).filter((kind) => kind === "location");
    expect(asked).toHaveLength(tells ? 2 : 0);
  });
});

/** What is in their chat, which the phone line is no part of. This app opened it last. */
const chatOf = ({ ledger }: Work) => ledger.replay("app", 0).events;

test("a link that nothing can open is left in the chat of one on the line", async () => {
  await onSurface("line", { app: "phone", answer: () => NOT_HERE }, async (work) => {
    expect(await use(work, "open_link", { url: address })).toMatchObject({
      data: { status: "in_chat" },
    });
    expect(JSON.stringify(chatOf(work))).toContain(address);
  });
});

test("a request that is stopped while the phone is asked leaves no link", async () => {
  const stop = new AbortController();
  const answer: Answer = () => {
    stop.abort();
    return NOT_HERE;
  };
  await onSurface("line", { app: "phone", answer }, async (work, [phone]) => {
    const call = { toolCallId: "stopped", signal: stop.signal };
    await work.bound().invoke("open_link", { url: address }, call);
    expect(askedOf(phone!)).toEqual(["open_link"]);
    expect(JSON.stringify(chatOf(work))).not.toContain(address);
  });
});

test("a picture that they ask for on the line is shown in their chat", async () => {
  await onSurface("line", { app: "phone" }, async (work, [chat]) => {
    const directory = mkdtempSync(join(tmpdir(), "line-picture-"));
    onCleanup(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "gate.png");
    writeFileSync(path, png(8, 8));
    const showing = use(work, "show_in_conversation", { files: [path] });
    const shown = () => chatOf(work).find(({ type }) => type === "TaskDisplay");
    // A refusal ends it at once.
    await Promise.race([showing, until(shown)]);
    expect(shown()).toMatchObject({ payload: { assets: [{ title: "gate.png" }] } });

    chat!.socket.send({
      ...command("app", chat!.socket.epoch, "seen"),
      source: "android",
      type: "ClientAck",
      payload: { throughSequence: shown()!.sequence, seen: true },
    });
    expect(await showing).toMatchObject({ data: { shown: ["gate.png"], onScreen: true } });
  });
});
