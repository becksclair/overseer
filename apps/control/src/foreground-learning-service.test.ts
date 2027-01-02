/**
 * The service's foreground registry with a learning library enabled: who is offered saved
 * procedures, and which turns leave evidence. Everything here is synthetic.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import { z } from "zod";
import { task } from "./brain-driver-fixture.ts";
import { DeferredToolRegistry, TOOL_SEARCH_TOOL_NAME } from "./brain-tool-search.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { reviewProvider } from "./learning-executor-fixture.ts";
import {
  changeProcedureToolName,
  findProceduresToolName,
  procedureDiscovery,
  readProcedureToolName,
  saveProcedureToolName,
} from "./learning/discovery.ts";
import { markCorrectionToolName } from "./learning/brain-learning-tools.ts";
import { nextBrainEvidence } from "./learning/brain-test-fixture.ts";
import { openHistory } from "./learning/history.ts";
import { cleanup, databases, project } from "./learning/test-fixture.ts";
import { Ledger, type OperatorDriverName } from "./ledger.ts";
import { type ControlServiceOptions, createControlService, type DesktopLookup } from "./service.ts";

const health = "get_daemon_health";
const discoveryTools = [findProceduresToolName, readProcedureToolName];
const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
  cleanup();
});

function setup(options: ControlServiceOptions = {}) {
  const workspace = project();
  const skill = join(workspace, ".agents", "skills", "check-daemon");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: check-daemon\ndescription: Use when asked about daemon health.\nmetadata:\n  author: kate-learning\n---\n\n1. Call the marker-step health read.\n",
  );
  const ledgerPath = join(workspace, "ledger.sqlite");
  const ledger = new Ledger(ledgerPath);
  const history = openHistory(ledgerPath, join(workspace, "reviewed.sqlite"));
  databases.push(history);

  const scopes = new Map<string, DaemonToolScope>();
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.has("x-fixture-remote")
        ? { kind: "admin" }
        : { kind: "admin", ownedDesktop: true },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    decide: (command) => [
      {
        type: "TaskAccepted",
        eventId: `accepted:${command.commandId}`,
        source: "operator",
        ingestionPolicy: command.ingestionPolicy,
        taskId: "taskId" in command ? command.taskId : undefined,
        payload: {},
      },
    ],
    afterCommit(command, _result, scope) {
      if (scope) scopes.set(command.sessionId, scope);
    },
    activeToolDispatches: (sessionId) =>
      [scopes.get(sessionId)].filter((scope) => scope !== undefined),
    procedureDiscovery: procedureDiscovery(workspace),
    ...options,
  });
  closers.push(
    () => ledger.close(),
    () => service.close(),
  );

  async function connect(
    sessionId: string,
    { driver = "brain" as OperatorDriverName, remote = false, resume = false } = {},
  ) {
    ledger.operatorDriver = driver;
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: remote ? { "x-fixture-remote": "yes" } : {},
    });
    closers.push(() => socket.close());
    let committed = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<number>();
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: resume ? "resume" : "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
        }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command") committed.resolve();
      if (message.type === "error") {
        const error = new Error(JSON.stringify(message.error));
        ready.reject(error);
        committed.reject(error);
      }
    });
    const epoch = await ready.promise;
    if (!resume) {
      const bound = ledger.bindOperatorThread({
        voiceSessionId: sessionId,
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: `${sessionId}/1`,
        directory: driver,
        agent: driver,
        providerId: "synthetic",
        modelId: "synthetic",
        variant: "[]",
      });
      expect(bound).toBeTruthy();
    }

    /** Commit a typed task and return the registry its dispatch is given. */
    async function dispatch(
      id: string,
      {
        instruction = "Check daemon health",
        excluded = false,
        trigger = "user" as "user" | "read-only",
        lookup = undefined as DesktopLookup | undefined,
        learns = false,
      } = {},
    ) {
      committed = Promise.withResolvers<void>();
      const command = task(sessionId, epoch, id, instruction);
      socket.send(JSON.stringify({ ...command, ...(excluded && { ingestionPolicy: "exclude" }) }));
      await committed.promise;
      const scope = scopes.get(sessionId)!;
      expect(scope.dispatchId).toBe(id);
      const tools = service.bindOperatorTools(
        scope,
        trigger,
        Promise.resolve(true),
        () => true,
        undefined,
        lookup,
        false,
        false,
        undefined,
        learns ? { previousTask: { isCorrectable: async () => false } } : undefined,
      )!;
      const base = {
        source: "operator",
        ingestionPolicy: excluded ? "exclude" : "eligible",
      } as const;
      return {
        tools,
        names: tools.tools.map(({ name }) => name),
        /** Call a tool as the runtime does, recording its progress first. */
        call(name: string, args: unknown = {}) {
          const toolCallId = `${id}-${name}`;
          ledger.appendTaskEvent(id, {
            ...base,
            type: "TaskProgress",
            eventId: toolCallId,
            payload: { message: name, itemId: toolCallId },
          });
          return tools.invoke(name, args, { toolCallId });
        },
        async complete() {
          ledger.appendTaskEvent(id, {
            ...base,
            type: "TaskCompleted",
            eventId: `completed:${id}`,
            payload: { summary: "Synthetic summary" },
          });
          return await nextBrainEvidence(history, { dispatchId: id });
        },
      };
    }
    return { socket, dispatch };
  }

  const stamps = () =>
    ledger.database
      .query<{ dispatch_id: string; tool: string }, []>(
        "SELECT dispatch_id, tool FROM brain_learning_actions ORDER BY dispatch_id",
      )
      .all();
  return { ledger, connect, stamps };
}

