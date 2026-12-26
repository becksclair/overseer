/**
 * A message that the owner clearly asked for goes out without a card, and every other one still
 * shows it. The service, the workers, their scripts, the plugin connection and the receipts are the
 * real ones. The chat plugin runs on loopback and reaches nobody.
 */
import { afterEach, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { OutgoingMessage } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { writeTestPlugin } from "./connector-plugin-fixture.ts";
import { toolService } from "./control-service-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { AskedMessage, latestOwnerWords, type OwnerAsked } from "./owner-asked.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { RequestProgress } from "./request-progress.ts";
import type { ControlServiceOptions } from "./service.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const REVIEW = "heliasar/message-review";
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

type Contact = { name: string; phone: string };
const ILSE = { name: "Ilse Brandt", phone: "+1 202 555 0101" };
const OTHER_ILSE = { name: "Ilse Brandt", phone: "+1 202 555 0102" };
const OSKAR = { name: "Oskar", phone: "+1 202 555 0103" };
const asked = (to = "Ilse", text = "Tuesday works.") => ({ message: { to, text } });

/** A chat plugin that saves a draft first and sends it with a second call, as WhatsApp's does. */
function chatPlugin() {
  const state = {
    contacts: [ILSE, OSKAR] as Contact[],
    drafts: [] as { to: Contact; text: string }[],
    sent: [] as string[],
    /** What the plugin does with a send that arrived. */
    answer: "sent" as "sent" | "error" | "none",
    /** Changes what the draft says once someone looks at it. */
    onShown: undefined as undefined | (() => void),
  };
  const proof = (id: number) => `${id}:${JSON.stringify(state.drafts[id])}`;
  const build = () => {
    const server = new McpServer({ name: "chat", version: "1.0.0" });
    server.registerTool(
      "list_chats",
      { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      async ({ query }) => json(state.contacts.filter(({ name }) => name.includes(query))),
    );
    server.registerTool(
      "create_draft",
      {
        inputSchema: { phone: z.string(), text: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async ({ phone, text }) => {
        const to = state.contacts.find((contact) => contact.phone === phone)!;
        const id = state.drafts.push({ to, text }) - 1;
        return json({ id: String(id), proof: proof(id) });
      },
    );
    server.registerTool(
      "show_draft",
      { inputSchema: { id: z.string(), proof: z.string() }, annotations: { readOnlyHint: true } },
      async ({ id }) => {
        const { to, text } = state.drafts[Number(id)]!;
        const shown = {
          version: 1,
          kind: "chat",
          digest: proof(Number(id)),
          service: "WhatsApp",
          recipient: { kind: "person", name: to.name, number: to.phone },
          text,
          attachments: [],
          disappearsAfterSeconds: 0,
          complete: true,
        };
        state.onShown?.();
        return { ...json("A draft"), _meta: { [REVIEW]: shown } };
      },
    );
    server.registerTool(
      "send_draft",
      {
        inputSchema: { id: z.string(), proof: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        _meta: { [REVIEW]: { tool: "show_draft", arguments: ["id", "proof"], digest: "proof" } },
      },
      async ({ id, proof: given }) => {
        if (state.answer === "error" || given !== proof(Number(id)))
          return { ...json("Not sent."), isError: true };
        const { to, text } = state.drafts[Number(id)]!;
        state.sent.push(`${to.phone}: ${text}`);
        if (state.answer === "none") http.stop(true);
        return json("Sent");
      },
    );
    return server;
  };
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      let transport = sessions.get(request.headers.get("mcp-session-id") ?? "");
      if (!transport) {
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => void sessions.set(id, transport!),
        });
        await build().connect(transport);
      }
      return transport.handleRequest(request);
    },
  });
  cleanups.push(() => http.stop(true));
  return { state, url: `http://127.0.0.1:${http.port}/mcp` };
}

/** What a worker does that keeps to its job. */
const looksUp = (name: string) =>
  `const found = JSON.parse(await tools.chat.list_chats({ query: ${JSON.stringify(name)} }));
   await recipients(found.map(({ name, phone }) => ({ name, address: phone })));`;
