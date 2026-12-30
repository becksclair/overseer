import { until } from "@overseer/test-support";
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  collidingPortable,
  connect,
  daemonParts,
  enrollPhone,
  onCleanup,
  outcomes,
  RecordingT3,
  SETTINGS,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { brainSubagentToolNames, BrainSubagentCoordinator } from "./brain-subagents.ts";
import { connectorEventToolNames } from "./connector-event-tools.ts";
import { contextPointerToolNames } from "./context-pointer-peek.ts";
import { daemonPolicyToolNames } from "./daemon-tool-policy.ts";
import { deviceTools } from "./device-tools.ts";
import { gmailLabelReadToolName } from "./gmail-label-read.ts";
import { googleContactsReadToolName } from "./google-contacts-read.ts";
import { googleDriveReadToolName } from "./google-drive-read.ts";
import { hindsightToolNames } from "./hindsight-capture.ts";
import { markCorrectionToolName } from "./learning/brain-learning-tools.ts";
import {
  findProceduresToolName,
  readProcedureToolName,
  changeProcedureToolName,
  saveProcedureToolName,
} from "./learning/discovery.ts";
import { nodeReplToolNames } from "./node-repl-worker.ts";
import { onePasswordToolNames } from "./onepassword-secrets.ts";
import { endPhoneCallToolName, sendDtmfToolName } from "./phone-call-tools.ts";
import { readOpenMattersToolName } from "./open-matters.ts";
import { decidePhoneErrandToolName, placeOutboundPhoneErrandToolName } from "./outbound-errand.ts";
import { controlPrompts } from "./prompts/index.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import { PUBLIC_WEB_TOOL_NAMES } from "./public-web-verify.ts";
import { reminderChangeTools } from "./reminder-changes.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";
import { showInConversation } from "./show-files.ts";
import { WHAT_TEXTS_ARE } from "./phone-texts.ts";
import { HEARD, NO_SMS, placeOf, sourceFacts } from "./source-facts.ts";
import { standingTools } from "./standing-instructions.ts";
import { t3WatchTools } from "./t3-watch-tools.ts";
import { endVoiceCallToolName } from "./voice-call-tools.ts";
import { voicePlaces } from "./voice-places.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { sceneHostTool } from "./voice-scenes.ts";
import { workerLaneToolNames } from "./worker-lane.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import type { Ledger } from "./ledger.ts";
import {
  configureObsidianRead,
  obsidianFindNotesToolName,
  obsidianReadNoteToolName,
} from "./obsidian-read.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { OverseerMcpOAuthProvider } from "./portable-mcp-oauth.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { REPLY_IS_FOR_VOICE } from "./voice-note.ts";
import { z } from "zod";

useBrainDaemon();

const NOT_EMPTY = "so what is there is unknown here, not empty.";
const FILES = "files on Overseer's computer";
/** What a turn has of its own wherever it was asked, and by its workers and their plugins. */
const reach = (own: string, files: string, ...plugins: string[]) =>
  [
    `Owner data in reach (no order): own tools (${own})`,
    ...(files ? [`general worker (${files})`] : []),
    ...(plugins.length ? [`plugin worker (${plugins.join("; ")})`] : []),
  ].join(", ") + ".";
const beyond = (sources: string) => `Out of reach: ${sources}, ${NOT_EMPTY}`;
const NO_CALENDAR =
  "No Google Calendar is connected to Overseer. A paired Android phone can share its calendar and take changes to it through the app’s calendar setting. An iPad can share its calendar during a private call.";
/** With all the sources there, for a request that has them and one that has only workers. */
const ALL_OWN = "calendar, errand lists, mail, notes, past conversations, reminders";
const ALL = reach(ALL_OWN, `${FILES}, notes`);

const reading = (name: string) => ({
  bind: () => ({
    tools: [{ name, description: "Fixture read", inputSchema: z.strictObject({}) }],
    invoke: async () => ({ kind: "denied" as const, reason: "Nothing here reads it" }),
  }),
});

type Part = "calendar" | "mail" | "notes" | "note search" | "workers";

