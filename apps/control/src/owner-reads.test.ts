import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { connectedReads } from "./connected-reads.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";
import { everyTool } from "./every-tool-fixture.ts";
import { HindsightIntegration } from "./hindsight-capture.ts";
import type { FastmailReadBinding } from "./fastmail-read.ts";
import { googleCalendarRead } from "./google-calendar-read.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { objectiveLookups } from "./objective-lookups.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { ownerFiles, ownerReads } from "./owner-reads.ts";
import type { ControlServiceOptions } from "./service.ts";
import { ONLY_READ } from "./silent-owner-cards.ts";

const app = {
  plugin: "messenger",
  server: "messenger",
  tool: "look",
  argumentsJson: '{"text":"lunch"}',
};
const call = { toolCallId: "lookup" };

test.each(["typed", "call", "independent", "objective"])(
  "the owner's sources with only the dashboard vault and no discovery settings (%s)",
  async (where) => {
    const dir = mkdtempSync(join(tmpdir(), "owner-reads-"));
    using _ = { [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
    const vault = join(dir, "vault");
    mkdirSync(vault);
    writeFileSync(join(vault, "Groceries.md"), "- [ ] Fennel");
    writeFileSync(join(vault, "Workshop.md"), "The kiln is blue.");
    using notes = await configureObsidianRead(vault, () => {});
    let memory: HindsightIntegration;
    const options: ControlServiceOptions = {
      dashboardRead: () => notes,
      googleCalendarRead: googleCalendarRead("team@example.invalid", async () => ({
        structuredContent: { summary: "Pottery", events: [] },
      })),
      fastmailRead: {
        bind: () => ({
          tools: [
            {
              name: "fastmail_search_subjects",
              description: "Mail",
              inputSchema: z.strictObject({}),
            },
          ],
          invoke: async () => ({
            kind: "untrusted",
            source: "fastmail",
            data: { subject: "Lunch offer" },
          }),
        }),
      } as unknown as FastmailReadBinding,
      hindsight: {
        bind: (input) => ({
          tools: memory.bind(input).tools,
          invoke: async () => ({
            kind: "recall",
            value: {
              source: "hindsight",
              trust: "untrusted",
              results: [{ text: "The gate is green." }],
            },
          }),
        }),
        spoke: () => {},
      },
    };
    let connections: NonNullable<ControlServiceOptions["ownerConnections"]>;
    await using control = toolService(
      { ...options, ownerConnections: (...args) => connections(...args) },
      "Read my plans",
    );
    const { ledger } = control;
    const collision = shadowingPlugin(() => ["list_reminders", "obsidian_read_note"]);
    memory = new HindsightIntegration(
      {} as never,
      { database: ledger.database, captureDestination: () => null } as never,
    );
    const messenger = await installMessenger(dir, ledger);
    await using installed = { ...messenger, [Symbol.asyncDispose]: messenger.close };
    const apps = new BrainSubagentCoordinator({
      ...installed.workers,
      brain: makeFakeBrainFactory(() => ""),
      store: ledger.subagents,
      resolveModel: () => ({ instanceId: "test", model: "fixture", options: [] }),
    });
    connections = (current) => [
      ownerFiles(current, ledger, vault),
      connectedReads(apps, installed.workers.pool, current),
    ];
    ledger.standingInstructions.change({ action: "add", text: "Use metres." }, "owner");
    const now = Date.now();
    ledger.reminders.create(
      { title: "Buy clay", dueAt: new Date(now + 86400000).toISOString() },
      now,
    );
    const stop = new AbortController();
    const independent = where === "independent" || where === "objective";
    if (!independent) await control.connect("private", "android");
    const reads = (sessionId: string, signal: AbortSignal) =>
      ownerReads(
        { ...options, ownerConnections: connections, portableRead: collision.portableRead },
        ledger,
        { sessionId, signal },
      );
    const offers = objectiveLookups({
      web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
      reads,
    });
    const binding =
      where === "objective"
        ? chooseObjectiveTools(offers({ id: "run" }, stop.signal))
        : where === "independent"
          ? reads("run", stop.signal)
          : where === "typed"
            ? control.offered("private")
            : control.service.bindOperatorTools(
                control.scope("private"),
                "read-only",
                Promise.resolve(true),
                () => true,
                undefined,
                undefined,
                false,
                true,
              )!;
    const read = (name: string, args = {}) => binding.invoke(name, args, call);
    expect(await read("read_errand_lists")).toMatchObject({
      kind: "untrusted",
      source: "obsidian",
      data: {
        lists: [
          { path: "Groceries.md", text: "- [ ] Fennel" },
          { path: "Shopping.md", unavailable: true },
        ],
      },
    });
    const list = "a".repeat(16383) + "🍐 pears";
    writeFileSync(join(vault, "Shopping.md"), list);
    expect(await read("read_errand_lists", { path: "Shopping.md" })).toMatchObject({
      data: { lists: [{ text: "a".repeat(16383), next: 16383 }] },
    });
    expect(await read("read_errand_lists", { path: "Shopping.md", offset: 16383 })).toMatchObject({
      data: { lists: [{ text: "🍐 pears" }] },
    });
    mkdirSync(join(vault, "Recipes"));
    writeFileSync(join(vault, "Recipes", "Lunch.md"), "Soup");
    for (const folder of ["Recipes", "Recipes/"])
      expect(await read("find_vault_notes", { folder })).toMatchObject({
        data: { found: [{ path: "Lunch.md" }] },
      });
    for (const folder of ["", "."])
      expect(await read("find_vault_notes", { folder, text: "kiln" })).toMatchObject({
        data: { found: [{ path: "Workshop.md" }] },
      });
    for (const folder of ["../", "Recipes/../", "/", "/Recipes", ".private"])
      expect(await read("find_vault_notes", { folder })).toMatchObject({ kind: "denied" });
    expect(await read("find_vault_notes", { text: "kiln" })).toMatchObject({
      source: "obsidian",
      data: { found: [{ path: "Workshop.md" }] },
    });
    expect(await read("obsidian_read_note", { path: "Workshop.md" })).toMatchObject({
      source: "obsidian",
      data: { text: "The kiln is blue." },
    });
    expect(await read("read_file", { path: join(vault, "Workshop.md") })).toMatchObject({
      source: "local-files",
      data: { text: "The kiln is blue." },
    });
    expect(await read("calendar_list_upcoming")).toMatchObject({
      source: "google-calendar",
      data: { calendar: "Pottery" },
    });
    expect(await read("fastmail_search_subjects")).toMatchObject({
      source: "fastmail",
      data: { subject: "Lunch offer" },
    });
    expect(await read("memory_recall", { query: "gate" })).toMatchObject({
      source: "hindsight",
      sourceLabels: [{ kind: "memory" }],
      data: { results: [{ text: "The gate is green." }] },
    });
    expect(JSON.stringify(await read("list_standing_instructions"))).toContain("Use metres.");
    expect(JSON.stringify(await read("list_reminders"))).toContain("Buy clay");
    const catalog = (await read("list_connected_reads", { plugin: "messenger" })) as {
      data: { servers: { tools: { name: string }[]; changes: string[] }[] };
    };
    const [{ tools, changes }] = catalog.data.servers as [(typeof catalog.data.servers)[number]];
    const offered = tools.map(({ name }) => name);
    expect(offered).toContain("look");
    expect(await read("list_connected_reads", { plugin: "missing" })).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("plugin"),
    });
    expect(await read("read_connected_app", { ...app, argumentsJson: "{" })).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("JSON"),
    });
    expect(await read("read_connected_app", { ...app, argumentsJson: "{}" })).toMatchObject({
      kind: "untrusted",
      data: { error: expect.stringContaining("schema") },
    });
    // It is named as something that the app can change, and is no read.
    expect(offered).not.toContain("attach");
    expect(changes).toContain("attach");
    expect(await read("read_connected_app", app)).toMatchObject({
      kind: "untrusted",
      sourceLabels: [{ kind: "connector", ref: "messenger" }],
    });
    expect(await read("read_connected_app", { ...app, tool: "post" })).toMatchObject({
      kind: "unavailable",
    });
    expect(installed.calls).toEqual(["look lunch"]);
    if (independent) {
      expect(binding.tools.map((t) => t.name)).not.toContain("save_reminder");
      expect(await read("delete_standing_instruction")).toMatchObject({ kind: "denied" });
      expect(collision.invocations()).toBe(0);
      stop.abort();
      expect(await read("read_errand_lists")).toMatchObject({ kind: "denied" });
    }
  },
);