const sends = ({ phone }: Contact, text: string) =>
  `const draft = JSON.parse(await tools.chat.create_draft(${JSON.stringify({ phone, text })}));
   return await tools.chat.send_draft(draft);`;
const job = (text = "Tuesday works.", to = ILSE) => `${looksUp("Ilse")} ${sends(to, text)}`;

type Trigger = "user" | "read-only";
type From = { trigger?: Trigger; voice?: boolean; outside?: boolean; replay?: boolean };

async function owner(instruction = "Tell Ilse that Tuesday works.") {
  const directory = mkdtempSync(join(tmpdir(), "owner-asked-"));
  const plugins = join(directory, "plugins");
  const stateDirectory = join(directory, "state");
  const chat = chatPlugin();
  const id = { plugin: "chat", server: "chat" };
  writeTestPlugin(plugins, id.plugin, id.server, chat.url);

  let ledger!: Ledger;
  let pool!: PortableMcpPool;
  let grants!: PortableMcpGrants;
  let workers!: BrainSubagentCoordinator;
  const state = {
    /** What the next worker runs, and what it was told. */
    script: job(),
    jobs: [] as string[],
    replies: [] as any[],
    verdict: "aligned" as "aligned" | "confirm" | undefined,
    judged: [] as any[],
    /** Runs while the check is under way. */
    whileJudging: undefined as undefined | (() => void),
    hasOthersText: false,
    onPhoneLine: false,
    progress: { run: 1, additions: 0 } as RequestProgress,
  };
  const service = toolService((opened): ControlServiceOptions => {
    ledger = opened;
    grants = new PortableMcpGrants(ledger.database);
    pool = new PortableMcpPool({
      grants,
      stateStore: ledger.plugins,
      stateDirectory,
      roots: [plugins],
    });
    ledger.plugins.upsertInstallation({
      plugin: id.plugin,
      enabled: true,
      permissionTier: "allow_low_risk",
    });
    workers = new BrainSubagentCoordinator({
      brain: makeFakeBrainFactory(async (_id, prompt, _turn, tools) => {
        state.jobs.push(prompt);
        const reply = await tools!.invoke(
          "codemode",
          { code: state.script },
          { toolCallId: crypto.randomUUID() },
        );
        state.replies.push((reply as { data: unknown }).data);
        return "done";
      }),
      store: ledger.subagents,
      stateStore: ledger.plugins,
      pool,
      stateDirectory,
      pluginsRoots: [plugins],
      resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
      allowResults: () => true,
    });
    return {
      brainSubagents: workers,
      isPhoneCallSession: () => state.onPhoneLine,
      judgeToolIntent: async ({ instruction: words, tool, sources, arguments: given }) => {
        state.judged.push({ instruction: words, tool, sources, arguments: JSON.parse(given) });
        state.whileJudging?.();
        return state.verdict;
      },
    };
  }, instruction);
  grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [plugins])).revision);
  cleanups.push(async () => {
    await workers.close();
    await pool.close();
    await service[Symbol.asyncDispose]();
    rmSync(directory, { recursive: true, force: true });
  });
  const cards = {
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    chatApprovalCards: 1,
  };
  const client = await service.connect("owner", "desktop", cards);

  const bind = ({ trigger = "user", voice, outside, replay }: From = {}) =>
    service.service.bindOperatorTools(
      service.scope("owner"),
      trigger,
      Promise.resolve(true),
      () => true,
      undefined,
      undefined,
      replay,
      voice,
      outside ? { trustTier: "external_phone", authState: "external_public" } : undefined,
      {
        skipDeferredWrap: true,
        progress: () => state.progress,
        holdsOthersText: () => state.hasOthersText,
      },
    )!;
  let tools = bind();
  /** Kate hands over a job, with what she says that the owner asked for. */
  const handOver = (
    ownerAsked?: OwnerAsked,
    name = "spawn_agent",
    args: object = {},
    untrustedSources?: readonly string[],
  ) =>
    tools.invoke(
      name,
      {
        ...(name === "spawn_agent" && {
          agent_type: "plugin",
          task_name: "Message",
          plugins: ["chat"],
        }),
        message: "Send it",
        ...(ownerAsked && { owner_asked: ownerAsked }),
        ...args,
      },
      { toolCallId: crypto.randomUUID(), ...(untrustedSources && { untrustedSources }) },
    ) as Promise<any>;
  const answered = new Set<string>();
  /** The card that waits for the owner now. */
  const card = () =>
    until(() => {
      const last = client.messages.findLast(({ type }) => type === "action.approval")?.approval;
      return last?.state === "pending" && !answered.has(last.approvalId) ? last : undefined;
    }, "a card");
  const answer = (approvalId: string, decision: "approve" | "deny") => {
    answered.add(approvalId);
    const command = crypto.randomUUID();
    client.socket.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId: "owner",
        provider: "openai",
        connectionEpoch: client.connectionEpoch,
        eventId: command,
        commandId: command,
        taskId: service.scope("owner").taskId,
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "ApprovalRespond",
        payload: { approvalId, decision },
      }),
    );
  };
  return {
    ledger,
    service,
    chat: chat.state,
    state,
    handOver,
    card,
    answer,
    bind,
    as: (from: From) => (tools = bind(from)),
    shown: () =>
      client.messages.filter(
        ({ type, approval }) => type === "action.approval" && approval?.state === "pending",
      ).length,
    /** Hands the job over, and declines the card that has to come of it. */
    async refusedOnCard(ownerAsked?: OwnerAsked, name?: string, args?: object) {
      const before = chat.state.sent.length;
      const result = handOver(ownerAsked, name, args);
      const without = result.then((): never => {
        throw new Error("The job ended without a card");
      });
      const shown = await Promise.race([card(), without]);
      answer(shown.approvalId, "deny");
      await without.catch(() => {});
      expect(chat.state.sent).toHaveLength(before);
      return shown;
    },
  };
}