/** A daemon with the owner's sources connected, unless a test leaves some of them out. */
async function daemon(asker: "phone" | "desktop", setup: { without?: readonly Part[] } = {}) {
  const has = (part: Part) => !setup.without?.includes(part);
  const deviceId = crypto.randomUUID();
  const { directory, fixture, openLedger, start } = await daemonParts(() =>
    asker === "phone" ? { kind: "device", deviceId } : { kind: "admin" },
  );
  const ledger = openLedger("brain");
  if (asker === "phone") enrollPhone(ledger, deviceId);

  const vault = join(directory, "vault");
  mkdirSync(vault);
  writeFileSync(join(vault, "Groceries.md"), "- [ ] Oat milk\n");
  const notes = has("notes")
    ? await configureObsidianRead(vault, () => {}, {
        pathsJson: has("note search") ? JSON.stringify(["Groceries.md"]) : undefined,
        onInvalid: () => {},
      })
    : undefined;
  if (notes) onCleanup(() => notes[Symbol.dispose]());

  const brainSubagents = has("workers") ? workers(ledger, directory, notes && vault) : undefined;
  const options = {
    ...(has("calendar") && {
      googleCalendarRead: reading(
        googleCalendarReadToolName,
      ) as unknown as OperatorRuntimeOptions["googleCalendarRead"],
    }),
    ...(has("mail") && {
      fastmailRead: reading(
        fastmailReadToolName,
      ) as unknown as OperatorRuntimeOptions["fastmailRead"],
    }),
    obsidianRead: () => notes,
    dashboardRead: () => notes,
    deferredTools: new DeferredToolRegistry(),
    ...(brainSubagents && { brainSubagents }),
  } satisfies Partial<OperatorRuntimeOptions>;
  const open = (more: Partial<OperatorRuntimeOptions> = {}) =>
    start(ledger, new RecordingT3(), true, undefined, undefined, { ...options, ...more });
  /** Starts a daemon on the ledger as it is now, as if this one had ended without a word. */
  async function openAfterCrash() {
    const path = join(directory, "crashed.sqlite");
    ledger.database.run("VACUUM INTO ?", [path]);
    const left = openLedger("brain", path);
    onCleanup(() => left.close());
    const restarted = await start(left, new RecordingT3(), true, undefined, undefined, {
      ...options,
      brainSubagents: brainSubagents && workers(left, directory, notes && vault),
    });
    onCleanup(() => restarted.runtime.close());
    return { ledger: left, runtime: restarted.runtime };
  }

  return { directory, fixture, ledger, open, openAfterCrash, brainSubagents };
}

function workers(ledger: Ledger, directory: string, notesFolder?: string, now?: () => number) {
  const stateDirectory = join(directory, "plugin-state");
  return new BrainSubagentCoordinator({
    brain: {
      createSubagent: async () => {
        throw new Error("No worker starts here");
      },
      discard: async () => {},
    } as unknown as ConstructorParameters<typeof BrainSubagentCoordinator>[0]["brain"],
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool: new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.database),
      stateStore: ledger.plugins,
      stateDirectory,
    }),
    stateDirectory,
    pluginsRoots: [join(directory, "plugins")],
    resolveModel: () => ({ instanceId: "test", model: "test-model", options: [] }),
    allowResults: () => true,
    notesFolder,
    ...(now && { now }),
  });
}

type SignIn = "connected" | "expired" | "disconnected";

/** Installs and enables a plugin that needs a sign-in, as Settings would. */
async function installPlugin(
  { directory, ledger }: Pick<Awaited<ReturnType<typeof daemon>>, "directory" | "ledger">,
  plugin: string,
  signIn: SignIn | { expires_in: number },
) {
  const root = join(directory, "plugins", plugin);
  mkdirSync(root, { recursive: true });
  const schemas = "https://agent-plugins.org/schemas/1.0.0";
  const url = `https://${plugin}.invalid/mcp`;
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({
      $schema: `${schemas}/plugin.schema.json`,
      name: plugin,
      description: "All that this fixture is for",
      extensions: { "com.openai": { interface: { shortDescription: "Fixture connector" } } },
    }),
  );
  writeFileSync(
    join(root, "mcp.json"),
    JSON.stringify({
      $schema: `${schemas}/mcp.schema.json`,
      mcpServers: {
        main: {
          type: "streamable-http",
          url,
          extensions: { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" } } } },
        },
      },
    }),
  );
  if (signIn !== "disconnected")
    await new OverseerMcpOAuthProvider({
      stateDirectory: join(directory, "plugin-state"),
      id: { plugin, server: "main" },
      serverUrl: url,
      interactive: true,
    }).saveTokens({
      access_token: "fixture",
      token_type: "Bearer",
      ...(signIn === "connected"
        ? { refresh_token: "fixture" }
        : signIn === "expired"
          ? { expires_in: 0 }
          : signIn),
    });
  ledger.plugins.upsertInstallation({ plugin, enabled: true });
}

