import { until } from "@overseer/test-support";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { z } from "zod";

useBrainDaemon();

const NOT_EMPTY = "What is there is unknown here, not empty.";
const NOTES_BY_WORKER =
  "The owner's notes are files on the computer Overseer runs on. This turn has no tool that searches them, but a general worker started with spawn_agent can. A grocery or shopping list kept for Overseer is Groceries.md or Shopping.md there.";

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
  const open = () => start(ledger, new RecordingT3(), true, undefined, undefined, options);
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

function workers(ledger: Ledger, directory: string, notesFolder?: string) {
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
  });
}

type SignIn = "connected" | "expired" | "disconnected";

/** Installs and enables a plugin that needs a sign-in, as Settings would. */
async function installPlugin(
  { directory, ledger }: Pick<Awaited<ReturnType<typeof daemon>>, "directory" | "ledger">,
  plugin: string,
  signIn: SignIn,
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
      ...(signIn === "connected" ? { refresh_token: "fixture" } : { expires_in: 0 }),
    });
  ledger.plugins.upsertInstallation({ plugin, enabled: true });
}

const BACK =
  "This turn has tools, loaded or deferred, that search the owner's calendar, mail, and notes.";
const NO_TOOLS =
  "This turn has no tools, so it cannot look anything up, start or ask a worker, or act.";
const OUT_OF_REACH =
  "It cannot reach the owner's calendar, mail, or notes. What this conversation does not already hold of them is unknown here, not empty.";
const factsOf = (deviceContext: string) => deviceContext.split("\n\n").slice(1).join("\n\n");

/** Types one request and returns what the Brain was told about the turn it runs in. */
async function typed(
  asker: "phone" | "desktop",
  setup: Parameters<typeof daemon>[1] & { plugins?: Readonly<Record<string, SignIn>> } = {},
) {
  const parts = await daemon(asker, setup);
  const { fixture, ledger, open, brainSubagents } = parts;
  for (const [plugin, signIn] of Object.entries(setup.plugins ?? {}))
    await installPlugin(parts, plugin, signIn);
  await brainSubagents?.listPlugins();
  const { runtime } = await open();
  const control = await connect(runtime.port!, "chat", {
    type: "start",
    owner: asker === "phone" ? "android" : "desktop",
  });
  try {
    control.send({
      ...task("chat", control.epoch, "c1", "Am I free this afternoon?"),
      source: asker === "phone" ? "android" : "desktop",
    });
    await until(() => outcomes(ledger, "chat").length === 1);
    const { deviceContext, tools, userTexts } = fixture.requests[0]!;
    expect(userTexts).toEqual(["Am I free this afternoon?"]);
    return { tools, facts: factsOf(deviceContext) };
  } finally {
    control.close();
    await runtime.close();
    ledger.close();
  }
}

