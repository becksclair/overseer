/** Her helpers and the runs that she starts by herself have a JavaScript session each. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorDispatchContext } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { fakeSessions } from "./node-repl-fixture.ts";
import { NODE_REPL_GUIDANCE, nodeReplToolNames } from "./node-repl-worker.ts";
import type { NamedPlaceSearch } from "./phone-places.ts";
import { controlPrompts } from "./prompts/index.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

const call = () => ({ toolCallId: crypto.randomUUID(), untrustedSources: ["portable-mcp"] });

/** Whether the session may have its helpers' results, and whether the owner themself is in it. */
type Allowed = {
  allowResults: boolean;
  isOwnerIn?: boolean;
  /** Keeps a worker at its job until it is interrupted, which this is told of. */
  interrupted?: () => void;
  placeSearch?: NamedPlaceSearch;
};

/** Real workers whose model calls `js` in each turn, if it has it, and answers with what it said. */
async function workers(allowed: Allowed) {
  const directory = mkdtempSync(join(tmpdir(), "helper-sessions-"));
  const plugin = join(directory, "plugins", "shelf");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(
    join(plugin, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "shelf",
      description: "Made-up books.",
    }),
  );
  const ledger = new Ledger(":memory:");
  ledger.startSessionConnection("owner", "openai", "desktop");
  ledger.plugins.upsertInstallation({ plugin: "shelf", enabled: true });
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: directory,
    roots: [join(directory, "plugins")],
  });

  const fake = fakeSessions();
  const given: NonNullable<OperatorDispatchContext["tools"]>[] = [];
  const prompts: string[] = [];
  const messages: string[] = [];
  const brain = makeFakeBrainFactory(async (_id, message, _turn, tools, signal) => {
    messages.push(message);
    if (allowed.interrupted && messages.length === 1)
      await new Promise<void>((resolve) =>
        signal!.addEventListener("abort", () => {
          allowed.interrupted!();
          resolve();
        }),
      );
    if (!tools?.tools.some(({ name }) => name === "js")) return "none";
    given.push(tools);
    const result = await tools.invoke("js", { code: "6 * 7" }, call());
    return (result as { data: { text: string } }).data.text;
  });
  const create = brain.createSubagent.bind(brain);
  brain.createSubagent = (id, model, prompt, options) => {
    prompts.push(prompt);
    return create(id, model, prompt, options);
  };
  const coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: directory,
    pluginsRoots: [join(directory, "plugins")],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
    allowResults: () => allowed.allowResults,
    isOwnerIn: () => allowed.isOwnerIn === true,
    nodeRepl: fake.sessions,
    ...(allowed.placeSearch && { placeSearch: allowed.placeSearch }),
  });
  const tools = coordinator.bind({
    sessionId: "owner",
    threadGeneration: 1,
    isCurrent: () => true,
  });
  type AgentTool = "spawn_agent" | "send_input" | "wait_agent" | "read_agent";
  const use = async (name: AgentTool, args: object) =>
    tools.invoke(name, args, { toolCallId: crypto.randomUUID() });
  return {
    ...fake,
    given,
    prompts,
    /** What each turn of a worker was given to do. */
    messages,
    async ask(name: AgentTool, args: object) {
      const { data } = (await use(name, args)) as {
        data: { agentId: string; summary: string; readsOnly?: true };
      };
      return data;
    },
    use,
    async [Symbol.asyncDispose]() {
      await coordinator.close();
      await pool.close();
      ledger.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test.each([true, false])(
  "each worker has a session of its own from its first turn on (files results: %s)",
  async (allowResults) => {
    const at = await workers({ allowResults });
    const seen: string[] = [];
    {
      await using _ = at;
      for (const job of [
        { task_name: "Add up", message: "Add these" },
        { task_name: "Shelf", message: "Count the books", plugins: ["shelf"] },
      ]) {
        const { agentId, summary } = await at.ask("spawn_agent", { ...job, wait: true });
        expect(summary).toContain(`42 from ${agentId}`);
        seen.push(agentId);
      }
      for (const { tools } of at.given)
        expect(tools.map(({ name }) => name)).toEqual(
          expect.arrayContaining([...nodeReplToolNames]),
        );
      for (const prompt of at.prompts) expect(prompt).toContain(NODE_REPL_GUIDANCE);

      // A follow-up goes on in the same session, and a turn that is over has none any more.
      const [first] = seen;
      await at.ask("send_input", { target: first, message: "And these", wait: true });
      expect(at.ran).toEqual([...seen, first!]);
      expect(await at.given[0]!.invoke("js", { code: "1" }, call())).toMatchObject({
        kind: "denied",
      });
      expect(at.closed).toEqual([]);
    }
    expect(at.closed.toSorted()).toEqual(seen.toSorted());
  },
);

test.each([
  ["has one from the next job on in the owner's session", true, true],
  ["has none later either while someone else is on the line", false, false],
  ["has none later either on a call with someone else that gets results", true, false],
])("a worker that she lets only read has none, and %s", async (_, allowResults, isOwner) => {
  await using at = await workers({ allowResults, isOwnerIn: isOwner });
  const job = { task_name: "Look", message: "Find the note", reads_only: true, wait: true };
  const { agentId, summary } = await at.ask("spawn_agent", job);
  // A script could change anything.
  expect(summary).toContain("none");
  expect(at.prompts[0]).not.toContain(NODE_REPL_GUIDANCE);
  expect(at.messages[0]).toContain("This job only reads.");

  // It is given no more by a click that it may not make.
  const click = { target: agentId, message: "Click it", purchase_approval: "approval-1" };
  expect(await at.use("send_input", click)).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining(isOwner ? "Only a plugin worker" : "makes no click"),
  });
  expect((await at.ask("read_agent", { target: agentId })).readsOnly).toBe(true);

  const next = (message: string, wait: boolean) =>
    at.ask("send_input", { target: agentId, message, wait });
  // What it may do is told from the start of the job, and not only once that is over.
  expect((await next("Save it as a draft", false)).readsOnly).toBe(isOwner ? undefined : true);
  await at.ask("wait_agent", { targets: [agentId] });
  expect((await next("And add the date", true)).summary).toContain(
    isOwner ? `42 from ${agentId}` : "none",
  );
  const [, second, third] = at.messages;
  expect(second!.includes("This job only reads.")).toBe(!isOwner);
  expect(second!.includes("Your earlier job only read.")).toBe(isOwner);
  expect(second!.includes(NODE_REPL_GUIDANCE)).toBe(isOwner);
  expect(second!.includes(controlPrompts("en").visitHours("browser"))).toBe(isOwner);
  expect(third!.includes("only read")).toBe(!isOwner);
});