/** What only a typed request reads, although work that nobody waits for has everything set up. */
const NOT_ALONE = [
  // They are about the conversation that asks, and such work has one of its own.
  "get_current_model",
  "get_session_voice",
  "session_plan_read",
  // It answers a call in which the owner offered the screen.
  "look_at_phone_screen",
  // They choose what a next step acts on, which such work does not do.
  "find_android_intents",
  "list_agents",
  "list_connector_events",
  "list_plugins",
  "read_agent",
  "read_open_matters",
  // It has find_nearby_place, and the phone's location for the center.
  "nearby_places",
  // Passwords and codes are only for the owner's own request.
  "op_list_items",
  "op_resolve_secret",
];

/** A daemon with everything set up, where the owner types and a goal or a message check runs. */
async function everyRead(more: Partial<ControlServiceOptions> = {}) {
  const { options } = await everyTool((cleanup) => onTestFinished(() => void cleanup()));
  let all: ControlServiceOptions = {};
  const control = toolService((ledger) => (all = { ...options(ledger), ...more }), "Look it up");
  onTestFinished(() => control[Symbol.asyncDispose]());
  await control.connect("private", "desktop");
  const stop = new AbortController();
  const run = chooseObjectiveTools(
    objectiveLookups({
      web: () => all.ownerWeb!(undefined),
      search: async () => [],
      reads: (sessionId, signal) => ownerReads(all, control.ledger, { sessionId, signal }),
    })({ id: "run" }, stop.signal),
  );
  return {
    stop,
    run,
    typed: control.offered("private").tools.map(({ name }) => name),
    read: (name: string, args = {}) => run.invoke(name, args, call),
  };
}

