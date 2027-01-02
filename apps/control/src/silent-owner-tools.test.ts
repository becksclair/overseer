/**
 * Every tool that Overseer binds of its own, in a follow-up that it starts while the owner has said
 * nothing since the last reply. The service, its cards, the coding lane, the phone errands and the
 * definitions of the tools are the real ones. What the tools reach is made up and only notes that
 * it was reached.
 */
import { afterEach, expect, test } from "bun:test";
import { callCalendarRead } from "./call-calendars.ts";
import { until } from "@overseer/test-support";
import { toolService } from "./control-service-fixture.ts";
import { everyTool, never } from "./every-tool-fixture.ts";
import { nodeReplToolNames } from "./node-repl-worker.ts";
import { ObjectiveTool } from "./objective-tool.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import type { RequestProgress } from "./request-progress.ts";
import type { ControlServiceOptions, DesktopLookup } from "./service.ts";
import { SILENT_OWNER_RULES, UnjudgedToolError } from "./silent-owner-cards.ts";

const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  draftCards: 1,
  reminderCreateCards: 1,
};
const MAC = { ...CARDS, desktopMapActions: 1 };
const PHONE = { ...CARDS, phoneActions: 1, intentActions: 1, photoActions: 1 };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Where a request comes from, which decides the tools that it gets. */
type From =
  | "computer"
  | "phone app"
  | "voice call"
  | "phone app call"
  | "phone call"
  | "unlocked"
  | "handed over"
  | "contact"
  | "drive";

/** Everything the service can bind, with the owner's plugins and phone line at full access. */
async function everything(from: From) {
  const { options, noted, reached } = await everyTool((cleanup) => cleanups.push(cleanup));
  const phoneLine = {
    placeCall: noted("place_outbound_phone_errand", { ok: true }),
    subscribe: () => () => {},
  };
  const errands = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => service.ledger.phoneLineSettings(),
    phoneLineControl: phoneLine as never,
    callPhones: { list: () => [], missing: () => [], nameOf: () => "", onCallNews: () => () => {} },
    researchSources: {},
  });
  cleanups.push(() => errands.close());

  const service = toolService(
    (ledger): ControlServiceOptions => ({
      ...options(ledger),
      ...(!from.startsWith("phone app") && {
        authenticate: () => ({ kind: "admin", ownedDesktop: true }) as const,
      }),
      outboundErrandTool: (input) => errands.bindOwnerTool(input),
      canPeekContext: () => true,
      isVoiceCallActive: () => from === "voice call",
      requestVoiceCallEnd: noted("end_voice_call"),
      isPhoneCallSession: () => from === "phone call" || from === "unlocked",
    }),
    "Do both things",
  );
  cleanups.push(() => service[Symbol.asyncDispose]());

  const isPhone = from === "phone app" || from === "phone app call";
  const client = await service.connect(
    "owner",
    isPhone ? "android" : "desktop",
    isPhone ? PHONE : MAC,
  );
  // The phone does what it is asked to do.
  client.socket.addEventListener("message", ({ data }) => {
    const { type, requestId, connectionEpoch, action } = JSON.parse(String(data));
    if (type !== "phone.action") return;
    reached.push(action.kind);
    const result = { status: "requested" };
    client.socket.send(
      JSON.stringify({
        type: "phone.result",
        sessionId: "owner",
        connectionEpoch,
        requestId,
        result,
      }),
    );
  });
  const progress: RequestProgress = { run: 1, additions: 0, isOwnerSilent: true };
  const lookup: DesktopLookup | undefined =
    from === "contact"
      ? { kind: from, prefix: "Am" }
      : from === "drive"
        ? { kind: from }
        : undefined;
  let jobActive = true;
  const line = from === "unlocked" || from === "handed over";
  const isSpoken = from === "voice call" || from === "phone app call" || line;
  /** The tools of a request, as the runtime binds them. */
  const bind = () =>
    service.service.bindOperatorTools(
      service.scope("owner"),
      isSpoken ? "read-only" : "user",
      Promise.resolve(true),
      () => from !== "handed over",
      { isCurrent: () => true, read: () => ({}) as never },
      lookup,
      false,
      isSpoken,
      from === "phone call"
        ? { trustTier: "owner" }
        : from === "unlocked"
          ? { trustTier: "owner", authState: "owner_unlocked" }
          : undefined,
      {
        progress: () => progress,
        ...(from === "handed over" && {
          fromOwnerLine: true,
          afterCall: { ownerHolds: () => true, jobRuns: () => jobActive },
        }),
        ...(from === "voice call" && { askOwner: () => true }),
        ...(from === "computer" && {
          previousTask: { isCorrectable: noted("correct", true) },
        }),
        ...((from === "computer" || line) && {
          objectives: new ObjectiveTool(
            service.ledger,
            { sessionId: "owner", lane: "work" },
            () => undefined,
            () => false,
          ),
          requestChanges: { change: noted("change_request"), stop: noted("stop_request") },
          callCalendar: callCalendarRead(() => undefined),
        }),
      },
    )!;
  return {
    ...service,
    client,
    progress,
    bind,
    reached,
    endJob: () => {
      jobActive = false;
    },
  };
}
type At = Awaited<ReturnType<typeof everything>>;