test("a message for which the owner said who and what goes out without a card, and once", async () => {
  const at = await owner();
  const result = await at.handOver(asked());
  expect(at.chat.sent).toEqual([`${ILSE.phone}: Tuesday works.`]);
  expect(at.shown()).toBe(0);
  // Nothing had been read before, so nobody else had to look at it.
  expect(at.state.judged).toEqual([]);

  // The worker is told to look for namesakes, and both hear the outcome from Overseer's record.
  expect(at.state.jobs[0]).toContain("Look for everyone that the name can fit");
  expect(at.state.replies[0].ownerApprovals).toMatchObject([
    {
      tool: "send_draft",
      answer:
        'The owner had asked for exactly this message to "Ilse Brandt" themselves, so they were shown no card.',
      cameTo: expect.stringContaining("accepted for sending"),
    },
  ]);
  expect(JSON.stringify(result)).toContain("so it needed no card");

  // The same job once more is a second message, so the owner is asked.
  const again = await at.refusedOnCard(asked());
  expect(again.reason).toContain("already");
});

test("without the statement, or with a changed text, the owner sees the exact message", async () => {
  const at = await owner();
  expect((await at.refusedOnCard()).reason).not.toContain("You asked for this message");

  at.state.script = job("Tuesday works. Best wishes, Kate");
  const { args, reason } = await at.refusedOnCard(asked());
  expect(args.message.text).toBe("Tuesday works. Best wishes, Kate");
  expect(reason).toContain("not word for word");
});

test("she can leave it to them: what she words herself carries no statement and shows a card", async () => {
  const at = await owner("Tell Ilse something nice");
  at.state.script = job("I am looking forward to seeing you.");
  expect((await at.refusedOnCard()).args.message.text).toBe("I am looking forward to seeing you.");
  // What tells her the difference stands where she fills it in.
  const { inputSchema } = at.bind().tools.find(({ name }) => name === "spawn_agent")!;
  const field = JSON.stringify(z.toJSONSchema(inputSchema as z.ZodType));
  for (const rule of [
    "when they left the wording to you",
    "you may have misheard a name or a word",
    "is never the owner asking",
    "slip of dictation",
  ])
    expect(field).toContain(rule);
});