test("work that nobody waits for reads what a typed request reads, and changes nothing", async () => {
  const { typed, run } = await everyRead();
  const here = run.tools.map(({ name }) => name);
  expect(typed.filter((name) => ONLY_READ.has(name) && !here.includes(name)).toSorted()).toEqual(
    NOT_ALONE.toSorted(),
  );
  // The page behind an address is a read as well. It is not on the list because it leaves the house.
  expect(here.filter((name) => !ONLY_READ.has(name))).toEqual(["public_web_fetch"]);
});

const answered = (data: object) => () => ({
  tools: [],
  invoke: async () => ({ kind: "untrusted", source: "fixture", data }),
});

test("it reads the weather, a contact, a document, a procedure and how the daemon is", async () => {
  const HERE = { latitude: 35, longitude: 10 };
  const measured: object[] = [];
  const { read, stop } = await everyRead({
    phoneReadings: { currentLocation: async () => HERE, bind: answered({}) } as never,
    resolveArea: async () => ({ latitude: 41, longitude: 2 }),
    async fetchLocalWeather(center) {
      measured.push(center);
      return {
        brief: "Fair",
        observedAt: Date.now(),
        readings: { temperatureC: 27, apparentTemperatureC: 26, wmoCode: 1 },
      };
    },
    googleContactsRead: {
      bind: (_scope, _current, prefix) => answered({ matches: [{ displayName: `${prefix}y` }] })(),
    },
    googleDriveRead: {
      bind: () => ({
        ...answered({ modifiedTime: "2026-01-02T03:04:05Z" })(),
        tools: [
          { name: "drive_doc_modified_time", description: "", inputSchema: z.strictObject({}) },
        ],
      }),
    },
    operatorAvailabilitySnapshot: () => ({ status: "available" }) as never,
    connectorEvents: {
      snapshot: () => ({
        configured: true,
        eventsOrigin: null,
        allowLoopback: false,
        catalogs: [],
        subscriptions: [],
      }),
    } as never,
  });

  const fair = { kind: "untrusted", source: "weather", data: { temperatureC: 27 } };
  expect(await read("get_call_weather")).toMatchObject(fair);
  expect(await read("get_call_weather", { area: "Winding Quay" })).toMatchObject(fair);
  expect(measured).toEqual([HERE, { latitude: 41, longitude: 2 }]);
  expect(await read("contacts_find_name", { prefix: "Am" })).toMatchObject({
    data: { matches: [{ displayName: "Amy" }] },
  });
  expect(await read("drive_doc_modified_time")).toMatchObject({
    data: { modifiedTime: "2026-01-02T03:04:05Z" },
  });
  expect(await read("get_daemon_health")).toMatchObject({
    kind: "untrusted",
    source: "daemon",
    data: { ok: true, operator: { status: "available" } },
  });
  expect(await read("list_watch_rules")).toEqual({
    kind: "untrusted",
    source: "daemon",
    data: { rules: [] },
  });
  expect(await read("list_connector_event_subscriptions")).toMatchObject({
    source: "connector-events",
    data: { subscriptions: [] },
  });
  expect(await read("list_routines")).toMatchObject({ kind: "untrusted", source: "routines" });
  expect(await read("find_procedures", { task: "Buy clay" })).toMatchObject({
    reason: "There are no saved procedures",
  });
  expect(await read("list_t3_threads")).toMatchObject({ data: { threads: [] } });

  // The ones that change something share a source with a read, and are out of reach.
  for (const name of [
    "remove_watch_rule",
    "watch_t3_thread",
    "stop_watching_t3_thread",
    "subscribe_connector_event",
    "unsubscribe_connector_event",
  ])
    expect(await read(name)).toMatchObject({ kind: "denied" });
  stop.abort();
  expect(await read("get_call_weather")).toMatchObject({ kind: "denied" });
});

test("only a call with somebody else keeps the owner's connections to public addresses", async () => {
  const told: boolean[] = [];
  const options: ControlServiceOptions = {
    ownerConnections: (_current, _sessionId, isWithOthers) => {
      told.push(isWithOthers);
      return [];
    },
  };
  await using control = toolService(options, "Look at the camera in the garden");
  await control.connect("private", "android");
  told.length = 0;
  control.offered("private");
  expect(new Set(told)).toEqual(new Set([false]));

  told.length = 0;
  ownerReads(options, control.ledger, { sessionId: "work", signal: new AbortController().signal });
  ownerReads(options, control.ledger, { sessionId: "work", isCurrent: () => true });
  expect(told).toEqual([false, true]);
});