/** Calls for the tools that ask by themselves, which first check what they are asked to do. */
async function wellFormed({ service, bind, progress }: At) {
  const rule = service.watchRules.addRule({ name: "Watch", action: "badge" });
  progress.isOwnerSilent = false;
  const coding = bind();
  const job = coding.tools.some(({ name }) => name === "delegate_coding")
    ? await coding.invoke("delegate_coding", { task: "First job" }, { toolCallId: "first" })
    : undefined;
  progress.isOwnerSilent = true;
  const { jobId } = (job ?? {}) as { jobId?: string };
  return {
    open_link: { url: "https://example.test/confirm" },
    remove_watch_rule: { ruleId: rule.id },
    ask_to_buy: {
      shop: "Paper & Twine",
      items: [{ name: "Notebook", quantity: 1 }],
      total: 9.5,
      currency: "EUR",
    },
    draft_message: {
      recipient: { name: "Amparo", address: "amparo@example.invalid" },
      subject: "The frame",
      body: "It is ready.",
    },
    delegate_coding: { task: "Second job" },
    coding_steer: { jobId, message: "Go on" },
    coding_cancel: { jobId },
    place_outbound_phone_errand: {
      mandate: { action: "status" },
      goal: "Confirm dinner",
      venueName: "Bakery",
      phoneNumber: "+34912345678",
    },
    subscribe_connector_event: { plugin: "fixture", server: "fixture", eventName: "chat" },
    update_connector_event_subscription: { id: "subscription", action: "pause" },
    unsubscribe_connector_event: { id: "subscription" },
  } as Record<string, object>;
}

/** Calls a tool until it answers or shows a card, which then goes away unanswered. */
async function call(at: At, name: string, args: object) {
  const before = at.client.messages.length;
  const card = () =>
    at.client.messages
      .slice(before)
      .find((message) => Object.values(message).some((part) => part?.state === "pending"));
  const stop = new AbortController();
  let result: unknown;
  let isOver = false;
  const running = Promise.resolve(
    at.bind().invoke(name, args, { toolCallId: crypto.randomUUID(), signal: stop.signal }),
  )
    .catch((error: unknown) => String(error))
    .then((value) => {
      result = value;
      isOver = true;
    });
  await until(() => isOver || card() !== undefined, `an answer or a card of ${name}`);
  const isAsked = card() !== undefined;
  stop.abort();
  await running;
  return { isAsked, result };
}

const SOURCES: From[] = [
  "computer",
  "phone app",
  "voice call",
  "phone app call",
  "phone call",
  "contact",
  "drive",
];

test("each tool that can be bound has a rule, and each rule belongs to a tool", async () => {
  const bound = new Set<string>();
  for (const from of SOURCES)
    for (const { name } of (await everything(from)).bind().tools) bound.add(name);
  expect([...bound].toSorted()).toEqual([...SILENT_OWNER_RULES.keys()].toSorted());
});

test.each(SOURCES)("each tool of a request by %s keeps its rule", async (from) => {
  const at = await everything(from);
  const calls = await wellFormed(at);
  const kept: Record<string, string> = {};
  const expected: typeof kept = {};
  for (const { name } of at.bind().tools) {
    const rule = SILENT_OWNER_RULES.get(name)!;
    const before = at.reached.length;
    const { isAsked, result } = await call(at, name, calls[name] ?? {});
    const isReached = at.reached.length > before;
    const asks = rule === "card" || rule === "destroys" || rule === "own_card";
    expected[name] = asks ? "asked first" : rule === "refused" ? "refused" : "not asked";
    if (isAsked) kept[name] = isReached ? "asked too late" : "asked first";
    else if (JSON.stringify(result).includes("Only the owner's own words"))
      kept[name] = isReached ? "refused too late" : "refused";
    else kept[name] = "not asked";
  }
  expect(kept).toEqual(expected);
});