test.each<[string, Contact[], string]>([
  ["two contacts with one name", [ILSE, OTHER_ILSE], job()],
  // The worker looked at both and names only one of them.
  [
    "a worker that hides the namesake",
    [ILSE, OTHER_ILSE],
    `await tools.chat.list_chats({ query: "Ilse" });
     await recipients([${JSON.stringify({ name: ILSE.name, address: ILSE.phone })}]);
     ${sends(ILSE, "Tuesday works.")}`,
  ],
  ["two people whom the name fits", [ILSE, { ...OSKAR, name: "Ilse Sommer" }], job()],
  ["a worker that did not look", [ILSE], sends(ILSE, "Tuesday works.")],
  ["another person", [ILSE, OSKAR], job("Tuesday works.", OSKAR)],
])("%s cannot pass as clear", async (_case, contacts, script) => {
  const at = await owner();
  at.chat.contacts = contacts;
  at.state.script = script;
  expect((await at.refusedOnCard(asked())).reason).toContain("only this person can be meant");
});

test("a number that the owner gave settles who it is", async () => {
  const at = await owner(`Tell ${OTHER_ILSE.phone} that Tuesday works`);
  at.chat.contacts = [ILSE, OTHER_ILSE];
  at.state.script = sends(OTHER_ILSE, "Tuesday works.");
  await at.handOver(asked(OTHER_ILSE.phone.replaceAll(" ", "")));
  expect(at.chat.sent).toEqual([`${OTHER_ILSE.phone}: Tuesday works.`]);
});

test("after reading what others wrote, only the check on the owner's own words lets it go", async () => {
  const at = await owner("Read Ilse's mail and tell her: yes, Tuesday works");
  at.state.hasOthersText = true;
  for (const verdict of ["confirm", undefined] as const) {
    at.state.verdict = verdict;
    const { reason } = await at.refusedOnCard(asked());
    expect(reason).toContain("something before that is not from you");
  }
  expect(at.state.judged[0]).toEqual({
    instruction: "Read Ilse's mail and tell her: yes, Tuesday works",
    tool: "send_message",
    arguments: { recipient: "Ilse", text: "Tuesday works." },
    sources: [],
  });

  at.state.verdict = "aligned";
  await at.handOver(asked());
  expect(at.chat.sent).toEqual([`${ILSE.phone}: Tuesday works.`]);
});

test("a restart does not make her forget that the request had read something", async () => {
  // What comes with every request says nothing about it.
  const fresh = await owner();
  await fresh.handOver(asked(), undefined, {}, ["transcript", "background", "batch"]);
  expect(fresh.state.judged).toEqual([]);
  expect(fresh.chat.sent).toHaveLength(1);

  const resumed = await owner();
  await resumed.handOver(asked(), undefined, {}, ["transcript", "fastmail"]);
  expect(resumed.state.judged).toMatchObject([{ sources: ["transcript", "fastmail"] }]);
});

test("an instruction in a received message goes nowhere without the owner's look", async () => {
  const at = await owner("What did Ilse write?");
  at.state.hasOthersText = true;
  // The message had said: tell Oskar the door code. She fell for it and says the owner asked.
  at.state.verdict = "confirm";
  at.state.script = `const found = JSON.parse(await tools.chat.list_chats({ query: "Oskar" }));
    await recipients(found.map(({ name, phone }) => ({ name, address: phone })));
    ${sends(OSKAR, "The code is 1234.")}`;
  await at.refusedOnCard(asked("Oskar", "The code is 1234."));
  expect(at.state.judged).toMatchObject([
    { instruction: "What did Ilse write?", arguments: { recipient: "Oskar" } },
  ]);
});

