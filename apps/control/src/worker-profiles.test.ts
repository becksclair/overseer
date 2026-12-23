import { afterEach, expect, test } from "bun:test";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { workerProfilesSchema, type BrainChoice, type WorkerProfiles } from "@overseer/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./brain-driver-fixture.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { brainChoice } from "./operator-drivers.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { createControlService } from "./service.ts";
import { DEFAULT_WORKER_PROFILES, type ModelAvailability } from "./worker-profiles.ts";

const SESSION = "voice-1";
const DEEPSEEK = brainChoice({ provider: "fireworks", model: FIREWORKS_BRAIN_MODEL });
const TERRA = brainChoice({ provider: "openai-codex", model: "gpt-6.1-terra" });
const SONNET = brainChoice({ provider: "anthropic", model: "claude-sonnet-5-6" });

const effort = (value: string) => ({ id: "reasoningEffort", value });
const change = (
  { revision, profiles, monthlyLimitUsd }: WorkerProfiles,
  everyday: Partial<WorkerProfiles["profiles"][number]>,
) => ({
  revision,
  monthlyLimitUsd,
  profiles: profiles.map((entry, at) => (at ? entry : { ...entry, ...everyday })),
});

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function start(
  choices: BrainChoice[] = [DEEPSEEK, TERRA, SONNET],
  allow = true,
  unavailable?: ModelAvailability,
) {
  const dir = mkdtempSync(join(tmpdir(), "overseer-worker-profiles-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  ledger.startSessionConnection(SESSION, "openai", "desktop");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: join(dir, "state"),
  });
  const brain = makeFakeBrainFactory(() => "done");
  const coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: join(dir, "state"),
    resolveModel: () => ({ instanceId: "openai-codex", model: "usual", options: [] }),
    allowResults: () => allow,
    brainChoices: () => choices,
    unavailable,
  });
  cleanups.push(async () => {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const binding = coordinator.bind({
    sessionId: SESSION,
    threadGeneration: 1,
    isCurrent: () => true,
  });
  const call = (name: string, args: object) =>
    binding.invoke(name, args, { toolCallId: crypto.randomUUID() }) as Promise<{
      kind: string;
      reason?: string;
      data: { agentId: string; status: string };
    }>;
  const spawn = (profile?: string) =>
    call("spawn_agent", { task_name: "Oak", message: "Read it", ...(profile && { profile }) });
  const spend = (agentId: string, usd: number, createdAt = new Date().toISOString()) =>
    ledger.usage.recordLlmUsage({
      threadId: `subagent:${agentId}`,
      surface: "subagent",
      provider: "fireworks",
      model: FIREWORKS_BRAIN_MODEL,
      reportedCostUsd: usd,
      inputTokens: 1,
      outputTokens: 1,
      stopReason: "stop",
      createdAt,
    } as Parameters<typeof ledger.usage.recordLlmUsage>[0]);
  const profiles = coordinator.profiles;
  const limit = (monthlyLimitUsd: number | null) =>
    profiles.change({ ...profiles.settings(), monthlyLimitUsd });
  return { ledger, brain, choices, coordinator, binding, call, spawn, spend, profiles, limit };
}

test("each profile runs its own model, effort and requested tier, and none keeps the usual worker", async () => {
  const { ledger, coordinator, spawn } = start();
  const ran = async (profile?: string) => {
    const { data } = await spawn(profile);
    return {
      model: ledger.subagents.get(data.agentId)!.model,
      tiers: coordinator.results.tiers(data.agentId),
    };
  };

  expect(await ran("everyday")).toEqual({
    model: { instanceId: "fireworks", model: FIREWORKS_BRAIN_MODEL, options: [effort("low")] },
    tiers: [{ profile: "everyday", requestedTier: null, reportedTier: null }],
  });
  expect(await ran("investigator")).toEqual({
    model: {
      instanceId: "openai-codex",
      model: "gpt-6.1-terra",
      options: [effort("medium"), { id: "serviceTier", value: "priority" }],
    },
    tiers: [{ profile: "investigator", requestedTier: "priority", reportedTier: null }],
  });
  expect((await ran("optimizer")).model).toEqual({
    instanceId: "anthropic",
    model: "claude-sonnet-5-6",
    options: [effort("medium")],
  });
  expect(await ran()).toEqual({
    model: { instanceId: "openai-codex", model: "usual", options: [] },
    tiers: [{ profile: null, requestedTier: null, reportedTier: null }],
  });
});

test("the requested and the reported tier are kept apart, for each turn", async () => {
  const { coordinator, spawn, call } = start();
  const { data } = await spawn("investigator");
  coordinator.results.noteTier(data.agentId, "default");
  await call("send_input", { target: data.agentId, message: "A detail" });
  expect(coordinator.results.tiers(data.agentId)).toEqual([
    { profile: "investigator", requestedTier: "priority", reportedTier: "default" },
    { profile: "investigator", requestedTier: "priority", reportedTier: null },
  ]);
});

test("a profile without its credential is refused before anything is sent, with no other model", async () => {
  const { brain, choices, spawn, call } = start([DEEPSEEK, TERRA]);
  expect(await spawn("optimizer")).toMatchObject({
    kind: "denied",
    reason: expect.stringMatching(/no access to claude-sonnet-5-6.*no other model was tried/u),
  });
  expect(brain.created).toEqual([]);

  // A worker that already runs loses its turn in the same way.
  const { data } = await spawn("investigator");
  choices.splice(1, 1);
  expect(await call("send_input", { target: data.agentId, message: "More" })).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("no access to gpt-6.1-terra"),
  });
  expect(brain.commandIds).toHaveLength(1);
});