const NO_TOOLS =
  "This turn has no tools, so it cannot look anything up, start or ask a worker, or act.";
const OUT_OF_REACH =
  "It cannot reach the owner's calendar, mail, or notes. What this conversation does not already hold of them is unknown here, not empty.";
/** What it hears of texts is the same for each of these turns, and has a test of its own. */
const TEXTS = `${WHAT_TEXTS_ARE} ${NO_SMS}`;
// On a call, who the reply is for comes after the device.
const factsOf = (deviceContext: string) => {
  const [, ...parts] = deviceContext.split("\n\n").filter((part) => part !== REPLY_IS_FOR_VOICE);
  return parts.join("\n\n").replace(` ${TEXTS}`, "");
};

const factsWith = (...tools: string[]) =>
  sourceFacts({
    tools: new Set(tools),
    hadNoToolsBefore: false,
    connected: { calendar: false, mail: false, notes: false },
    workerReads: { files: false, notes: false },
    listsInNotes: false,
    usablePlugins: [],
    voiceHas: [],
  });
test("a turn that can look things up knows what the owner calls a text, and whether SMS are there", () => {
  expect(factsWith("list_reminders")).toEndWith(TEXTS);
  expect(factsWith("read_phone_texts")).toEndWith(WHAT_TEXTS_ARE);
  expect(factsWith("read_phone_texts")).toContain("own tools (text messages)");
  expect(factsWith()).not.toContain("SMS");
});

/** Asks one thing, typed or on a call, and returns what the Brain was told about its turn. */
async function asked(
  from: "phone" | "desktop" | "call",
  setup: Parameters<typeof daemon>[1] & {
    plugins?: Readonly<Record<string, SignIn>>;
    memory?: NonNullable<OperatorRuntimeOptions["hindsight"]>;
    own?: NonNullable<OperatorRuntimeOptions["portableRead"]>;
    web?: NonNullable<OperatorRuntimeOptions["ownerWeb"]>;
  } = {},
) {
  const asker = from === "phone" ? "phone" : "desktop";
  const parts = await daemon(asker, setup);
  const { fixture, ledger, open, brainSubagents } = parts;
  for (const [plugin, signIn] of Object.entries(setup.plugins ?? {}))
    await installPlugin(parts, plugin, signIn);
  await brainSubagents?.listPlugins();
  const { runtime } = await open({
    openAiRealtime: new FakePhoneRealtime(),
    ...(setup.memory && { hindsight: setup.memory }),
    ...(setup.own && { portableRead: setup.own }),
    ...(setup.web && { ownerWeb: setup.web }),
  });
  const control = await connect(runtime.port!, "chat", {
    type: "start",
    owner: asker === "phone" ? "android" : "desktop",
  });
  try {
    if (from === "call") {
      await openCall(runtime, "chat", control.epoch, { sessionChannel: "standard" });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "chat",
        providerSessionId: "rtc_chat",
        providerCallId: "ask",
        name: "delegate_to_operator",
        instruction: "Am I free this afternoon?",
      });
    } else
      control.send({
        ...task("chat", control.epoch, "c1", "Am I free this afternoon?"),
        source: asker === "phone" ? "android" : "desktop",
      });
    await until(() => outcomes(ledger, "chat").length === 1);
    const { deviceContext, tools, userTexts } = fixture.requests[0]!;
    expect(userTexts.join()).toContain("Am I free this afternoon?");
    return { tools, deviceContext, facts: factsOf(deviceContext) };
  } finally {
    control.close();
    await runtime.close();
    ledger.close();
  }
}

const web = () => createPublicWebVerifyBinding({ ownerResearch: true });
test("on a call she is told where opening hours come from, as in the chat, if she can look there", async () => {
  const guidance = controlPrompts("en").visitHours("web");
  for (const from of ["call", "phone"] as const) {
    expect((await asked(from, { web })).deviceContext.split("\n\n")).toContain(guidance);
    expect((await asked(from)).deviceContext).not.toContain("Opening hours");
  }
});