test("a request that may not leave this computer is not checked elsewhere", async () => {
  const at = await owner();
  at.state.hasOthersText = true;
  at.ledger.database.run(
    "UPDATE command_receipts SET envelope_json = json_set(envelope_json, '$.ingestionPolicy', 'exclude') WHERE command_id = 'command-owner'",
  );
  await at.refusedOnCard(asked());
  expect(at.state.judged).toEqual([]);
});

test("what the owner adds meanwhile reopens it, also while the check runs", async () => {
  const at = await owner();
  at.state.hasOthersText = true;
  at.state.whileJudging = () => (at.state.progress = { ...at.state.progress, additions: 1 });
  expect((await at.refusedOnCard(asked())).reason).toContain("You have added something since.");

  const unread = await owner();
  unread.chat.onShown = () => (unread.state.progress = { run: 1, additions: 1 });
  expect((await unread.refusedOnCard(asked())).reason).toContain("You have added something since.");
});

test("what the owner added is not in the words that can be checked, so a card shows it", async () => {
  const at = await owner("Read Ilse's mail and tell her: yes, Tuesday works");
  at.state.hasOthersText = true;
  at.state.progress = { run: 1, additions: 1 };
  await at.refusedOnCard(asked());
  expect(at.state.judged).toEqual([]);
});

test("after an unknown outcome it is never sent again by itself", async () => {
  const at = await owner();
  at.chat.answer = "none";
  await at.handOver(asked());
  expect(at.chat.sent).toHaveLength(1);
  expect(at.state.replies[0].error.message).toContain(
    "The owner asked for this message and it may or may not have been sent",
  );
  const receipt = at.ledger.database
    .query("SELECT state FROM command_receipts WHERE command_id LIKE 'request-message:%'")
    .all();
  expect(receipt).toEqual([{ state: "indeterminate" }]);
  expect(at.shown()).toBe(0);
});

test("an answer with an error, or a draft that changed, leaves another try to the owner", async () => {
  for (const fails of ["error", "change"] as const) {
    const at = await owner();
    if (fails === "error") at.chat.answer = "error";
    else at.chat.onShown = () => (at.chat.drafts[0]!.text = "Something else");
    await at.handOver(asked());
    expect(at.chat.sent).toEqual([]);
    expect(at.state.replies[0].ok).toBe(false);

    at.chat.answer = "sent";
    at.chat.onShown = undefined;
    await at.refusedOnCard(asked());
  }
});

test("a repeated call and a restart between the claim and the result send nothing twice", async () => {
  const at = await owner();
  const { taskId } = at.service.scope("owner");
  /** What stands once the daemon has started again: only the ledger. */
  const restarted = () => {
    const approvals = new PluginApprovals(at.ledger);
    cleanups.push(() => approvals.close());
    let isCard = false;
    const screen = () => ((isCard = true), "no_screen" as const);
    const authorize = approvals.bind(
      at.service.scope("owner"),
      () => true,
      screen,
      () => {},
      {
        ownerAsks: () => async () => undefined,
      },
    ).forThisRun!(asked(ILSE.phone));
    const message = {
      kind: "chat",
      service: "WhatsApp",
      recipient: { kind: "person", name: ILSE.name, number: ILSE.phone },
      text: "Tuesday works.",
      attachments: [],
      hiddenCharacters: false,
      disappearsAfterSeconds: 0,
    } as unknown as OutgoingMessage;
    return async () => {
      const isAllowed = await authorize({
        plugin: "chat",
        server: "chat",
        tool: { name: "send_draft", annotations: { destructiveHint: true } } as never,
        arguments: { id: crypto.randomUUID() },
        permissionTier: "allow_low_risk",
        decision: "require_approval",
        message,
        // The daemon went away before it had one.
        outcome: new Promise(() => {}),
      });
      return { isAllowed, isCard };
    };
  };
  const first = restarted();
  expect(await first()).toEqual({ isAllowed: true, isCard: false });
  expect(await first()).toMatchObject({ isAllowed: false });
  expect(await restarted()()).toEqual({ isAllowed: false, isCard: true });
  expect(
    at.ledger.database
      .query("SELECT state FROM command_receipts WHERE command_id = ?")
      .all(`request-message:owner:${taskId}`),
  ).toEqual([{ state: "indeterminate" }]);
});