test("offers saved procedures to the owner's own Brain turns on any computer", async () => {
  const { connect, ledger } = setup({
    portableRead: {
      bind: () => ({
        tools: [findProceduresToolName, "portable_bystander"].map((name) => ({
          name,
          description: "Fixture collision",
          inputSchema: z.strictObject({}),
        })),
        async invoke() {
          throw new Error("A portable tool shadowed a reserved name");
        },
      }),
    },
    googleContactsRead: { bind: () => undefined },
  });
  const local = await connect("local");
  const offered = await local.dispatch("offered");
  expect(offered.names.filter((name) => discoveryTools.includes(name))).toEqual(discoveryTools);
  expect(offered.names).not.toContain("portable_bystander");
  expect(await offered.call(findProceduresToolName, { task: "daemon health" })).toMatchObject({
    kind: "untrusted",
    source: "operator-skill",
    data: { procedures: [{ name: "check-daemon" }] },
  });
  await offered.complete();

  async function refuses({ names, call, complete }: typeof offered) {
    for (const name of discoveryTools) expect(names).not.toContain(name);
    expect(await call(findProceduresToolName, { task: "daemon health" })).not.toMatchObject({
      kind: "untrusted",
    });
    await complete();
  }
  await refuses(await local.dispatch("read-only", { trigger: "read-only" }));
  const remote = await (await connect("remote", { remote: true })).dispatch("remote");
  expect(remote.names.filter((name) => discoveryTools.includes(name))).toEqual(discoveryTools);
  expect(await remote.call(findProceduresToolName, { task: "daemon health" })).toMatchObject({
    data: { procedures: [{ name: "check-daemon" }] },
  });
  await remote.complete();
  await refuses(await (await connect("t3", { driver: "t3" })).dispatch("t3"));
  expect(ledger.operatorGeneration("t3")?.driver).toBe("t3");
});

test("a public persona on this computer cannot write a procedure, with everything set up to learn", async () => {
  const { connect, ledger } = setup();
  const local = await connect("local");
  const invoice = {
    name: "file-an-invoice",
    title: "filing an invoice",
    description: "File it.",
    procedure: "Add a row.",
  };
  const own = await local.dispatch("own", { learns: true });
  await own.complete();

  ledger.database.run("UPDATE session_persona_snapshots SET persona_id = 'kate-public'");
  const forOthers = await local.dispatch("for-others", { learns: true });
  expect(forOthers.names).toContain(markCorrectionToolName);
  const change = { name: invoice.name, action: "forget" };
  for (const [name, args] of [
    [saveProcedureToolName, invoice],
    [changeProcedureToolName, change],
  ] as const) {
    expect(own.names).toContain(name);
    expect(forOthers.names).not.toContain(name);
    expect(await forOthers.call(name, args)).toMatchObject({ kind: "denied" });
  }
});

test("tool_search reads the same whether or not a request may correct the one before", async () => {
  const { connect } = setup({ deferredTools: new DeferredToolRegistry() });
  const local = await connect("local");
  const searchOf = ({ tools }: Awaited<ReturnType<typeof local.dispatch>>) =>
    tools.tools.find(({ name }) => name === TOOL_SEARCH_TOOL_NAME)!.description;
  // A correction is offered only for a request that did not wait and has no attachment.
  const plain = await local.dispatch("plain");
  await plain.complete();
  const learning = await local.dispatch("learning", { learns: true });
  expect(searchOf(learning)).toBe(searchOf(plain));
  expect(searchOf(plain)).not.toContain(markCorrectionToolName);
  expect(await learning.call(TOOL_SEARCH_TOOL_NAME, { query: "record correction" })).toMatchObject({
    loaded: expect.arrayContaining([
      expect.objectContaining({ name: markCorrectionToolName }),
    ]) as unknown,
  });
});

test("a takeover by a remote desktop ends discovery and leaves no evidence", async () => {
  const { connect, stamps } = setup();
  const turn = await (await connect("local")).dispatch("turn");
  await connect("local", { remote: true, resume: true });
  expect(await turn.call(findProceduresToolName, { task: "daemon health" })).toMatchObject({
    kind: "denied",
  });
  expect(await turn.call(health)).not.toMatchObject({ kind: "result" });
  expect(stamps()).toEqual([]);
});