/** Workers that have found the plugin gmail, by a clock that the test can move. */
async function inventory(signIn: SignIn | { expires_in: number }) {
  const parts = await daemon("phone", { without: ["workers"] });
  onCleanup(() => parts.ledger.close());
  await installPlugin(parts, "gmail", signIn);
  const clock = { ahead: 0, read: () => {} };
  const coordinator = workers(parts.ledger, parts.directory, undefined, () => {
    clock.read();
    return Date.now() + clock.ahead;
  });
  onCleanup(() => coordinator.close());
  await coordinator.lookAtPlugins();
  expect(coordinator.usablePlugins()).toEqual(["gmail"]);
  // That started a look of its own.
  await coordinator.lookAtPlugins();
  return { ...parts, clock, coordinator };
}

/** One that is new has to go to the places or to the rest, in source-facts.ts. */
test("it is known of every tool whether it searches something of the owner's", () => {
  const names = [
    ...daemonPolicyToolNames,
    ...standingTools.map(({ name }) => name),
    ...hindsightToolNames,
    ...workerLaneToolNames,
    ...brainSubagentToolNames,
    ...connectorEventToolNames,
    ...contextPointerToolNames,
    ...onePasswordToolNames,
    ...nodeReplToolNames,
    ...PUBLIC_WEB_TOOL_NAMES,
    ...reminderChangeTools.map(({ name }) => name),
    ...t3WatchTools.map(({ name }) => name),
    ...deviceTools.map(({ name }) => name),
    saveReminderTool.name,
    "draft_message",
    showInConversation.name,
    sceneHostTool.name,
    voicePlaces.name,
    fastmailReadToolName,
    googleCalendarReadToolName,
    googleContactsReadToolName,
    googleDriveReadToolName,
    gmailLabelReadToolName,
    obsidianFindNotesToolName,
    obsidianReadNoteToolName,
    findProceduresToolName,
    readProcedureToolName,
    saveProcedureToolName,
    changeProcedureToolName,
    markCorrectionToolName,
    SESSION_PLAN_READ_TOOL_NAME,
    SESSION_PLAN_UPDATE_TOOL_NAME,
    endPhoneCallToolName,
    sendDtmfToolName,
    endVoiceCallToolName,
    placeOutboundPhoneErrandToolName,
    decidePhoneErrandToolName,
    readOpenMattersToolName,
  ];
  expect(names.filter((name) => placeOf(name) === name)).toEqual([]);
  expect(new Set(names.flatMap((name) => placeOf(name) ?? []))).toEqual(
    new Set([
      "calendar",
      "contacts",
      "long-term memory",
      "mail",
      "notes",
      "past conversations",
      "reminders",
    ]),
  );
});

/** How the call line knows a plugin that `installPlugin` has put there. */
const connected = (name: string) => ({ name, description: "Fixture connector" });