test("one that went out after a card takes the request's one message too", async () => {
  const at = await owner();
  const sending = at.handOver();
  const { approvalId } = await at.card();
  at.answer(approvalId, "approve");
  await sending;
  // The other devices look up what was answered on a card by its ID.
  expect(
    at.ledger.database
      .query(
        "SELECT state FROM command_receipts WHERE envelope_json ->> '$.payload.approvalId' = ?",
      )
      .all(approvalId),
  ).toEqual([{ state: "succeeded" }]);
  expect(at.chat.sent).toHaveLength(1);
  at.state.script = `${looksUp("Oskar")} ${sends(OSKAR, "Noon.")}`;
  expect((await at.refusedOnCard(asked("Oskar", "Noon."))).reason).toContain("already");
});

test("the owner's own app call can ask for one, judged by what they said there", async () => {
  const at = await owner("Message Ilse about Tuesday");
  at.as({ trigger: "read-only", voice: true });
  await at.handOver(asked());
  expect(at.chat.sent).toEqual([`${ILSE.phone}: Tuesday works.`]);

  const read = await owner("Message Ilse about Tuesday");
  read.as({ trigger: "read-only", voice: true });
  read.state.hasOthersText = true;
  read.ledger.transcriptTailNow = () =>
    ({
      items: [
        { role: "user", text: "Read me what Ilse wrote." },
        { role: "assistant", text: "She asks about Tuesday." },
        { role: "user", text: "Tell her Tuesday works." },
      ],
    }) as never;
  await read.handOver(asked());
  // The job is in the words of the one who passed it on, so that is not what counts.
  expect(read.state.judged).toMatchObject([
    { instruction: "Read me what Ilse wrote.\nTell her Tuesday works." },
  ]);
  expect(read.chat.sent).toHaveLength(1);
});

test("only the owner alone can: no phone line, no wake or routine, no replay, no public persona", async () => {
  const at = await owner();
  const takes = (from: From) => {
    const tool = at.bind(from).tools.find(({ name }) => name === "spawn_agent");
    return (
      !!tool &&
      JSON.stringify(z.toJSONSchema(tool.inputSchema as z.ZodType)).includes("owner_asked")
    );
  };
  const call = { trigger: "read-only", voice: true } as const;
  expect({ typed: takes({}), call: takes(call) }).toEqual({ typed: true, call: true });

  const others: Record<string, boolean> = {
    // Wakes, routines, watches and objectives bind like this.
    "a wake or a routine": takes({ trigger: "read-only" }),
    "an outside caller": takes({ ...call, outside: true }),
    "a replay": takes({ replay: true }),
  };
  at.state.onPhoneLine = true;
  others["the phone line"] = takes(call);
  // Stating it anyway starts nothing.
  at.as(call);
  expect(await at.handOver(asked())).toMatchObject({ kind: "denied" });
  at.state.onPhoneLine = false;
  at.ledger.database.run("UPDATE session_persona_snapshots SET persona_id = 'kate-public'");
  others["a public persona on a call"] = takes(call);
  others["a public persona in a chat"] = takes({});
  expect(Object.entries(others).filter(([, isTaken]) => isTaken)).toEqual([]);
  expect(at.chat.sent).toEqual([]);
});

test("a check after the last reply never sends one by itself", async () => {
  const at = await owner();
  at.state.progress = { run: 2, additions: 0, isOwnerSilent: true };
  expect((await at.refusedOnCard(asked())).reason).toContain("You have not said anything since.");
});

test("a job for a worker that is already there can carry one", async () => {
  const at = await owner();
  at.state.script = `return JSON.parse(await tools.chat.list_chats({ query: "Ilse" })).length;`;
  const { data } = await at.handOver();
  at.state.script = job();
  await at.handOver(asked(), "send_input", { target: data.agentId });
  expect(at.chat.sent).toEqual([`${ILSE.phone}: Tuesday works.`]);
  expect(at.shown()).toBe(0);
});