test("a general worker finds places and their hours anywhere, and is told so", async () => {
  const asked: unknown[] = [];
  await using at = await workers({
    allowResults: true,
    placeSearch: async (query, center, _tag, _signal, includeHours, isName) => {
      asked.push({ query, center, includeHours, isName });
      return [{ name: "Loom Hall", address: "Portmar", latitude: 52.1, longitude: -9.5 }];
    },
  });
  await at.ask("spawn_agent", { task_name: "Hours", message: "When is it open?", wait: true });
  expect(at.prompts[0]).toContain(controlPrompts("en").visitHours("browser, not places"));
  const search = { query: "Loom Hall Portmar", includeHours: true };
  expect(await at.given[0]!.invoke("find_nearby_place", search, call())).toMatchObject({
    data: { results: [{ address: "Portmar" }], source: expect.stringContaining("OpenStreetMap") },
  });
  expect(asked).toEqual([{ ...search, center: undefined, isName: true }]);

  const shelf = { task_name: "Shelf", message: "Count them", plugins: ["shelf"], wait: true };
  await at.ask("spawn_agent", shelf);
  expect(at.prompts[1]).not.toContain("Opening hours come from");
});

test("a general worker without the owner's files still looks places up", async () => {
  await using at = await workers({
    allowResults: false,
    placeSearch: async () => [
      { name: "Loom Hall", address: "Portmar", latitude: 52.1, longitude: -9.5 },
    ],
  });
  await at.ask("spawn_agent", { task_name: "Hours", message: "When is it open?", wait: true });
  expect(at.prompts[0]).toContain(controlPrompts("en").visitHours("browser, not places"));
  const names = at.given[0]!.tools.map(({ name }) => name);
  expect(names).toContain("find_nearby_place");
  expect(names).not.toContain("find_files");
  const found = await at.given[0]!.invoke("find_nearby_place", { query: "Loom Hall" }, call());
  expect(found).toMatchObject({ data: { results: [{ address: "Portmar" }] } });
});

test("a worker that only reads gets no more if somebody comes in while it is interrupted", async () => {
  const allowed: Allowed = { allowResults: true, isOwnerIn: true };
  allowed.interrupted = () => (allowed.isOwnerIn = false);
  await using at = await workers(allowed);
  const job = { task_name: "Look", message: "Find the note", reads_only: true, wait: false };
  const { agentId } = await at.ask("spawn_agent", job);
  await until(() => at.messages.length === 1);
  const more = { target: agentId, message: "Save it", interrupt: true, wait: true };
  expect(await at.ask("send_input", more)).toMatchObject({ readsOnly: true });
  expect(at.messages[1]).toContain("This job only reads.");
});