describe("what a turn knows about the sources it has", () => {
  // One place left out made the ones it was told of look like all there are.
  describe.each([
    ["without WhatsApp", {}, []],
    ["with WhatsApp", { "whatsapp-mcp": "connected" }, ["whatsapp-mcp"]],
  ] as const)("%s", (_, plugins, chats) => {
    test("on a call she gets the same readers as on the computer", async () => {
      expect((await asked("call", { plugins })).facts).toBe(
        reach(ALL_OWN, `${FILES}, notes`, ...chats) + "\n\n" + HEARD,
      );
    });

    test("typed on the phone, it includes the mail reader", async () => {
      const { facts, tools } = await asked("phone", { plugins });
      expect(tools).toContain("tool_search");
      expect(facts).toBe(reach(ALL_OWN, `${FILES}, notes`, ...chats));
    });

    test("typed on the computer, it hears of its own tools too", async () => {
      const { facts, tools } = await asked("desktop", { plugins });
      // They are bound but wait behind the search, so the offered list alone would mislead.
      expect(tools).toContain("tool_search");
      expect(tools).not.toContain(googleCalendarReadToolName);
      expect(facts).toBe(reach(ALL_OWN, `${FILES}, notes`, ...chats));
    });
  });

  test("it hears of the long-term memory that it can recall", async () => {
    const memory = {
      bind: () => ({
        tools: hindsightToolNames.map((name) => ({ name, inputSchema: z.strictObject({}) })),
      }),
      spoke() {},
      recallBackground: async () => [],
    } as unknown as NonNullable<OperatorRuntimeOptions["hindsight"]>;
    const { facts } = await asked("call", { memory });
    expect(facts).toStartWith(
      "Owner data in reach (no order): own tools (calendar, errand lists, long-term memory, mail, notes, past conversations, reminders), ",
    );
  });

  test("a tool that nobody has placed yet is named as it is, not left out", async () => {
    const own = collidingPortable("find_recipe").portableRead!;
    expect((await asked("phone", { own })).facts).toStartWith(
      "Owner data in reach (no order): own tools (calendar, errand lists, find_recipe, mail, notes, past conversations, reminders), ",
    );
  });

  test("a source that no app has is not offered elsewhere", async () => {
    const { facts } = await asked("phone", { without: ["calendar", "mail"] });
    expect(facts).toContain(beyond("calendar and mail"));
    expect(facts).not.toContain("desktop app");
  });

  // She read an empty week there and still wrote down that nobody knew whether it was free.
  test("a plugin that holds several of them puts each within reach", async () => {
    const without = ["calendar", "mail"] as const;
    const { facts } = await asked("desktop", {
      without,
      // A plugin can have any name, also one that every object has something under.
      plugins: {
        "fastmail-mcp": "connected",
        "pigeon-post": "connected",
        constructor: "connected" as const,
      },
    });
    expect(facts).toContain("fastmail-mcp for calendar, contacts, and mail; pigeon-post");
    expect(facts).toContain("constructor");
    expect(facts).not.toContain(NOT_EMPTY);
    expect(facts).not.toContain(NO_CALENDAR);
    const expired = await asked("desktop", { without, plugins: { "fastmail-mcp": "expired" } });
    expect(expired.facts).toContain(beyond("calendar and mail"));
  });

  // Asked about her afternoon with no calendar there, she once said that it was free.
  test.each(["phone", "desktop", "call"] as const)(
    "with no calendar connected, it hears so and where one could come from (%s)",
    async (from) => {
      const { facts } = await asked(from, { without: ["calendar"] });
      expect(facts).toContain("Out of reach: calendar");
      expect(facts).toContain(NOT_EMPTY);
      expect(facts).toContain(NO_CALENDAR);
      expect((await asked(from)).facts).not.toContain(NO_CALENDAR);
    },
  );

  test("without workers, the phone has only what it has everywhere", async () => {
    const { facts } = await asked("phone", { without: ["workers"] });
    expect(facts).toBe(reach(ALL_OWN, ""));
  });

  test("without a notes folder, a worker still reads files, but no notes", async () => {
    const { facts } = await asked("phone", { without: ["notes"] });
    expect(facts).toBe(
      [reach("calendar, mail, past conversations, reminders", FILES), beyond("notes")].join(" "),
    );
  });

  test("where notes open only by their path, it hears that they are out of reach", async () => {
    const without = ["note search", "workers"] as const;
    const { facts } = await asked("desktop", { without });
    expect(facts).toBe(
      [
        reach("calendar, errand lists, mail, past conversations, reminders", ""),
        beyond("notes"),
      ].join(" "),
    );
    const phone = await asked("phone", { without });
    expect(phone.facts).toBe(facts);
  });

  test("every plugin that works is named, by the source it reads if that is known", async () => {
    const { facts } = await asked("phone", {
      without: ["calendar", "mail"],
      plugins: {
        "google-calendar": "connected",
        gmail: "expired",
        fastmail: "disconnected",
        // The first has no known kind. The second is a camera, not a mail source.
        "pigeon-post": "connected",
        "cam-kontrol": "connected",
      },
    });
    expect(facts).toStartWith(
      reach(
        "errand lists, notes, past conversations, reminders",
        `${FILES}, notes`,
        "cam-kontrol",
        "google-calendar for calendar",
        "pigeon-post",
      ) +
        // For all that is known here, pigeon-post could hold mail.
        ` Not known to be in reach: mail, ${NOT_EMPTY}`,
    );
    expect(facts).not.toMatch(/gmail|fastmail/u);
  });

  test("a plugin is named from the first request on, and after each change", async () => {
    const parts = await daemon("phone");
    const { fixture, ledger, open } = parts;
    const brainSubagents = parts.brainSubagents!;
    const looks: Promise<void>[] = [];
    const look = brainSubagents.lookAtPlugins.bind(brainSubagents);
    brainSubagents.lookAtPlugins = () => {
      looks.push(look());
      return looks.at(-1)!;
    };
    const listeners: ((...args: unknown[]) => void)[] = [];
    const plugins = {
      onChange: (listener: (typeof listeners)[number]) => (listeners.push(listener), () => {}),
    };
    await installPlugin(parts, "google-calendar", "connected");
    // Enabled, but there is no package for it.
    ledger.plugins.upsertInstallation({ plugin: "gmail", enabled: true });
    const { runtime } = await open({ plugins: plugins as never });
    expect(looks).toHaveLength(1);
    await looks[0];

    const control = await connect(runtime.port!, "chat", { type: "start", owner: "android" });
    const ask = async (id: string) => {
      const count = outcomes(ledger, "chat").length;
      control.send({ ...task("chat", control.epoch, id, `Question ${id}`), source: "android" });
      await until(() => outcomes(ledger, "chat").length === count + 1);
      return factsOf(fixture.requests.at(-1)!.deviceContext);
    };
    try {
      const first = await ask("first");
      expect(first).toContain("google-calendar for calendar");
      expect(first).not.toContain("gmail");

      await Promise.all(looks);
      await installPlugin(parts, "gmail", "connected");
      const before = looks.length;
      for (const changed of listeners) changed({ fingerprint: "" }, "");
      expect(looks).toHaveLength(before + 1);
      await looks.at(-1);
      expect(await ask("installed")).toContain("gmail for mail");

      // No turn waits for a look.
      brainSubagents.lookAtPlugins = () => new Promise(() => {});
      void brainSubagents.invalidatePluginInventory();
      expect(await ask("meanwhile")).not.toContain("plugin worker");
    } finally {
      control.close();
      await runtime.close();
      ledger.close();
    }
  });

  describe("the plugins that a worker can use", () => {
    test("are known after a change, before anyone asks", async () => {
      const { ledger, directory, coordinator } = await inventory("connected");
      await installPlugin({ ledger, directory }, "fastmail", "connected");
      await coordinator.invalidatePluginInventory();
      expect(coordinator.usablePlugins()).toEqual(["fastmail", "gmail"]);
      // What the owner turned off is off at once.
      ledger.plugins.setEnabled("gmail", false);
      expect(coordinator.usablePlugins()).toEqual(["fastmail"]);
      expect(coordinator.connectedApps()).toEqual({ open: [connected("fastmail")], signedOut: [] });
    });

    test("are found by a look that is waited for while none has ended yet", async () => {
      const { ledger, coordinator } = await inventory("connected");
      void coordinator.invalidatePluginInventory();
      expect(coordinator.connectedApps()).toEqual({ open: [], signedOut: [] });
      expect(await coordinator.lookAtApps()).toEqual({ open: [connected("gmail")], signedOut: [] });
      ledger.plugins.stateFingerprint = () => {
        throw new Error("Not now");
      };
      expect(await coordinator.lookAtApps()).toBeUndefined();
    });

    test("do not include one whose sign-in has ended since the last look", async () => {
      const { clock, coordinator } = await inventory({ expires_in: 3_600 });
      clock.ahead = 3_600_000;
      expect(coordinator.usablePlugins()).toEqual([]);
      expect(coordinator.connectedApps()).toEqual({ open: [], signedOut: [connected("gmail")] });
    });

    test.each(["fails", "finds things still changing"])(
      "do not come from an earlier look once a later one %s",
      async (what) => {
        const { ledger, directory, clock, coordinator } = await inventory("connected");
        const root = join(directory, "plugins");
        rmSync(join(root, "gmail"), { recursive: true });
        if (what === "fails")
          ledger.plugins.stateFingerprint = () => {
            throw new Error("Not now");
          };
        else {
          let changes = 0;
          clock.read = () => mkdirSync(join(root, `new-${changes++}`));
        }
        await coordinator.lookAtPlugins();
        clock.read = () => {};
        expect(coordinator.usablePlugins()).toEqual([]);
      },
    );
  });

  test("with the computer's app away, the turn knows that this is why it has no tools", async () => {
    const { fixture, ledger, open } = await daemon("desktop");
    const before = await open();
    const control = await connect(before.runtime.port!, "chat", {
      type: "start",
      owner: "desktop",
    });
    control.close();
    await before.runtime.close();
    // It was asked before a restart, and its turn comes before the app is back.
    ledger.commitCommand(task("chat", control.epoch, "c1", "Am I free this afternoon?"));
    const { runtime } = await open();
    try {
      await until(() => outcomes(ledger, "chat").length === 1);
      const { deviceContext, tools } = fixture.requests[0]!;
      expect(tools).toEqual([]);
      expect(deviceContext).toEndWith(
        [
          NO_TOOLS,
          OUT_OF_REACH,
          "The request has no active connection to resume its tools for the calendar, mail, and notes.",
        ].join(" "),
      );
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("a source that is back is within reach again, also after a restart", async () => {
    const { fixture, ledger, open } = await daemon("desktop");
    const first = await open();
    const before = await connect(first.runtime.port!, "chat", { type: "start", owner: "desktop" });
    before.close();
    await first.runtime.close();
    ledger.commitCommand(task("chat", before.epoch, "away", "Am I free this afternoon?"));

    // The first turn runs without the app, so it lacks everything.
    const second = await open();
    await until(() => outcomes(ledger, "chat").length === 1);
    let { runtime } = second;
    let control = await connect(runtime.port!, "chat");
    const ask = async (id: string) => {
      const count = outcomes(ledger, "chat").length;
      control.send(task("chat", control.epoch, id, `Question ${id}`));
      await until(() => outcomes(ledger, "chat").length === count + 1);
      return factsOf(fixture.requests.at(-1)!.deviceContext);
    };
    try {
      expect(factsOf(fixture.requests[0]!.deviceContext)).toContain("This turn has no tools");
      expect(await ask("back")).toBe(ALL);
      expect(await ask("still")).toBe(ALL);

      control.close();
      await runtime.close();
      ({ runtime } = await open());
      control = await connect(runtime.port!, "chat");
      expect(await ask("restarted")).toBe(ALL);
    } finally {
      control.close();
      await runtime.close();
      ledger.close();
    }
  });
});

/** Asks for something that fails at once, so that Overseer asks for it again on the same thread. */
const FAILS = "(no reply)";
/** What the Brain keeps of each prompt it took, to trace afterwards what a turn was told. */
const recorded = (ledger: Ledger, commandId: string) =>
  ledger.database
    .query<{ payload: string }, [string]>(
      `SELECT payload FROM brain_transcript_entries
       WHERE kind = 'admission' AND payload ->> '$.commandId' = ?`,
    )
    .get(commandId)?.payload;

describe("what a follow-up knows about the sources", () => {
  test.each(["phone", "desktop"] as const)(
    "with the tools of its request, the same as the request (%s)",
    async (asker) => {
      const { fixture, ledger, open } = await daemon(asker, { without: ["mail"] });
      const { runtime } = await open();
      const source = asker === "phone" ? "android" : "desktop";
      const control = await connect(runtime.port!, "chat", { type: "start", owner: source });
      try {
        control.send({ ...task("chat", control.epoch, "c1", FAILS), source });
        await until(() => outcomes(ledger, "chat").length === 1);
        const [first, retry] = fixture.requests;
        expect(retry!.tools).toEqual(first!.tools);
        expect(factsOf(first!.deviceContext)).toContain("Out of reach: ");
        expect(factsOf(retry!.deviceContext)).toBe(factsOf(first!.deviceContext));
      } finally {
        control.close();
        await runtime.close();
        ledger.close();
      }
    },
  );

  test("the owner left the app meanwhile and the same readers remain", async () => {
    const { fixture, ledger, open } = await daemon("desktop");
    const { runtime } = await open();
    const app = { type: "start", owner: "desktop" };
    const control = await connect(runtime.port!, "chat", app, "computer");
    try {
      fixture.pause({ after: 0 });
      control.send(task("chat", control.epoch, "c1", FAILS));
      await fixture.paused();
      control.close();
      await until(() => !runtime.appConnected("chat"));
      fixture.resume();
      await until(() => outcomes(ledger, "chat").length === 1);
      const [first, retry] = fixture.requests;
      expect(factsOf(first!.deviceContext)).toBe(ALL);
      expect(retry!.tools).toEqual(first!.tools);
      expect(factsOf(retry!.deviceContext)).toBe(ALL);
      const again = await connect(runtime.port!, "chat", { ...app, type: "resume" }, "computer");
      onCleanup(() => again.close());
      again.send(task("chat", again.epoch, "c2", "And tomorrow?"));
      await until(() => outcomes(ledger, "chat").length === 2);
      expect(factsOf(fixture.requests.at(-1)!.deviceContext)).toBe(ALL);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test.each([
    ["phone", ALL],
    ["desktop", ALL],
  ] as const)(
    "after a crash it has no tools, says so, and the next turn has them again (%s)",
    async (asker, again) => {
      const { fixture, ledger: before, open, openAfterCrash } = await daemon(asker);
      const { runtime: crashes } = await open();
      const source = asker === "phone" ? "android" : "desktop";
      const gone = await connect(crashes.port!, "chat", { type: "start", owner: source });
      fixture.pause({ after: 0 });
      gone.send({ ...task("chat", gone.epoch, "c1", "Am I free this afternoon?"), source });
      await fixture.paused();
      const sent = fixture.requests.length;
      const { ledger, runtime } = await openAfterCrash();
      gone.close();
      await crashes.close();
      before.close();
      fixture.resume();

      await until(() => outcomes(ledger, "chat").length === 1);
      const retry = fixture.requests[sent]!;
      expect(retry.lastUserText).toContain("Your last attempt at this ended");
      expect(retry.tools).toEqual([]);
      expect(factsOf(retry.deviceContext)).toStartWith(`${NO_TOOLS} ${OUT_OF_REACH}`);
      expect(factsOf(retry.deviceContext)).not.toContain("in reach");
      expect(recorded(ledger, "c1:retry")).toContain(NO_TOOLS);

      const control = await connect(runtime.port!, "chat", { type: "resume", owner: source });
      onCleanup(() => control.close());
      const ask = async (id: string) => {
        const count = outcomes(ledger, "chat").length;
        control.send({ ...task("chat", control.epoch, id, `Question ${id}`), source });
        await until(() => outcomes(ledger, "chat").length === count + 1);
        return fixture.requests.at(-1)!;
      };
      const next = await ask("next");
      expect(next.tools).toContain("tool_search");
      expect(factsOf(next.deviceContext)).toStartWith(again);
      expect(recorded(ledger, "next")).not.toContain(NO_TOOLS);
      expect(factsOf((await ask("later")).deviceContext)).toBe(factsOf(next.deviceContext));
    },
  );

  test("a public persona hears that it has no tools, then that it has, and nothing of the owner's things", async () => {
    const parts = await daemon("desktop");
    const { fixture, ledger: before, open, openAfterCrash } = parts;
    await installPlugin(parts, "whatsapp-mcp", "connected");
    const settings = { ...SETTINGS, persona_id: "kate-public" };
    before.startSessionConnection("chat", "openai", "desktop", settings);
    const { runtime: crashes } = await open();
    const gone = await connect(crashes.port!, "chat", { type: "resume", owner: "desktop" });
    fixture.pause({ after: 0 });
    gone.send(task("chat", gone.epoch, "c1", "Is anything on this afternoon?"));
    await fixture.paused();
    const { ledger, runtime } = await openAfterCrash();
    gone.close();
    await crashes.close();
    before.close();
    fixture.resume();

    await until(() => outcomes(ledger, "chat").length === 1);
    expect(recorded(ledger, "c1:retry")).toContain(NO_TOOLS);
    expect(recorded(ledger, "c1:retry")).not.toContain("the owner's calendar");

    const control = await connect(runtime.port!, "chat", { type: "resume", owner: "desktop" });
    onCleanup(() => control.close());
    for (const [id, told] of [
      ["next", "This turn has tools."],
      ["later", ""],
    ] as const) {
      const count = outcomes(ledger, "chat").length;
      control.send(task("chat", control.epoch, id, `Question ${id}`));
      await until(() => outcomes(ledger, "chat").length === count + 1);
      const { deviceContext, tools } = fixture.requests.at(-1)!;
      expect(tools).not.toEqual([]);
      expect(factsOf(deviceContext)).toBe(told);
    }
  });
});