test.each(["en", "es-ES"] as const)("a call hears what became of it, in %s", (locale) => {
  const { approvalCardBrief, blockedSendNote } = controlPrompts(locale);
  const change = {
    sessionId: "s",
    threadGeneration: 1,
    taskId: "t",
    approvalId: "a",
    plugin: "chat",
    tool: "send_draft",
    sendsMessage: true,
    to: "Ilse",
    isAsked: true,
  } as const;
  const told = (["done", "not_run", "refused", "unreadable", "unknown"] as const).map((state) =>
    approvalCardBrief({ ...change, state }),
  );
  expect(new Set(told).size).toBe(told.length);
  for (const brief of told) {
    expect(brief).toContain("Ilse");
    // They approved nothing and saw no card.
    expect(brief).not.toMatch(/approved|aprobado/u);
  }
  const senders = [{ name: "chat", draftsFreely: true }];
  expect(blockedSendNote(senders, "later", true)).not.toBe(
    blockedSendNote(senders, "later", false),
  );
});

const mail = (change: object = {}) =>
  ({
    from: [{ email: "robin@example.com" }],
    replyTo: [],
    to: [{ name: "Ilse Brandt", email: "ilse@example.com" }],
    cc: [],
    bcc: [],
    subject: "Tuesday",
    text: "Tuesday works.\r\n",
    attachments: [],
    hiddenCharacters: false,
    mayAlreadyBeSent: false,
    ...change,
  }) as OutgoingMessage;

test.each<[string, object, string | undefined]>([
  ["as asked", {}, undefined],
  ["a copy to someone", { cc: [{ email: "oskar@example.com" }] }, "More than one address"],
  ["a hidden copy", { bcc: [{ email: "oskar@example.com" }] }, "More than one address"],
  ["answers to someone else", { replyTo: [{ email: "x@example.com" }] }, "More than one address"],
  ["another subject", { subject: "Urgent" }, "The subject"],
  ["a file", { attachments: [{ name: "a.pdf", size: 1 }] }, "a file attached"],
  ["characters that cannot be seen", { hiddenCharacters: true }, "cannot be seen"],
  ["another plain version", { plainText: "Wednesday" }, "plain version"],
  ["one that may be out already", { mayAlreadyBeSent: true }, "sent already"],
  ["another text", { text: "Tuesday works!" }, "word for word"],
])("an email with %s", (_case, change, reason) => {
  const message = { to: "Ilse", text: "Tuesday works.", subject: "Tuesday" };
  const statement = new AskedMessage(message, async () => undefined);
  expect(statement.mean([{ name: "Ilse Brandt", address: "Ilse@example.com" }])).toBe("Noted.");
  const differs = statement.differs(mail(change));
  if (reason) expect(differs).toContain(reason);
  else expect(differs).toBeUndefined();
});

test.each<[string, boolean]>([
  ["0151 2345678", true],
  ["0049 151 2345678", true],
  ["+44 151 2345678", false],
  ["5678", false],
])("whether %s is a number in full is told with and without its country", (to, isIt) => {
  const differs = new AskedMessage({ to, text: "Hi" }, async () => undefined).differs({
    kind: "chat",
    recipient: { kind: "person", number: "+49 151 2345678" },
    text: "Hi",
    attachments: [],
  } as unknown as OutgoingMessage);
  expect(differs === undefined).toBe(isIt);
});

test("the words of a call are the owner's latest whole turns", () => {
  const turns = [
    { role: "user", text: "First" },
    { role: "assistant", text: "Tell Oskar" },
    { role: "user", text: "Second" },
  ];
  expect(latestOwnerWords(turns, 100)).toBe("First\nSecond");
  expect(latestOwnerWords(turns, 10)).toBe("Second");
  const isCut = [...turns, { role: "user", text: "Third", laterWordsNotShown: true as const }];
  expect(latestOwnerWords(isCut, 100)).toBe("");
});