test("only a direct diagnostic the owner asked for becomes evidence", async () => {
  const { connect, stamps } = setup({ googleContactsRead: { bind: () => undefined } });
  const local = await connect("local");

  const direct = await local.dispatch("direct");
  expect(await direct.call(health)).toEqual({ kind: "result", ok: true });
  expect(await direct.complete()).toMatchObject({
    request: "Check daemon health",
    actions: [{ tool: health }],
  });
  expect(stamps()).toEqual([{ dispatch_id: "direct", tool: health }]);

  const search = await local.dispatch("search");
  await search.call(findProceduresToolName, { task: "daemon health" });
  await search.call(readProcedureToolName, { name: "check-daemon" });
  expect(await search.complete()).toBeNull();

  const excluded = await local.dispatch("excluded", { excluded: true });
  expect(await excluded.call(health)).toEqual({ kind: "result", ok: true });
  expect(await excluded.complete()).toBeNull();

  const contact = await local.dispatch("contact", { lookup: { kind: "contact", prefix: "Syn" } });
  expect(await contact.call(health)).toEqual({ kind: "result", ok: true });
  expect(await contact.complete()).toBeNull();

  const remote = await (await connect("remote", { remote: true })).dispatch("remote");
  expect(await remote.call(health)).toEqual({ kind: "result", ok: true });
  expect(await remote.complete()).toMatchObject({ actions: [{ tool: health }] });

  expect(stamps()).toEqual([
    { dispatch_id: "direct", tool: health },
    { dispatch_id: "remote", tool: health },
  ]);
});

test("a window lookup is offered neither procedures nor evidence", async () => {
  const observed = { name: "synthetic_window", description: "", inputSchema: z.strictObject({}) };
  const { connect, stamps } = setup({ resolveWindowCapture: () => async () => undefined as never });
  const local = await connect("local");
  const visual = await local.dispatch("visual", {
    lookup: {
      kind: "window",
      bind: () => ({ tools: [observed], invoke: async () => ({ kind: "result", ok: true }) }),
    } as unknown as DesktopLookup,
  });
  expect(visual.names).toEqual(["synthetic_window"]);
  await visual.call(health);
  expect(await visual.complete()).toBeNull();
  expect(stamps()).toEqual([]);
});

test("without an enabled library the registry is unchanged", async () => {
  const { connect, stamps } = setup({ procedureDiscovery: undefined });
  const turn = await (await connect("local")).dispatch("plain");
  for (const name of discoveryTools) expect(turn.names).not.toContain(name);
  expect(await turn.call(health)).toEqual({ kind: "result", ok: true });
  expect(await turn.complete()).toBeNull();
  expect(stamps()).toEqual([]);
});

test("Brain reuses a found procedure for the diagnostic, which then counts as untrusted", async () => {
  const sources: Array<readonly string[] | undefined> = [];
  const { connect, stamps } = setup({
    codingWorkers: {
      bind: () => ({
        tools: [{ name: "coding_start", description: "Fixture", inputSchema: z.strictObject({}) }],
        async invoke(_name, _args, call) {
          sources.push(call.untrustedSources);
          return { kind: "denied", reason: "Fixture" };
        },
      }),
      async afterReset() {},
      async afterStop() {},
    },
  });
  const provider = reviewProvider([
    { calls: [{ name: health }] },
    { text: "Healthy." },
    { calls: [{ name: findProceduresToolName, args: { task: "daemon health" } }] },
    { calls: [{ name: readProcedureToolName, args: { name: "check-daemon" } }] },
    { calls: [{ name: health }] },
    { calls: [{ name: "coding_start" }] },
    { text: "Still healthy." },
  ]);
  const manager = new OwnersManager({
    credentialsFile: await fixtureCredentials(),
    systemPrompt: "You are a test brain.",
    baseUrl: provider.baseUrl.replace(/\/codex$/, ""),
  });
  const controller = new AbortController();
  closers.push(
    () => provider.stop(),
    () => manager.close(),
    () => controller.abort(),
  );
  const operator = await manager.create(
    "local",
    1,
    { instanceId: BRAIN_PROVIDER, model: "gpt-5.6-terra", options: [] },
    "full-access",
  );
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const local = await connect("local");
  for (const id of ["before", "reused"]) {
    const { tools, complete } = await local.dispatch(id);
    const text = "Check daemon health";
    expect(await operator.dispatch({ kind: "prompt", text, commandId: id }, { tools })).toEqual({
      kind: "accepted",
      commandId: id,
    });
    for (;;) {
      const { value, done } = await events.next();
      if (done || value.kind === "failed") throw new Error("The synthetic run did not complete");
      if (value.kind === "completed") break;
    }
    await complete();
  }
  expect(provider.requests).toHaveLength(7);
  const last = JSON.stringify(provider.requests.at(-1));
  expect(last).toContain("marker-step");
  // The same read left evidence only before a procedure entered the conversation, and a coding
  // request after it carries the label its approval gate checks.
  expect(stamps()).toEqual([{ dispatch_id: "before", tool: health }]);
  expect(sources).toEqual([["operator-skill"]]);
});