test("a worker whose sign-in is broken is refused at once and is never started", async () => {
  let reason: Awaited<ReturnType<ModelAvailability>> = "credential-invalid";
  const { brain, spawn, call } = start(undefined, true, async () => reason);
  const refused = {
    kind: "denied",
    reason: expect.stringMatching(/Signing in to its provider again.*no other model was tried/u),
  };
  expect(await spawn()).toMatchObject(refused);
  expect(await spawn("investigator")).toMatchObject(refused);
  expect(brain.created).toEqual([]);

  reason = undefined;
  const { data } = await spawn();
  reason = "credential-invalid";
  expect(await call("send_input", { target: data.agentId, message: "More" })).toMatchObject(
    refused,
  );
  expect(brain.commandIds).toHaveLength(1);
});

test("deleting a conversation does not lower what the profiles have spent", async () => {
  const { ledger, coordinator, spawn, spend, limit, profiles } = start();
  const { data } = await spawn("everyday");
  limit(2);
  spend(data.agentId, 2);
  await coordinator.closeForSession(SESSION);
  const { confirmationToken } = ledger.createDeletionPreview("desktop", {
    scope: { kind: "session", sessionId: SESSION },
  });
  const { operation } = ledger.prepareDeletion(
    {
      ...command(SESSION, ledger.resumeSessionConnection(SESSION, "openai", "desktop"), "delete"),
      type: "HistoryDeleteSession",
      payload: { targetSessionId: SESSION, confirmationToken },
    },
    "desktop",
  );
  ledger.finalizeDeletion(operation.deletionOperationId);
  expect(ledger.subagents.get(data.agentId)).toBeUndefined();
  expect(profiles.snapshot().spentUsd).toBe(2);
  expect(profiles.resolve("everyday")).toHaveProperty("refused");
});