test.each(["voice call", "phone app", "unlocked", "handed over"] as const)(
  "a silent follow-up can start coding without a card (%s)",
  async (from) => {
    const at = await everything(from);
    const { isAsked, result } = await call(at, "delegate_coding", { task: "Check the formatter." });
    expect(isAsked).toBe(false);
    expect(result).toMatchObject({ status: "started" });
    expect(at.reached).toContain("send");
  },
);

test("a tool that nobody has judged asks, and binding it is an error", async () => {
  const at = await everything("computer");
  expect(await call(at, "brand_new_tool", {})).toMatchObject({ isAsked: true });

  await using other = toolService(
    { ownerWeb: () => ({ tools: [{ name: "brand_new_tool" }] as never, invoke: never }) },
    "Do both things",
  );
  await other.connect("owner", "desktop", CARDS);
  expect(() => other.offered("owner")).toThrow(UnjudgedToolError);
});

const names = async (from: From) => {
  const at = await everything(from);
  at.progress.isOwnerSilent = false;
  return at.bind().tools.map(({ name }) => name);
};

test.each([...SOURCES, "unlocked", "handed over"] as From[])(
  "she has her JavaScript session in a request by %s, also after she read something from outside",
  async (from) => {
    const at = await everything(from);
    for (const isOwnerSilent of [true, false]) {
      at.progress.isOwnerSilent = isOwnerSilent;
      for (const name of nodeReplToolNames)
        expect(
          await at
            .bind()
            .invoke(
              name,
              {},
              { toolCallId: crypto.randomUUID(), untrustedSources: ["fastmail", "portable-mcp"] },
            ),
        ).toMatchObject({ kind: "result" });
    }
    expect(at.reached).toEqual([...nodeReplToolNames, ...nodeReplToolNames]);
  },
);

test("the job that survives hang-up can still invoke its tools", async () => {
  const at = await everything("handed over");
  at.progress.isOwnerSilent = false;
  const tools = at.bind();
  const invoke = (name: string) => tools.invoke(name, {}, { toolCallId: crypto.randomUUID() });
  expect(await invoke("js")).toMatchObject({ kind: "result" });
  expect(at.reached).toContain("js");
  expect(await invoke("session_plan_read")).toMatchObject({
    kind: "untrusted",
    source: "session-plan",
  });
  expect(await invoke("get_daemon_health")).toMatchObject({ kind: "result", ok: true });
  at.endJob();
  expect(await invoke("js")).toMatchObject({ kind: "denied" });
  expect(await invoke("session_plan_read")).toMatchObject({ kind: "denied" });
  expect(await invoke("get_daemon_health")).toMatchObject({ kind: "denied" });
});

test.each(["computer", "phone app", "voice call", "unlocked", "handed over"] as const)(
  "a way to do something that is learned by %s is found by a later request",
  async (from) => {
    const at = await everything(from);
    at.progress.isOwnerSilent = false;
    const invoke = (name: string, args: object) =>
      at.bind().invoke(name, args, { toolCallId: crypto.randomUUID() });
    const name = "book-the-court";
    const description = "Book the tennis court on the club's page.";
    const procedure = "Open the page of the week first. The day page shows no free hours.";
    expect(
      await invoke("save_procedure", { name, title: "the court", description, procedure }),
    ).toMatchObject({
      status: "saved",
    });
    expect(await invoke("find_procedures", { task: "tennis court" })).toMatchObject({
      data: { procedures: [{ name, description }] },
    });
  },
);

test("an unlocked owner can reach the tools of chat and its selected lookups", async () => {
  const line = await names("unlocked");
  const handedOver = await names("handed over");
  expect(line.filter((name) => !handedOver.includes(name)).toSorted()).toEqual([
    "end_phone_call",
    "send_dtmf",
  ]);
  const chat = new Set([
    ...(await names("computer")),
    ...(await names("drive")),
    ...(await names("contact")),
  ]);
  expect([...chat].filter((name) => !line.includes(name)).toSorted()).toEqual([
    // The line has no preceding typed dispatch in the owner's desktop session.
    "mark_owner_correction",
  ]);
  expect(line.length).toBe(new Set(line).size);
  for (const name of [
    "drive_doc_modified_time",
    "contacts_find_name",
    "delegate_coding",
    "coding_status",
    "coding_cancel",
    "coding_steer",
    "js",
    "js_reset",
    "js_add_node_module_dir",
    "op_list_items",
    "op_resolve_secret",
    "draft_message",
    "find_procedures",
    "read_procedure",
    "get_call_weather",
    "find_nearby_place",
    "send_walking_directions_to_phone",
  ])
    expect(chat.has(name)).toBe(true);
});
