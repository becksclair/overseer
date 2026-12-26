import { until } from "@overseer/test-support";
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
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
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import type { Ledger } from "./ledger.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { OverseerMcpOAuthProvider } from "./portable-mcp-oauth.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { z } from "zod";

useBrainDaemon();

const NOT_EMPTY = "What is there is unknown here, not empty.";
const FILES = "files on Overseer's computer (general worker)";
const reach = (...places: string[]) =>
  `Within reach of this turn, listed alphabetically: ${places.join(", ")}.`;
const beyond = (sources: string) => `Out of its reach: ${sources}. ${NOT_EMPTY}`;
const ON_DESKTOP =
  "A request typed in the Overseer desktop app gets tools for the calendar and mail.";
const ON_DESKTOP_WITH_NOTES =
  "A request typed in the Overseer desktop app gets tools for the calendar, mail, and notes.";
const LISTS = "Overseer's grocery and shopping lists are the notes Groceries.md and Shopping.md.";
/** With all the sources there, for a request that has them and one that has only workers. */
const ALL = reach(
  "calendar (own tool)",
  FILES,
  "mail (own tool)",
  "notes (own tool or general worker)",
);
const BY_WORKER = [reach(FILES, "notes (general worker)"), beyond("calendar and mail")].join(" ");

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
      description: "Fixture connector",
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
const factsOf = (deviceContext: string) => deviceContext.split("\n\n").slice(1).join("\n\n");

/** Asks one thing, typed or on a call, and returns what the Brain was told about its turn. */
async function asked(
  from: "phone" | "desktop" | "call",
  setup: Parameters<typeof daemon>[1] & { plugins?: Readonly<Record<string, SignIn>> } = {},
) {
  const asker = from === "phone" ? "phone" : "desktop";
  const parts = await daemon(asker, setup);
  const { fixture, ledger, open, brainSubagents } = parts;
  for (const [plugin, signIn] of Object.entries(setup.plugins ?? {}))
    await installPlugin(parts, plugin, signIn);
  await brainSubagents?.listPlugins();
  const { runtime } = await open({ openAiRealtime: new FakePhoneRealtime() });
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
    return { tools, facts: factsOf(deviceContext) };
  } finally {
    control.close();
    await runtime.close();
    ledger.close();
  }
}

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

describe("what a turn knows about the sources it has", () => {
  // One place left out made the ones it was told of look like all there are.
  describe.each([
    ["without WhatsApp", {}, []],
    ["with WhatsApp", { "whatsapp-mcp": "connected" }, ["whatsapp-mcp (plugin worker)"]],
  ] as const)("%s", (_, plugins, chats) => {
    const byWorker = [
      reach(FILES, "notes (general worker)", ...chats),
      beyond("calendar and mail"),
      ON_DESKTOP,
      LISTS,
    ].join(" ");

    test("on a call, it hears of each place it can look in, and which it cannot", async () => {
      expect((await asked("call", { plugins })).facts).toBe(byWorker);
    });

    test("typed on the phone, it hears the same", async () => {
      expect((await asked("phone", { plugins })).facts).toBe(byWorker);
    });

    test("typed on the computer, it hears of its own tools too", async () => {
      const { facts, tools } = await asked("desktop", { plugins });
      // They are bound but wait behind the search, so the offered list alone would mislead.
      expect(tools).toContain("tool_search");
      expect(tools).not.toContain(googleCalendarReadToolName);
      expect(facts).toBe(ALL.replace(/\.$/u, [...chats.map((chat) => `, ${chat}`), "."].join("")));
    });
  });

  test("a source that no app has is not offered elsewhere", async () => {
    const { facts } = await asked("phone", { without: ["calendar", "mail"] });
    expect(facts).toContain(beyond("calendar and mail"));
    expect(facts).not.toContain("desktop app");
  });

  test("without workers, nothing is within reach of the phone", async () => {
    const { facts } = await asked("phone", { without: ["workers"] });
    expect(facts).toBe([beyond("calendar, mail, and notes"), ON_DESKTOP_WITH_NOTES].join(" "));
  });

  test("without a notes folder, a worker still reads files, but no notes", async () => {
    const { facts } = await asked("phone", { without: ["notes"] });
    expect(facts).toBe([reach(FILES), beyond("calendar, mail, and notes"), ON_DESKTOP].join(" "));
  });

  test("where notes open only by their path, it hears that they are out of reach", async () => {
    const without = ["note search", "workers"] as const;
    const { facts } = await asked("desktop", { without });
    expect(facts).toBe(
      [reach("calendar (own tool)", "mail (own tool)"), beyond("notes")].join(" "),
    );
    const phone = await asked("phone", { without });
    expect(phone.facts).toEndWith(ON_DESKTOP);
  });

  test("every plugin that works is named, by the source it reads if that is known", async () => {
    const { facts } = await asked("phone", {
      plugins: {
        "google-calendar": "connected",
        gmail: "expired",
        fastmail: "disconnected",
        // Nothing here knows these. One is a chat, the other shows a camera.
        "pigeon-post": "connected",
        "cam-kontrol": "connected",
      },
    });
    expect(facts).toStartWith(
      reach(
        "calendar (plugin worker with google-calendar)",
        FILES,
        "notes (general worker)",
        "pigeon-post (plugin worker)",
      ) + ` ${beyond("mail")}`,
    );
    expect(facts).not.toMatch(/gmail|fastmail|cam-kontrol/u);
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
      expect(first).toContain("calendar (plugin worker with google-calendar)");
      expect(first).not.toContain("gmail");

      await Promise.all(looks);
      await installPlugin(parts, "gmail", "connected");
      const before = looks.length;
      for (const changed of listeners) changed({ fingerprint: "" }, "");
      expect(looks).toHaveLength(before + 1);
      await looks.at(-1);
      expect(await ask("installed")).toContain("mail (plugin worker with gmail)");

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
    });

    test("do not include one whose sign-in has ended since the last look", async () => {
      const { clock, coordinator } = await inventory({ expires_in: 3_600 });
      clock.ahead = 3_600_000;
      expect(coordinator.usablePlugins()).toEqual([]);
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
          "The Overseer desktop app, where this chat gets tools for the calendar, mail, and notes, is not connected now.",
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
        expect(factsOf(first!.deviceContext)).toContain("Out of its reach: ");
        expect(factsOf(retry!.deviceContext)).toBe(factsOf(first!.deviceContext));
      } finally {
        control.close();
        await runtime.close();
        ledger.close();
      }
    },
  );

  test("the desktop app left meanwhile, so what only it can read is out of reach", async () => {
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
      expect(factsOf(retry!.deviceContext)).toStartWith(BY_WORKER);
      expect(factsOf(retry!.deviceContext)).toContain(
        "The Overseer desktop app, where this chat gets tools for the calendar and mail, is not connected now.",
      );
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
    ["phone", BY_WORKER],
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
      expect(factsOf(retry.deviceContext)).not.toContain("Within reach");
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
