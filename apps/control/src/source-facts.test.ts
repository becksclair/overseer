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

/** A daemon with the owner's sources connected, unless a test leaves some of them out. */
async function daemon(
  asker: "phone" | "desktop",
  setup: { without?: readonly ("calendar" | "mail" | "notes" | "workers")[] } = {},
) {
  const has = (source: "calendar" | "mail" | "notes" | "workers") =>
    !setup.without?.includes(source);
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
        pathsJson: JSON.stringify(["Groceries.md"]),
        onInvalid: () => {},
      })
    : undefined;
  if (notes) onCleanup(() => notes[Symbol.dispose]());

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
    ...(has("workers") && { brainSubagents: workers(ledger, directory, notes && vault) }),
  } satisfies Partial<OperatorRuntimeOptions>;
  const open = () => start(ledger, new RecordingT3(), true, undefined, undefined, options);

  return { fixture, ledger, open };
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

const BACK = "This turn has tools, loaded or deferred, for the owner's calendar, mail, and notes.";
const factsOf = (deviceContext: string) => deviceContext.split("\n\n").slice(1).join("\n\n");

/** Types one request and returns what the Brain was told about the turn it runs in. */
async function typed(
  asker: "phone" | "desktop",
  setup: Parameters<typeof daemon>[1] & { plugins?: readonly string[] } = {},
) {
  const { fixture, ledger, open } = await daemon(asker, setup);
  for (const plugin of setup.plugins ?? [])
    ledger.plugins.upsertInstallation({ plugin, enabled: true });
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
        `This turn has no tool, loaded or deferred, for the owner's calendar or mail. ${NOT_EMPTY}`,
        "A request typed in the Overseer desktop app gets tools for the calendar and mail.",
        NOTES_BY_WORKER,
      ].join(" "),
    );
  });

  test("a source that no app has is not offered elsewhere", async () => {
    const { facts } = await typed("phone", { without: ["calendar", "mail"] });
    expect(facts).toContain("no tool, loaded or deferred, for the owner's calendar or mail");
    expect(facts).not.toContain("desktop app");
  });

  test("notes that no worker can read are out of reach too", async () => {
    const { facts } = await typed("phone", { without: ["workers"] });
    expect(facts).toContain("for the owner's calendar, mail, or notes.");
    expect(facts).not.toContain("spawn_agent");
  });

  test("without a notes folder it is not sent to a worker for notes", async () => {
    const { facts } = await typed("phone", { without: ["notes"] });
    expect(facts).toContain("for the owner's calendar, mail, or notes.");
    expect(facts).not.toMatch(/files on the computer|Groceries/u);
  });

  test("an enabled plugin that reads a source is named with it", async () => {
    const { facts } = await typed("phone", { plugins: ["google-calendar", "media-mcp"] });
    expect(facts).toContain("A plugin worker can reach the calendar with google-calendar.");
    expect(facts).not.toContain("media-mcp");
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
      `This turn has no tool, loaded or deferred, for the owner's calendar. ${NOT_EMPTY}`,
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
          `This turn has no tools, so it cannot look at the owner's calendar, mail, or notes. ${NOT_EMPTY}`,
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
