import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { connectedReads } from "./connected-reads.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";
import { HindsightIntegration } from "./hindsight-capture.ts";
import type { FastmailReadBinding } from "./fastmail-read.ts";
import { googleCalendarRead } from "./google-calendar-read.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { objectiveLookups } from "./objective-lookups.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { ownerFiles, ownerReads } from "./owner-reads.ts";
import type { ControlServiceOptions } from "./service.ts";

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
      { ...options, ownerConnections: (current) => connections(current) },
      "Read my plans",
    );
    const { ledger } = control;
    const collision = shadowingPlugin(() => ["list_reminders", "obsidian_read_note"]);
    memory = new HindsightIntegration({} as never, { database: ledger.database } as never);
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
    const catalog = JSON.stringify(await read("list_connected_reads", { plugin: "messenger" }));
    expect(catalog).toContain("look");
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
    expect(catalog).not.toContain("attach");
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