describe("what a turn knows about the sources it has", () => {
  test("typed on the phone, it lacks the calendar and mail, and a worker finds the notes", async () => {
    const { facts } = await typed("phone");
    expect(facts).toBe(
      [
        `This turn has no tool, loaded or deferred, that searches the owner's calendar or mail. ${NOT_EMPTY}`,
        "A request typed in the Overseer desktop app gets tools for the calendar and mail.",
        NOTES_BY_WORKER,
      ].join(" "),
    );
  });

  test("a source that no app has is not offered elsewhere", async () => {
    const { facts } = await typed("phone", { without: ["calendar", "mail"] });
    expect(facts).toContain(
      "no tool, loaded or deferred, that searches the owner's calendar or mail",
    );
    expect(facts).not.toContain("desktop app");
  });

  test("notes that no worker can read are out of reach too", async () => {
    const { facts } = await typed("phone", { without: ["workers"] });
    expect(facts).toContain("that searches the owner's calendar, mail, or notes.");
    expect(facts).not.toContain("spawn_agent");
  });

  test("without a notes folder it is not sent to a worker for notes", async () => {
    const { facts } = await typed("phone", { without: ["notes"] });
    expect(facts).toContain("that searches the owner's calendar, mail, or notes.");
    expect(facts).not.toMatch(/files on the computer|Groceries/u);
  });

  test("where notes open only by their path, it hears that nothing searches them", async () => {
    const without = ["note search", "workers"] as const;
    const { facts } = await typed("desktop", { without });
    expect(facts).toBe(
      `This turn has no tool, loaded or deferred, that searches the owner's notes. ${NOT_EMPTY}`,
    );
    const phone = await typed("phone", { without });
    expect(phone.facts).toContain("desktop app gets tools for the calendar and mail.");
  });

  test("a plugin that reads a source is named with it once it is signed in", async () => {
    const { facts } = await typed("phone", {
      plugins: {
        "google-calendar": "connected",
        gmail: "expired",
        fastmail: "disconnected",
        "media-mcp": "connected",
      },
    });
    expect(facts).toContain("A plugin worker can reach the calendar with google-calendar.");
    expect(facts).not.toMatch(/gmail|fastmail|media-mcp|reach the mail/u);
  });

  test("a plugin is named only once its package was found, and no turn waits for that", async () => {
    const parts = await daemon("phone");
    const { fixture, ledger, open, brainSubagents } = parts;
    // Enabled, but there is no package for it.
    ledger.plugins.upsertInstallation({ plugin: "google-calendar", enabled: true });
    const { runtime } = await open();
    const control = await connect(runtime.port!, "chat", { type: "start", owner: "android" });
    const ask = async (id: string) => {
      const count = outcomes(ledger, "chat").length;
      control.send({ ...task("chat", control.epoch, id, `Question ${id}`), source: "android" });
      await until(() => outcomes(ledger, "chat").length === count + 1);
      return factsOf(fixture.requests.at(-1)!.deviceContext);
    };
    try {
      await brainSubagents!.listPlugins();
      expect(await ask("absent")).not.toContain("plugin worker");

      await installPlugin(parts, "google-calendar", "connected");
      brainSubagents!.invalidatePluginInventory();
      // Nobody has looked since. This turn starts the look and goes on without it.
      expect(await ask("unknown")).not.toContain("plugin worker");
      await brainSubagents!.listPlugins();
      expect(await ask("found")).toContain("can reach the calendar with google-calendar.");
    } finally {
      control.close();
      await runtime.close();
      ledger.close();
    }
  });

  test("typed on the computer with everything there, it hears nothing about sources", async () => {
    const { facts, tools } = await typed("desktop");
    // They are bound but wait behind the search, so the offered list alone would mislead.
    expect(tools).toContain("tool_search");
    expect(tools).not.toContain(googleCalendarReadToolName);
    expect(facts).toBe("");
  });

  test("typed on the computer, it hears only of the source that is missing", async () => {
    const { facts } = await typed("desktop", { without: ["calendar"] });
    expect(facts).toBe(
      `This turn has no tool, loaded or deferred, that searches the owner's calendar. ${NOT_EMPTY}`,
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

  test("a source that is back is mentioned once, also after a restart", async () => {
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
      expect(await ask("back")).toBe(BACK);
      expect(await ask("still")).toBe("");

      // A new daemon does not know what the turns before it were told.
      control.close();
      await runtime.close();
      ({ runtime } = await open());
      control = await connect(runtime.port!, "chat");
      expect(await ask("restarted")).toBe(BACK);
      expect(await ask("later")).toBe("");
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
        expect(factsOf(first!.deviceContext)).toContain("no tool, loaded or deferred");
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
      expect(factsOf(first!.deviceContext)).toBe("");
      expect(retry!.tools).toEqual(first!.tools);
      expect(factsOf(retry!.deviceContext)).toContain(
        "The Overseer desktop app, where this chat gets tools for the calendar and mail, is not connected now.",
      );
      const again = await connect(runtime.port!, "chat", { ...app, type: "resume" }, "computer");
      onCleanup(() => again.close());
      again.send(task("chat", again.epoch, "c2", "And tomorrow?"));
      await until(() => outcomes(ledger, "chat").length === 2);
      expect(factsOf(fixture.requests.at(-1)!.deviceContext)).toBe(BACK);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test.each([
    ["phone", "This turn has tools. This turn has no tool, loaded or deferred, that searches"],
    ["desktop", BACK],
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
      const asked = fixture.requests.length;
      const { ledger, runtime } = await openAfterCrash();
      gone.close();
      await crashes.close();
      before.close();
      fixture.resume();

      await until(() => outcomes(ledger, "chat").length === 1);
      const retry = fixture.requests[asked]!;
      expect(retry.lastUserText).toContain("Your last attempt at this ended");
      expect(retry.tools).toEqual([]);
      expect(factsOf(retry.deviceContext)).toStartWith(`${NO_TOOLS} ${OUT_OF_REACH}`);
      expect(factsOf(retry.deviceContext)).not.toContain("spawn_agent");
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
      // Once is enough.
      expect(factsOf((await ask("later")).deviceContext)).not.toContain("This turn has tools");
    },
  );

  test("a public persona hears that it has no tools, and nothing of the owner's things", async () => {
    const { fixture, ledger: before, open, openAfterCrash } = await daemon("desktop");
    const settings = { ...SETTINGS, persona_id: "kate-public" };
    before.startSessionConnection("chat", "openai", "desktop", settings);
    const { runtime: crashes } = await open();
    const gone = await connect(crashes.port!, "chat", { type: "resume", owner: "desktop" });
    fixture.pause({ after: 0 });
    gone.send(task("chat", gone.epoch, "c1", "Is anything on this afternoon?"));
    await fixture.paused();
    const { ledger } = await openAfterCrash();
    gone.close();
    await crashes.close();
    before.close();
    fixture.resume();

    await until(() => outcomes(ledger, "chat").length === 1);
    expect(recorded(ledger, "c1:retry")).toContain(NO_TOOLS);
    expect(recorded(ledger, "c1:retry")).not.toContain("the owner's calendar");
  });
});
