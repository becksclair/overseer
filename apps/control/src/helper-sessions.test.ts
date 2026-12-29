/** Her helpers and the runs that she starts by herself have a JavaScript session each. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorDispatchContext } from "@overseer/operator-contract";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { fakeSessions } from "./node-repl-fixture.ts";
import { NODE_REPL_GUIDANCE, nodeReplToolNames } from "./node-repl-worker.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

const call = () => ({ toolCallId: crypto.randomUUID(), untrustedSources: ["portable-mcp"] });

/** Real workers whose model calls `js` in each turn, if it has it, and answers with what it said. */
async function workers(allowResults: boolean) {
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
  const brain = makeFakeBrainFactory(async (_id, message, _turn, tools) => {
    messages.push(message);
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
    allowResults: () => allowResults,
    nodeRepl: fake.sessions,
  });
  const tools = coordinator.bind({
    sessionId: "owner",
    threadGeneration: 1,
    isCurrent: () => true,
  });
  return {
    ...fake,
    given,
    prompts,
    /** What each turn of a worker was given to do. */
    messages,
    async ask(name: "spawn_agent" | "send_input" | "wait_agent", args: object) {
      const result = await tools.invoke(name, args, { toolCallId: crypto.randomUUID() });
      return (result as { data: { agentId: string; summary: string; readsOnly?: true } }).data;
    },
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
    const at = await workers(allowResults);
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
  ["has one from the next job on in the owner's session", true],
  ["has none later either while someone else is on the line", false],
])("a worker that she lets only read has none, and %s", async (_, isOwner) => {
  await using at = await workers(isOwner);
  const job = { task_name: "Look", message: "Find the note", reads_only: true, wait: true };
  const { agentId, summary } = await at.ask("spawn_agent", job);
  // A script could change anything.
  expect(summary).toContain("none");
  expect(at.prompts[0]).not.toContain(NODE_REPL_GUIDANCE);
  expect(at.messages[0]).toContain("This job only reads.");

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
  expect(third!.includes("only read")).toBe(!isOwner);
});