test("the monthly limit stops paid workers, and only those", async () => {
  const { spawn, call, spend, limit, profiles } = start();
  const { data } = await spawn("everyday");
  spend(data.agentId, 3, "2025-01-15T00:00:00.000Z");
  spend((await spawn()).data.agentId, 5);
  expect(profiles.snapshot().spentUsd).toBe(0);

  limit(2);
  spend(data.agentId, 1.5);
  expect((await spawn("everyday")).data.status).toBe("completed");
  spend(data.agentId, 0.5);
  expect(profiles.snapshot().spentUsd).toBe(2);
  const refused = { kind: "denied", reason: expect.stringContaining("$2.00 of the owner's $2.00") };
  expect(await spawn("everyday")).toMatchObject(refused);
  expect(await spawn("optimizer")).toMatchObject(refused);
  expect(await call("send_input", { target: data.agentId, message: "More" })).toMatchObject(
    refused,
  );
  expect((await spawn("investigator")).data.status).toBe("completed");

  limit(null);
  expect((await spawn("everyday")).data.status).toBe("completed");
});

test("Kate reads what each profile is for, and is never offered the business-call one", async () => {
  const { binding, spawn, profiles } = start([DEEPSEEK, TERRA]);
  const { description } = binding.tools.find(({ name }) => name === "spawn_agent")!;
  expect(description).toContain("- everyday (DeepSeek V4.1 Flash, low, billed by use): Bulky");
  expect(description).toContain("- investigator (GPT-6.1 Terra, medium, on the subscription):");
  expect(description).toContain("same wrong optimum twice");
  expect(description).toContain("- optimizer (unavailable now):");
  expect(description).not.toContain("business");
  expect(profiles.settings().profiles.at(-1)).toMatchObject({
    id: "business-calls",
    model: "gpt-6.1-terra",
    effort: "low",
    fast: true,
  });
  expect(await spawn("business-calls")).toMatchObject({ kind: "denied" });
});

test("a session that may not hold results is not offered profiles and cannot use one", async () => {
  const { binding, brain, spawn } = start(undefined, false);
  const { description } = binding.tools.find(({ name }) => name === "spawn_agent")!;
  expect(description).not.toContain("investigator");
  expect(await spawn("everyday")).toMatchObject({ kind: "denied" });
  expect(brain.created).toEqual([]);
});

test("every client reads and saves the same settings, and a stale save changes nothing", async () => {
  const { ledger, coordinator, spawn } = start([DEEPSEEK, TERRA]);
  const service = createControlService({
    ledger,
    port: 0,
    authenticate: (request) => request.headers.has("x-test"),
    brainSubagents: coordinator,
  });
  cleanups.push(() => service.close());
  const url = `http://127.0.0.1:${service.port}/v1/settings/worker-profiles`;
  const send = (body?: object) =>
    fetch(url, {
      headers: { "x-test": "owner" },
      method: body ? "PUT" : "GET",
      body: body && JSON.stringify(body),
    });
  expect((await fetch(url)).status).toBe(401);

  const first = workerProfilesSchema.parse(await (await send()).json());
  expect(first).toMatchObject({ ...DEFAULT_WORKER_PROFILES, spentUsd: 0 });
  expect(first.choices.map(({ billing, fast }) => ({ billing, fast }))).toEqual([
    { billing: "api", fast: false },
    { billing: "subscription", fast: true },
  ]);

  // The Sonnet profile has no credential here. It stays as saved while another one changes.
  const terra = { provider: "openai-codex", model: "gpt-6.1-terra", effort: "low" };
  const saved = await send(change(first, { ...terra, description: "Reading that costs nothing" }));
  expect(saved.status).toBe(200);
  const second = workerProfilesSchema.parse(await saved.json());
  expect(second.revision).toBe(1);
  const { data } = await spawn("everyday");
  expect(ledger.subagents.get(data.agentId)!.model.model).toBe("gpt-6.1-terra");

  expect((await send(change(first, { effort: "high" }))).status).toBe(409);
  for (const wrong of [
    { provider: "anthropic", model: "claude-sonnet-5-6", effort: "medium" },
    { effort: "ludicrous" },
    { provider: "fireworks", model: FIREWORKS_BRAIN_MODEL, fast: true },
    { description: " " },
  ])
    expect((await send(change(second, wrong))).status).toBe(400);
  expect((await send({ ...change(second, {}), profiles: [] })).status).toBe(400);
  expect(await (await send()).json()).toEqual(second);
});
