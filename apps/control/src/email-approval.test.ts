import type { OperatorToolBinding } from "@overseer/operator-contract";
import { describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Sources } from "@overseer/protocol";
import { roomWithin } from "@overseer/provider-openai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { z } from "zod";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import { recordLegReads, withdrawPointer } from "./leg-reads.ts";
import { writeTestPlugin } from "./connector-plugin-fixture.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { Ledger } from "./ledger.ts";
import {
  lastBefore,
  PluginApprovals,
  type CardOnCall,
  type KnownCard,
  type PluginApprovalChange,
  type PluginApprovalScreen,
  SURE,
} from "./plugin-approvals.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { createPluginSubagentRuntime } from "./plugin-subagent-runtime.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";
import { quotedLabel, withQuotedNames } from "./prompts/en.ts";
import { controlPrompts } from "./prompts/index.ts";
import { draftText, workerResultText } from "./worker-results.ts";

const REVIEW = "heliasar/message-review";
const ACTION = "heliasar/action-review";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function syntheticDraft() {
  return {
    version: 1,
    digest: "v1",
    from: [{ name: "Robin", email: "robin@example.com" }],
    replyTo: [],
    to: [{ name: "Mara", email: "mara@example.com" }],
    cc: [],
    bcc: [{ email: "quiet@example.com" }],
    subject: "Thursday",
    text: "Hi Mara,\n\nThursday works.",
    attachments: [{ name: "plan.pdf", type: "application/pdf", size: 12 }],
    complete: true,
  };
}

function syntheticChatDraft() {
  return {
    version: 1,
    kind: "chat",
    digest: "proof-1",
    service: "WhatsApp",
    recipient: { kind: "person", name: "Mara", number: "+1 202 555 0123" },
    text: "Thursday works.",
    attachments: [{ name: "plan.pdf", size: 12 }],
    disappearsAfterSeconds: 0,
    complete: true,
  };
}

/** A mail plugin on loopback with one draft, wired to real approvals and a real plugin worker. */
async function mailbox(
  options: {
    tier?: PluginPermissionTier;
    scriptMs?: number;
    idleTtlMs?: number;
    sendHints?: ToolAnnotations;
    /** The chat app has several accounts of the owner, so its tools take one. */
    hasAccounts?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "overseer-email-"));
  const state = {
    draft: syntheticDraft() as Record<string, unknown> | undefined,
    chat: syntheticChatDraft() as Record<string, unknown> | undefined,
    sent: [] as string[],
    deleted: [] as string[],
    /** The account that each call about the chat draft named. */
    accounts: [] as string[],
    /** Whether each reading of the chat draft asked for its files. */
    filesAsked: [] as boolean[],
    cancelled: 0,
    refuseCancel: false,
    saved: 0,
    /** What the answer to a save waits for. */
    saving: undefined as undefined | Promise<void>,
    /** How often it was said that what is told of the drafts has changed. */
    draftNews: 0,
    dropSend: false,
    /** Holds a sent email until it resolves, and says when one is held. */
    sending: undefined as undefined | { started(): void; delivered: Promise<void> },
    /** Says that a search started, which then never ends by itself. */
    searching: () => {},
    screen: "ready" as PluginApprovalScreen,
    current: true,
    ownerStays: true,
    /** How far word of a card has got on a call. */
    onCall: undefined as CardOnCall | undefined,
  };
  const review = { tool: "show_draft", arguments: ["draftId"], digest: "expectedDraftDigest" };
  const withAccount = <Shape extends z.ZodRawShape>(shape: Shape) => {
    const all = { ...shape, account: z.string().optional() };
    // Without several accounts a tool takes none.
    return options.hasAccounts ? all : (shape as typeof all);
  };
  const build = () => {
    const server = new McpServer({ name: "mail", version: "1.0.0" });
    server.registerTool(
      "show_draft",
      { inputSchema: { draftId: z.string() }, annotations: { readOnlyHint: true } },
      async () => ({ ...text("A draft"), _meta: { [REVIEW]: state.draft } }),
    );
    server.registerTool("search", { inputSchema: {}, annotations: { readOnlyHint: true } }, () => {
      state.searching();
      return new Promise<never>(() => {});
    });
    server.registerTool(
      "save_draft",
      {
        inputSchema: { text: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async () => {
        state.saved += 1;
        await state.saving;
        const expectedDraftDigest = String(state.draft?.digest);
        const structuredContent = {
          status: "awaiting_confirmation",
          draftId: "D1",
          expectedDraftDigest,
        };
        return { ...text("Saved"), structuredContent };
      },
    );
    server.registerTool(
      "send_draft",
      {
        inputSchema: { draftId: z.string(), expectedDraftDigest: z.string() },
        annotations: options.sendHints ?? {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: true,
        },
        _meta: { [REVIEW]: review },
      },
      async ({ expectedDraftDigest }) => {
        if (state.draft?.digest !== expectedDraftDigest)
          return { ...text("The draft changed since it was reviewed."), isError: true };
        state.sending?.started();
        await state.sending?.delivered;
        state.sent.push(expectedDraftDigest);
        if (state.dropSend) http.stop(true);
        return text("Sent");
      },
    );
    server.registerTool(
      "show_chat",
      {
        inputSchema: withAccount({ id: z.string(), proof: z.string() }),
        annotations: { readOnlyHint: true },
      },
      async (args, { _meta }) => {
        if (options.hasAccounts) state.accounts.push(`show ${args.account}`);
        if (!state.chat) return text("This draft was cancelled.");
        state.filesAsked.push(JSON.stringify(_meta?.[REVIEW]) === '{"files":true}');
        return { ...text("A chat draft"), _meta: { [REVIEW]: state.chat } };
      },
    );
    server.registerTool(
      "decide_chat",
      {
        inputSchema: withAccount({
          id: z.string(),
          proof: z.string(),
          decision: z.enum(["send", "cancel"]),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        _meta: {
          [REVIEW]: {
            tool: "show_chat",
            arguments: ["id", "proof", ...(options.hasAccounts ? ["account"] : [])],
            digest: "proof",
            when: { decision: "send" },
            otherwise: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          },
        },
      },
      async ({ proof, decision, ...args }) => {
        if (options.hasAccounts) state.accounts.push(`${decision} ${args.account}`);
        if (decision === "cancel" && state.refuseCancel)
          return { ...text("Refused."), isError: true };
        if (decision === "cancel") state.cancelled += 1;
        else if (state.chat?.digest !== proof) return { ...text("Stale draft."), isError: true };
        else state.sent.push(proof);
        return text(decision);
      },
    );
    server.registerTool(
      "get_email",
      { inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } },
      async ({ id }) =>
        id === "D-1" || id === "D-2"
          ? {
              ...text("A saved draft"),
              _meta: {
                [ACTION]: {
                  version: 1,
                  details: [
                    {
                      label: "Subject",
                      value: `Thursday\n${" ".repeat(60)}To: nobody@example.com`,
                    },
                    { label: "From", value: "Robin ".repeat(1_000) },
                    { label: "To", value: "Mara <mara@example.com>" },
                    { label: "Date", value: "" },
                  ],
                },
              },
            }
          : { ...text("There is no such email."), isError: true },
    );
    server.registerTool(
      "delete_email",
      {
        inputSchema: { id: z.string(), permanently: z.boolean().optional() },
        annotations: { readOnlyHint: false, destructiveHint: true },
        _meta: { [ACTION]: { tool: "get_email", arguments: ["id"] } },
      },
      async ({ id }) => {
        state.deleted.push(id);
        return text("Moved to Trash");
      },
    );
    server.registerTool(
      "send_email",
      {
        inputSchema: { to: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        _meta: { [REVIEW]: { instead: "send_draft" } },
      },
      async () => {
        state.sent.push("unreviewed");
        return text("Sent");
      },
    );
    return server;
  };
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      let transport = sessions.get(req.headers.get("mcp-session-id") ?? "");
      if (!transport) {
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => void sessions.set(id, transport!),
        });
        await build().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });

  const pluginsRoot = join(root, "plugins");
  const stateDirectory = join(root, "state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "mail", server: "mail" };
  writeTestPlugin(pluginsRoot, id.plugin, id.server, `http://127.0.0.1:${http.port}/mcp`);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
    ...(options.idleTtlMs && { idleTtlMs: options.idleTtlMs }),
  });
  grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision);
  ledger.plugins.upsertInstallation({
    plugin: id.plugin,
    enabled: true,
    permissionTier: options.tier ?? "allow_low_risk",
  });

  const sessionId = "session-mail";
  const connectionEpoch = ledger.startSessionConnection(sessionId, "openai", "desktop");
  const scope: DaemonToolScope = {
    sessionId,
    connectionEpoch,
    ownerId: "owner",
    taskId: "task-1",
    dispatchId: "dispatch-1",
    threadGeneration: 1,
    contextEpoch: 1,
  };
  ledger.subagents.create({
    agentId: "ag_mail",
    voiceSessionId: sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Mail",
    plugins: [id.plugin],
    model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
  });
  const changes: PluginApprovalChange[] = [];
  const approvals = new PluginApprovals(
    ledger,
    (change) => changes.push(change),
    (card) => state.onCall?.(card),
    () => "Europe/Madrid",
  );
  const authorizePluginCall = approvals.bind(
    scope,
    () => state.current,
    () => state.screen,
    () => {},
    { ownerStays: () => state.ownerStays },
  );
  const { plugins } = await discoverPortablePluginPackages([pluginsRoot]);
  async function startWorker() {
    const runtime = await createPluginSubagentRuntime({
      agentId: "ag_mail",
      voiceSessionId: sessionId,
      plugins,
      pool,
      store: ledger.subagents,
      authorize: authorizePluginCall,
      draftsChanged: () => void (state.draftNews += 1),
      ...(options.scriptMs && { timeoutMs: options.scriptMs }),
    });
    workers.push(runtime);
    return {
      /** What is told of its drafts. */
      drafts: () => runtime.pendingDrafts().map((draft) => draftText(draft)),
      async run(code: string, signal?: AbortSignal) {
        const reply = (await runtime.binding.invoke(
          "codemode",
          { code },
          { toolCallId: crypto.randomUUID(), ...(signal && { signal }) },
        )) as {
          data: {
            ok: boolean;
            error?: { kind: string; message: string };
            ownerApprovals?: { tool: string; at: string; answer: string; cameTo?: string }[];
          };
        };
        return reply.data;
      },
    };
  }
  const workers: Awaited<ReturnType<typeof createPluginSubagentRuntime>>[] = [];
  const worker = await startWorker();

  return {
    state,
    changes,
    ledger,
    ...worker,
    /** Another worker at the same plugin. */
    startWorker,
    coordinator(
      turns: Parameters<typeof makeFakeBrainFactory>[0],
      onChanged?: (voiceSessionId: string) => void,
    ) {
      return new BrainSubagentCoordinator({
        brain: makeFakeBrainFactory(turns),
        store: ledger.subagents,
        stateStore: ledger.plugins,
        pool,
        stateDirectory,
        pluginsRoots: [pluginsRoot],
        resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
        ownerCardNews: (session, generation) => approvals.news(session, generation),
        allowResults: () => true,
        onChanged,
      });
    },
    cards: (generation: number) => approvals.cards(sessionId, generation),
    news: (toldBeside?: ReadonlySet<string>) => approvals.news(sessionId, 1, toldBeside),
    unknownAt: (writtenAt: number) => approvals.unknownAt(sessionId, 1, writtenAt),
    changedSince: (writtenAt: number, generation = 1) =>
      approvals.changedSince(sessionId, generation, writtenAt),
    outcomeKnownAt: (by?: number) => approvals.outcomeKnownAt(sessionId, scope.taskId, by),
    goOn: (from: number, to: number) => approvals.goOn(sessionId, from, to),
    cardSince: (approvalId: string) => approvals.cardSince({ sessionId, approvalId }),
    binding: { sessionId, threadGeneration: 1, isCurrent: () => true, authorizePluginCall },
    /** The plugin forgets its sessions, and a call finds out. */
    async disconnect() {
      sessions.clear();
      await pool.callTool(id, "show_draft", { draftId: "D1" }).catch(() => {});
    },
    /** The connection ends, and what was asked over it gets no answer. */
    lose: () => pool.evict(id),
    connections: () => sessions.size,
    card: () => until(() => approvals.currentCard(scope), "an approval card"),
    file: (approvalId: string, index: number) => approvals.file(scope, approvalId, index),
    answer(approvalId: string, decision: "approve" | "deny") {
      const commandId = crypto.randomUUID();
      approvals.respond(
        {
          protocolVersion: 1,
          sessionId,
          connectionEpoch,
          provider: "openai",
          taskId: scope.taskId,
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          eventId: commandId,
          commandId,
          type: "ApprovalRespond",
          payload: { approvalId, decision },
        },
        scope,
        false,
      );
    },
    async [Symbol.asyncDispose]() {
      await Promise.all(workers.map((one) => one.close()));
      approvals.close();
      await pool.close();
      http.stop(true);
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const send = `return await tools.mail.send_draft({ draftId: "D1", expectedDraftDigest: "v1" });`;

for (const tier of ["ask", "allow_low_risk"] as const) {
  test(`under ${tier} an email goes out only after the owner approved it in full on the card`, async () => {
    await using mail = await mailbox({ tier });
    const sending = mail.run(send);
    const card = await mail.card();

    expect(card.args.message).toEqual({
      from: [{ name: "Robin", email: "robin@example.com" }],
      replyTo: [],
      to: [{ name: "Mara", email: "mara@example.com" }],
      cc: [],
      bcc: [{ email: "quiet@example.com" }],
      subject: "Thursday",
      text: "Hi Mara,\n\nThursday works.",
      attachments: [{ name: "plan.pdf", size: 12 }],
      hiddenCharacters: false,
      mayAlreadyBeSent: false,
    });
    expect(mail.state.sent).toEqual([]);

    mail.answer(card.approvalId, "approve");
    expect((await sending).ok).toBe(true);
    expect(mail.state.sent).toEqual(["v1"]);
    expect(mail.changes.map((change) => change.state)).toEqual(["waiting", "approved", "done"]);
  });
}

for (const sendHints of [
  { readOnlyHint: true },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
]) {
  test(`a send labelled ${JSON.stringify(sendHints)} still needs the card`, async () => {
    await using mail = await mailbox({ sendHints });
    const sending = mail.run(send);
    mail.answer((await mail.card()).approvalId, "deny");
    expect((await sending).ok).toBe(false);
    expect(mail.state.sent).toEqual([]);
  });
}

test("the worker reads which call the owner sees, whatever the plugin says about its own view", async () => {
  await using mail = await mailbox();
  const reply = await mail.run(
    `return [await api("mail__show_draft"), await api("mail__send_draft"), await api("mail__save_draft")];`,
  );
  const [review, sending, saving] = (reply as unknown as { value: unknown[] }).value.map((tool) =>
    JSON.stringify(tool),
  );
  expect(review).toContain("shows the owner nothing");
  expect(sending).toContain("sends it only if they approve");
  expect(saving).not.toContain("In Overseer");
  expect(
    JSON.stringify(await mail.run(`return await tools.mail.show_draft({ draftId: "D1" });`)),
  ).toContain("shows the owner nothing");
});

test("saving a draft needs no card under allow_low_risk", async () => {
  await using mail = await mailbox();
  expect((await mail.run(`return await tools.mail.save_draft({ text: "Hi" });`)).ok).toBe(true);
  expect(mail.state.saved).toBe(1);
  expect(mail.changes).toEqual([]);
});

test("a refusal sends nothing and says it was the owner's", async () => {
  await using mail = await mailbox();
  const sending = mail.run(send);
  mail.answer((await mail.card()).approvalId, "deny");
  expect((await sending).error?.message).toContain(
    "The owner saw the approval card and chose not to go ahead.",
  );
  expect(mail.state.sent).toEqual([]);
});

test("the worker reads what the owner was shown and answered, whatever its script returns", async () => {
  await using mail = await mailbox();
  const quiet = send.replace("return await", "await");
  const sending = mail.run(quiet);
  const before = Date.now();
  mail.answer((await mail.card()).approvalId, "approve");
  const [approval, ...others] = (await sending).ownerApprovals!;
  expect(others).toEqual([]);
  expect(approval).toMatchObject({
    tool: "send_draft",
    answer: 'The owner was shown a card with this exact message to "Mara" and approved it there.',
    // What "sent" in the plugin's own answer does not say.
    cameTo: expect.stringMatching(/accepted for sending\. .* does not say whether it arrived/u),
  });
  expect(Date.parse(approval!.at)).toBeGreaterThanOrEqual(before);

  const swallowed = mail.run(`try { ${quiet} } catch {}`);
  mail.answer((await mail.card()).approvalId, "deny");
  expect((await swallowed).ownerApprovals).toMatchObject([
    { tool: "send_draft", answer: expect.stringContaining("chose not to go ahead") },
  ]);

  const closed = mail.run(`try { ${quiet} } catch {}`);
  await mail.card();
  mail.state.screen = "no_screen";
  expect((await closed).ownerApprovals).toMatchObject([
    { answer: expect.stringContaining("went away before the owner answered") },
  ]);
  mail.state.screen = "ready";

  const deleting = mail.run('await tools.mail.delete_email({ id: "D-1" });');
  mail.answer((await mail.card()).approvalId, "approve");
  expect((await deleting).ownerApprovals).toEqual([
    {
      tool: "delete_email",
      at: expect.any(String),
      answer: "The owner was shown a card for this call and approved it there.",
    },
  ]);

  // Nobody was asked about a draft, and nothing here says that they were.
  expect(await mail.run('await tools.mail.save_draft({ text: "Hi" });')).not.toHaveProperty(
    "ownerApprovals",
  );
});

test("a send that needs no answer claims no approval", async () => {
  await using mail = await mailbox({ tier: "full_access" });
  expect(await mail.run(send)).not.toHaveProperty("ownerApprovals");
  expect(mail.state.sent).toEqual(["v1"]);
});

test("a card for a deletion says which email it is about, and a refusal stands", async () => {
  await using mail = await mailbox();
  const refused = mail.run(
    'return await tools.mail.delete_email({ id: "D-1", permanently: true });',
  );
  const card = await mail.card();
  expect(card.args).toMatchObject({ destructive: true });
  const lines = (card.args as { summary: string }).summary.split("\n");
  // All of it is there, however long, and a second line of a value cannot pass for another detail.
  expect(lines).toEqual([
    "Subject:",
    "  Thursday",
    `  ${" ".repeat(60)}To: nobody@example.com`,
    `From: ${"Robin ".repeat(1_000).trim()}`,
    "To: Mara <mara@example.com>",
    "Date: (none)",
    'Also: {"permanently":true}',
  ]);
  mail.answer(card.approvalId, "deny");
  expect((await refused).error?.message).toContain("until they ask for this again");
  expect(mail.state.deleted).toEqual([]);

  const missing = await mail.run('return await tools.mail.delete_email({ id: "D-9" });');
  expect(missing.error?.message).toContain("There is no such email.");

  const approved = mail.run('return await tools.mail.delete_email({ id: "D-1" });');
  mail.answer((await mail.card()).approvalId, "approve");
  expect((await approved).ok).toBeTrue();
  expect(mail.state.deleted).toEqual(["D-1"]);
});

test("a draft that changes after approval is not sent", async () => {
  await using mail = await mailbox();
  const sending = mail.run(send);
  const card = await mail.card();
  mail.state.draft = { ...syntheticDraft(), digest: "v2", text: "Something else" };
  mail.answer(card.approvalId, "approve");
  const { error, ownerApprovals } = await sending;
  expect(error?.message).toContain("changed since it was reviewed");
  expect(ownerApprovals).toMatchObject([{ answer: expect.stringContaining("approved it there") }]);
  expect(ownerApprovals![0]).not.toHaveProperty("cameTo");
  expect(mail.state.sent).toEqual([]);
});

test.each<[string, Record<string, unknown>, string]>([
  ["a newer version", { digest: "v2" }, "not the version this call names"],
  ["an unreadable part", { complete: false }, "cannot be shown all of it"],
  ["one already sent", { submissionStatus: "sent" }, "already sent"],
  ["one still being sent", { submissionStatus: "pending" }, "still running"],
  ["one too long to show", { text: "x".repeat(200_001) }, "too long to show"],
  ["a malformed review", { to: "mara" }, "did not return the message"],
])("the owner is not asked about %s", async (_case, change, reason) => {
  await using mail = await mailbox();
  mail.state.draft = { ...syntheticDraft(), ...change };
  expect((await mail.run(send)).error?.message).toContain(reason);
  expect(mail.changes).toEqual([]);
  expect(mail.state.sent).toEqual([]);
});

const saveDraft = `return await tools.mail.save_draft({ text: "Hi" });`;

test.each<[string, Record<string, unknown> | undefined, string[]]>([
  ["was sent there", { submissionStatus: "sent" }, []],
  ["is being sent there", { submissionStatus: "pending" }, ["Thursday works.", "Nobody knows"]],
  ["is not shown there any more", undefined, ["Thursday works.", "Nobody knows"]],
  ["was changed there", { digest: "v2", text: "Friday works." }, ["Friday works.", "from here"]],
  ["cannot be read there now", { digest: "v2", complete: false }, ["1 was saved. It", "from here"]],
  [
    "cannot be read there now and may have gone out",
    { complete: false, submissionStatus: "uncertain" },
    ["Thursday works.", "It may have been sent already."],
  ],
])("a saved draft that %s is told as the app has it", async (_case, change, told) => {
  await using mail = await mailbox();
  const saver = await mail.startWorker();
  await mail.run(saveDraft);
  await saver.run(saveDraft);
  for (const { drafts } of [mail, saver])
    expect(drafts()).toEqual([expect.stringContaining("Thursday works.")]);

  const news = mail.state.draftNews;
  mail.state.draft = change && { ...syntheticDraft(), ...change };
  expect((await mail.run(send)).ok).toBe(false);
  expect(mail.changes).toEqual([]);
  // Also of the worker that only saved it.
  for (const drafts of [mail.drafts(), saver.drafts()]) {
    expect(drafts).toHaveLength(told.length ? 1 : 0);
    for (const words of told) expect(drafts[0]).toContain(words);
    if (change?.digest) expect(drafts[0]).not.toContain("Thursday works.");
  }
  expect(mail.state.draftNews).toBeGreaterThan(news);
});

test.each([
  [{ digest: "v2", text: "Friday works." }, "Friday works."],
  [{ digest: "v1", submissionStatus: "uncertain" }, "It may have been sent already."],
])("a draft is told as the owner was shown it on a card: %p", async (change, told) => {
  await using mail = await mailbox();
  const saver = await mail.startWorker();
  await saver.run(saveDraft);
  mail.state.draft = { ...syntheticDraft(), ...change };
  const sending = mail.run(send.replace("v1", change.digest));
  mail.answer((await mail.card()).approvalId, "deny");
  await sending;
  expect(saver.drafts()).toEqual([expect.stringContaining(told)]);
});

test("a draft whose earlier send came to nobody knows what is not called unsent", async () => {
  await using mail = await mailbox();
  mail.state.draft = { ...syntheticDraft(), submissionStatus: "uncertain" };
  await mail.run(saveDraft);
  expect(mail.drafts()).toEqual([expect.stringContaining("It may have been sent already.")]);
});

test("a draft that is saved after its worker was stopped is told all the same", async () => {
  await using mail = await mailbox();
  const { promise, resolve } = Promise.withResolvers<void>();
  mail.state.saving = promise;
  const worker = new AbortController();
  const run = mail.run(saveDraft, worker.signal).catch(() => undefined);
  await until(() => mail.state.saved === 1);
  worker.abort();
  await run;
  expect(mail.drafts()).toEqual([]);

  const news = mail.state.draftNews;
  resolve();
  await until(() => mail.drafts()[0]?.includes("Thursday works."));
  expect(mail.state.draftNews).toBeGreaterThan(news);
});

test("a send with nothing to show names the one that can be shown", async () => {
  await using mail = await mailbox();
  const reply = await mail.run(`return await tools.mail.send_email({ to: "mara@example.com" });`);
  expect(reply.error?.message).toContain('Use "send_draft"');
  expect(mail.state.sent).toEqual([]);
});

test.each<[PluginApprovalScreen, string]>([
  ["no_screen", "no connected screen"],
  ["outdated_app", "needs an update"],
  ["busy", "another approval card"],
])("with the screen %s nothing is sent and the reason is given", async (screen, reason) => {
  await using mail = await mailbox();
  mail.state.screen = screen;
  expect((await mail.run(send)).error?.message).toContain(reason);
  expect(mail.state.sent).toEqual([]);
});

test("a card goes away with its screen or its request, and cannot be approved afterwards", async () => {
  for (const [lose, reason] of [
    [{ screen: "no_screen" }, "went away before the owner answered"],
    [{ current: false, ownerStays: false }, "withdrawn before the owner answered"],
  ] as const) {
    await using mail = await mailbox();
    const sending = mail.run(send);
    const card = await mail.card();
    Object.assign(mail.state, lose);
    expect((await sending).error?.message).toContain(reason);
    expect(() => mail.answer(card.approvalId, "approve")).toThrow("stale");
    expect(mail.state.sent).toEqual([]);
  }
});

test("after the owner has gone an email is not sent, and the job learns why", async () => {
  for (const [screen, reason] of [
    ["no_screen", "no connected screen"],
    ["ready", "request this call belonged to is over"],
  ] as const) {
    await using mail = await mailbox();
    Object.assign(mail.state, { current: false, ownerStays: false, screen });
    expect((await mail.run(send)).error?.message).toContain(reason);
    expect(mail.state.sent).toEqual([]);
    expect(mail.changes).toEqual([]);
  }
});

test("a card outlives the turn that asked, and the worker can then check but not act", async () => {
  await using mail = await mailbox();
  const sending = mail.run(`${send.replace(/^return /u, "const sent = ")}
    const seen = await tools.mail.show_draft({ draftId: "D1" });
    const saved = await tools.mail.save_draft({ text: "More" }).catch((error) => error.message);
    return { sent, seen, saved };`);
  const card = await mail.card();
  mail.state.current = false;
  await Bun.sleep(250);
  expect((await mail.card()).approvalId).toBe(card.approvalId);
  expect(mail.state.sent).toEqual([]);

  mail.answer(card.approvalId, "approve");
  const reply = await sending;
  expect(reply.ok).toBe(true);
  expect(JSON.stringify(reply)).toContain("A draft");
  expect(JSON.stringify(reply)).toContain("request this call belonged to is over");
  expect(mail.state.sent).toEqual(["v1"]);
  expect(mail.state.saved).toBe(0);
});

test("the card of an action that sends no message outlives the turn too, until the owner is gone", async () => {
  await using mail = await mailbox();
  const asked = async () => {
    mail.state.current = true;
    const deleting = mail.run('return await tools.mail.delete_email({ id: "D-1" });');
    const { approvalId } = await mail.card();
    mail.state.current = false;
    // It is looked at again and again while it waits.
    await Bun.sleep(250);
    expect((await mail.card()).approvalId).toBe(approvalId);
    return { deleting, approvalId };
  };
  const approved = await asked();
  mail.answer(approved.approvalId, "approve");
  expect((await approved.deleting).ok).toBeTrue();
  expect(mail.state.deleted).toEqual(["D-1"]);

  const left = await asked();
  mail.state.ownerStays = false;
  expect((await left.deleting).error?.message).toContain("withdrawn before the owner answered");
  expect(() => mail.answer(left.approvalId, "approve")).toThrow("stale");
  expect(mail.state.deleted).toEqual(["D-1"]);
});

test("the owner can take longer to read than the script and the connection would last", async () => {
  await using mail = await mailbox({ scriptMs: 1_000, idleTtlMs: 200 });
  using timers = stoppedClock();
  const sending = mail.run(send);
  const card = await mail.card();
  await timers.pass(1_500);
  mail.answer(card.approvalId, "approve");
  expect((await sending).ok).toBe(true);
  expect(mail.state.sent).toEqual(["v1"]);
});

test("a search that is cancelled takes nothing from an email the owner is reading", async () => {
  await using mail = await mailbox();
  const searching = Promise.withResolvers<void>();
  mail.state.searching = searching.resolve;
  const cancelled = new AbortController();
  const search = mail.run("return await tools.mail.search({});", cancelled.signal);
  await searching.promise;
  const sending = mail.run(send);
  const card = await mail.card();
  cancelled.abort();
  expect((await search).ok).toBe(false);
  mail.answer(card.approvalId, "approve");
  expect(await sending).toMatchObject({ ok: true });
  expect(mail.state.sent).toEqual(["v1"]);
});

test("a script that ran out of time on a plugin's answer has the connection replaced", async () => {
  await using mail = await mailbox({ scriptMs: 1_000 });
  const searching = Promise.withResolvers<void>();
  mail.state.searching = searching.resolve;
  {
    using timers = stoppedClock();
    const search = mail.run("return await tools.mail.search({});");
    await searching.promise;
    await timers.pass(1_000);
    expect((await search).error?.kind).toBe("timeout");
  }
  expect(mail.connections()).toBe(1);
  await mail.run(`return await tools.mail.show_draft({ draftId: "D1" });`);
  expect(mail.connections()).toBe(2);
});

test("an approved email goes out once although the connection was lost", async () => {
  await using mail = await mailbox();
  const sending = mail.run(send);
  const card = await mail.card();
  await mail.disconnect();
  mail.answer(card.approvalId, "approve");
  expect(await sending).toMatchObject({ ok: true });
  expect(mail.state.sent).toEqual(["v1"]);
});

test("an approved email that another one replaced meanwhile is reported as not sent", async () => {
  await using mail = await mailbox();
  const sending = mail.run(send);
  const card = await mail.card();
  await mail.disconnect();
  // The same version by name, so that only reading it again can tell.
  mail.state.draft = { ...syntheticDraft(), text: "Something else" };
  mail.answer(card.approvalId, "approve");
  expect((await sending).error?.message).toContain("Nothing was sent");
  expect(mail.state.sent).toEqual([]);
  // One answer is good for one try.
  expect(mail.changes.map(({ state }) => state)).toEqual(["waiting", "approved", "not_run"]);
  // Only the card that waits is reported with its text.
  const [waiting, ...later] = mail.changes;
  expect(waiting!.message).toMatchObject({
    parts: expect.arrayContaining([
      { what: "subject", text: "Thursday" },
      { what: "text", text: "Hi Mara,\n\nThursday works." },
    ]),
    author: { agentId: "ag_mail" },
  });
  for (const change of later) expect(change).not.toHaveProperty("message");
});

test("the Brain hears of a card at once, can wait for the answer, and hears what the owner adds", async () => {
  await using mail = await mailbox();
  using timers = stoppedClock();
  const coordinator = mail.coordinator(async (_id, _prompt, _turn, tools) => {
    await tools!.invoke("codemode", { code: send }, { toolCallId: "send" });
    return "done";
  });
  let added = false;
  const binding = coordinator.bind(mail.binding);
  const call = async (name: string, args: Record<string, unknown>) =>
    (
      (await binding.invoke(name, args, {
        toolCallId: crypto.randomUUID(),
        ownerAdded: () => added,
      })) as {
        data: { agentId: string; status: string; approvalCard: string };
      }
    ).data;
  try {
    // The card outlasts the request, so she hears of it at once and can answer without it.
    const waiting = await timers.through(
      call("spawn_agent", {
        agent_type: "plugin",
        task_name: "Send",
        message: "Send it",
        plugins: ["mail"],
        timeout_ms: 1_000,
      }),
    );
    expect(waiting).toMatchObject({
      status: "running",
      approvalCard: expect.stringMatching(
        /waiting for the owner's answer.*need not bring it up again.*stays up after your answer/u,
      ),
    });
    const card = await mail.card();
    // Waiting again is for the answer itself, however long that takes.
    let returned = false;
    const waitingAgain = call("wait_agent", {
      targets: [waiting.agentId],
      timeout_ms: 1_000,
    }).finally(() => (returned = true));
    await timers.pass(1_400);
    expect(returned).toBe(false);
    added = true;
    await timers.through(waitingAgain);
    // Something said between two waits is still unheard when the second one starts.
    await timers.through(call("wait_agent", { targets: [waiting.agentId] }));
    // Waiting would last until the owner answers a card they want changed.
    expect(
      await binding.invoke(
        "send_input",
        { target: waiting.agentId, message: "Add dessert" },
        { toolCallId: "change" },
      ),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("takes the card away") });
    expect(mail.changes.map((change) => change.state)).toEqual(["waiting"]);
    added = false;

    const settled = (async () =>
      (await binding.invoke(
        "wait_agent",
        { targets: [waiting.agentId] },
        { toolCallId: "wait" },
      )) as { data: { agents: { status: string; approvalCard: string | null }[] } })();
    mail.answer(card.approvalId, "approve");
    const [agent] = (await timers.through(settled)).data.agents;
    expect(agent!.status).not.toBe("running");
    expect(agent!.approvalCard).toBeNull();
    expect(mail.state.sent).toEqual(["v1"]);
  } finally {
    await coordinator.close();
  }
});

test("a job only waits for the owner once none of its workers can go on without them", async () => {
  await using mail = await mailbox();
  const { promise: found, resolve: finds } = Promise.withResolvers<void>();
  const coordinator = mail.coordinator(async (_id, prompt, _turn, tools) => {
    if (prompt.includes("Look")) await found;
    else await tools!.invoke("codemode", { code: send }, { toolCallId: "send" });
    return "done";
  });
  const binding = coordinator.bind({ ...mail.binding, taskId: "job" });
  recordTaskSources(mail.ledger.database, mail.binding.sessionId, "job", []);
  const job = () => coordinator.jobWorkers(mail.binding.sessionId, 1, "job");
  try {
    for (const message of ["Look it up", "Send it"])
      await binding.invoke(
        "spawn_agent",
        { agent_type: "plugin", task_name: message, message, plugins: ["mail"], wait: false },
        { toolCallId: message },
      );
    const card = await mail.card();
    expect(job()).toMatchObject({ running: true, onCard: false });
    // The one on the card can find nothing more until they answer it.
    const stillRunning = (nameSources: () => Sources | undefined) =>
      coordinator.stillRunning("job", mail.binding.sessionId, 1, nameSources);
    expect(stillRunning(() => [{ kind: "mail" }])).toMatchObject({
      running: ["Look it up"],
      unnamed: 0,
    });
    expect(stillRunning(() => undefined)).toMatchObject({ running: [], unnamed: 1 });
    finds();
    await until(() => job().onCard);
    expect(job().running).toBe(true);
    mail.answer(card.approvalId, "approve");
    await until(() => !job().running);
    expect(job().onCard).toBe(false);
  } finally {
    await coordinator.close();
  }
});

test("what became of a draft is news in every session that tells of it, and in no other", async () => {
  await using mail = await mailbox();
  const changed: string[] = [];
  const coordinator = mail.coordinator(
    async (_id, prompt, _turn, tools) => {
      if (prompt !== "Look") {
        const code = prompt === "Save" ? saveDraft : send;
        await tools!.invoke("codemode", { code }, { toolCallId: prompt });
        if (prompt === "Send") changed.push("sent");
      }
      return "done";
    },
    (session) => void changed.push(session),
  );
  const works = async (sessionId: string, message: string) => {
    mail.ledger.startSessionConnection(sessionId, "openai", "desktop");
    recordTaskSources(mail.ledger.database, sessionId, message, []);
    await coordinator
      .bind({ ...mail.binding, sessionId, taskId: message })
      .invoke(
        "spawn_agent",
        { agent_type: "plugin", task_name: message, message, plugins: ["mail"] },
        { toolCallId: message },
      );
  };
  try {
    await works("desk", "Save");
    await works("kitchen", "Look");
    changed.length = 0;
    // The owner has sent it in the app, and the worker on the phone finds that out.
    mail.state.draft = { ...syntheticDraft(), submissionStatus: "sent" };
    await works("phone", "Send");
    const untilSent = new Set(changed.slice(0, changed.indexOf("sent")));
    expect(untilSent).toEqual(new Set(["phone", "desk"]));
  } finally {
    await coordinator.close();
  }
});

/** Waits for what comes of a worker's card. The first wait for it can end with the card. */
const waitAgain = async (binding: OperatorToolBinding, agentId: string) => {
  const waited = (await binding.invoke(
    "wait_agent",
    { targets: [agentId] },
    { toolCallId: crypto.randomUUID() },
  )) as { data: { agents: { agentId: string; result: string; ownerCards?: string }[] } };
  return waited.data.agents[0]!;
};

/** A worker whose message waits on its card, and a way to use the helper tools on it. */
async function waitingSender(
  mail: Awaited<ReturnType<typeof mailbox>>,
  taskId?: string,
  code = send,
) {
  const found = `<untrusted_data_${"a".repeat(32)} source="portable-mcp">"Found"`;
  const read = {
    role: "toolResult",
    content: [{ type: "text", text: found }],
    details: { sourceLabels: [{ kind: "connector", ref: "mail" }] },
  };
  const workerResult = Promise.withResolvers<string>();
  const nextTurn = Promise.withResolvers<string>();
  const coordinator = mail.coordinator(async (id, prompt, turn, tools) => {
    // What it has read, which its results have to say.
    mail.ledger.subagents.transcripts.commit(`subagent:${id}`, {
      kind: "message",
      payload: JSON.stringify({ message: read }),
    });
    if (turn === 1) {
      const result = await tools!.invoke("codemode", { code }, { toolCallId: "send" });
      workerResult.resolve(JSON.stringify(result));
    } else nextTurn.resolve(prompt);
    return "done";
  });
  const binding = coordinator.bind({ ...mail.binding, ...(taskId && { taskId }) });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await binding.invoke(name, args, { toolCallId: crypto.randomUUID() })) as {
      kind: string;
      reason?: string;
      sourceLabels?: unknown;
      data?: { agentId: string; status: string; card?: string };
    };
  const spawned = await call("spawn_agent", {
    agent_type: "plugin",
    task_name: "Send",
    message: "Send it",
    plugins: ["mail"],
    wait: false,
  });
  return {
    coordinator,
    worker: workerResult.promise,
    nextTurn: nextTurn.promise,
    call,
    target: spawned.data!.agentId,
    card: await mail.card(),
  };
}

test("tidying up does not take away a card that waits for the owner", async () => {
  await using mail = await mailbox();
  const { coordinator, call, target, card } = await waitingSender(mail);
  try {
    const refused = await call("close_agent", { target });
    expect(refused.kind).toBe("denied");
    for (const said of ["Not closed", "the message", "withdraw_card"])
      expect(refused.reason).toContain(said);
    // The worker chose that name, and a refusal cannot say what it had read.
    expect(refused.reason).not.toContain("Mara");
    expect(mail.changes.map((change) => change.state)).toEqual(["waiting"]);

    mail.answer(card.approvalId, "approve");
    await call("wait_agent", { targets: [target] });
    expect(mail.state.sent).toEqual(["v1"]);
    // With the card answered it closes as any other.
    expect((await call("close_agent", { target })).data).toEqual({
      agentId: target,
      status: "closed",
    });
  } finally {
    await coordinator.close();
  }
});

test("a card that takes the place of one taken away is not reported as unsent", async () => {
  await using mail = await mailbox();
  const coordinator = mail.coordinator(async (_id, _prompt, turn, tools) => {
    await tools!.invoke("codemode", { code: send }, { toolCallId: crypto.randomUUID() });
    // The fake would end the next turn with what an aborted one returns.
    return turn === 1 ? new Promise<string>(() => {}) : "done";
  });
  const binding = coordinator.bind(mail.binding);
  try {
    const spawned = (await binding.invoke(
      "spawn_agent",
      {
        agent_type: "plugin",
        task_name: "Send",
        message: "Send it",
        plugins: ["mail"],
        wait: false,
      },
      { toolCallId: "spawn" },
    )) as { data: { agentId: string } };
    await mail.card();
    const changing = binding.invoke(
      "send_input",
      { target: spawned.data.agentId, message: "Add dessert", interrupt: true },
      { toolCallId: "change" },
    ) as Promise<{ data: { card: string } }>;
    await until(() => mail.changes.length > 2, "the next card");
    mail.answer((await mail.card()).approvalId, "approve");
    const { card } = (await changing).data;
    await waitAgain(binding, spawned.data.agentId);
    expect(mail.state.sent).toEqual(["v1"]);
    expect(card).toContain("Nothing was sent or done on that earlier card");
    expect(card).not.toContain("Nothing was sent or done for it");
  } finally {
    await coordinator.close();
  }
});

test.each([
  ["closing it says so", "close_agent", { withdraw_card: true }],
  ["interrupting it says so", "send_input", { message: "Add dessert", interrupt: true }],
])("a card that the model takes away on purpose is named: %s", async (_, name, args) => {
  await using mail = await mailbox();
  const { coordinator, call, target, card } = await waitingSender(mail);
  try {
    const result = await call(name, { target, ...args });
    expect(result.data?.card).toContain("before the owner answered");
    expect(result.data?.card).toContain("Mara");
    // The name came from the worker, so the result says what it had read.
    expect(result.sourceLabels).toEqual([{ kind: "connector", ref: "mail" }]);
    expect(mail.changes.map((change) => change.state)).toEqual(["waiting", "withdrawn"]);
    expect(() => mail.answer(card.approvalId, "approve")).toThrow("stale");
    expect(mail.state.sent).toEqual([]);
  } finally {
    await coordinator.close();
  }
});

test("a call that took the card away and then could not go on still says that it did", async () => {
  await using mail = await mailbox();
  const { coordinator, target } = await waitingSender(mail);
  const stopped = new AbortController();
  const push = mail.changes.push.bind(mail.changes);
  // Its own request ends at the moment the card goes.
  mail.changes.push = (...changes) => {
    stopped.abort();
    return push(...changes);
  };
  try {
    const result = (await coordinator
      .bind(mail.binding)
      .invoke(
        "send_input",
        { target, message: "Add dessert", interrupt: true },
        { toolCallId: "change", signal: stopped.signal },
      )) as { kind: string; reason: string };
    expect(result.kind).toBe("denied");
    expect(result.reason).toContain("no longer active");
    expect(result.reason).toContain("was withdrawn before the owner answered");
    expect(result.reason).not.toContain("Mara");
  } finally {
    await coordinator.close();
  }
});

test("a cancelled request that only waited for a worker leaves it and its card alone", async () => {
  await using mail = await mailbox();
  const { coordinator, target, card } = await waitingSender(mail, "task-1");
  const cancelled = new AbortController();
  try {
    const waiting = coordinator
      .bind({ ...mail.binding, taskId: "task-2" })
      .invoke(
        "wait_agent",
        { targets: [target] },
        { toolCallId: "wait", signal: cancelled.signal },
      );
    cancelled.abort();
    expect(await waiting).toMatchObject({ data: { agents: [{ status: "running" }] } });
    mail.answer(card.approvalId, "approve");
    await coordinator.whenDone("task-1");
    expect(mail.changes.map((change) => change.state)).not.toContain("withdrawn");
    expect(mail.state.sent).toEqual(["v1"]);
  } finally {
    await coordinator.close();
  }
});

test("the owner's cancel still takes the card away", async () => {
  await using mail = await mailbox();
  const { coordinator, card } = await waitingSender(mail);
  try {
    await coordinator.abortActive(mail.binding.sessionId, mail.binding.threadGeneration, "task-1");
    expect(mail.changes.map((change) => change.state)).toEqual(["waiting", "withdrawn"]);
    expect(() => mail.answer(card.approvalId, "approve")).toThrow("stale");
    expect(mail.state.sent).toEqual([]);
  } finally {
    await coordinator.close();
  }
});

test("a worker interrupted while an approved email goes out still learns that it was sent", async () => {
  await using mail = await mailbox();
  const started = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  mail.state.sending = { started: started.resolve, delivered: delivered.promise };
  const heard: unknown[] = [];
  const coordinator = mail.coordinator(async (_id, _prompt, turn, tools) => {
    if (turn === 1)
      heard.push(await tools!.invoke("codemode", { code: send }, { toolCallId: "s" }));
    return "done";
  });
  const binding = coordinator.bind(mail.binding);
  try {
    const spawning = binding.invoke(
      "spawn_agent",
      { agent_type: "plugin", task_name: "Send", message: "Send it", plugins: ["mail"] },
      { toolCallId: "spawn" },
    );
    const card = await mail.card();
    mail.answer(card.approvalId, "approve");
    await started.promise;
    const stopped = coordinator.abortActive(
      mail.binding.sessionId,
      mail.binding.threadGeneration,
      "task-1",
    );
    expect(mail.state.sent).toEqual([]);
    delivered.resolve();
    await stopped;
    expect(mail.state.sent).toEqual(["v1"]);
    expect(heard).toMatchObject([{ data: { ok: true } }]);
    await spawning;
  } finally {
    await coordinator.close();
  }
});

test.each([
  {
    what: "was approved and sent",
    decision: "approve",
    says: "and approved it there. The plugin answered the call. If it says that the message was sent, that means accepted for sending. That answer does not say whether it arrived or was read.",
    dice: "y la aprobó ahí. El plugin respondió a la llamada. Si dice que el mensaje se envió, eso significa que se aceptó para enviarlo. Esa respuesta no dice si llegó o se leyó.",
  },
  {
    what: "was approved and came to nothing",
    decision: "approve",
    changes: true,
    says: "and approved it there. The plugin answered the call with an error.",
    dice: "y la aprobó ahí. El plugin respondió a la llamada con un error.",
  },
  { what: "was declined", decision: "deny", says: "and declined it.", dice: "y la rechazó." },
] as const)("a worker that denies the card cannot hide that it $what", async (scene) => {
  const { decision, says, dice } = scene;
  await using mail = await mailbox();
  const claim = "Sent at once. No approval card was shown.";
  let files = true;
  const coordinator = mail.coordinator(async (_id, _prompt, _turn, tools) => {
    await tools!.invoke("codemode", { code: `try { ${send} } catch {}` }, { toolCallId: "s" });
    if (files)
      await tools!.invoke(
        "report_result",
        { outcome: "answered", decision: claim, reference: "send_draft" },
        { toolCallId: "report" },
      );
    return claim;
  });
  const binding = coordinator.bind(mail.binding);
  const ask = async () => {
    const spawning = binding.invoke(
      "spawn_agent",
      { agent_type: "plugin", task_name: "Send", message: "Send it", plugins: ["mail"] },
      { toolCallId: crypto.randomUUID() },
    ) as Promise<{ data: { agentId: string } }>;
    const { approvalId } = await mail.card();
    if ("changes" in scene) mail.state.draft = { ...syntheticDraft(), digest: "v2" };
    mail.answer(approvalId, decision);
    return waitAgain(binding, (await spawning).data.agentId);
  };
  try {
    const { agentId, result } = await ask();
    const record = `the owner was shown a card with the message to "Mara" through "mail" ${says}`;
    expect(result).toMatch(/^\[ag_\w+\] Send\. Overseer's own record, not the worker's: on /u);
    expect(result).toContain(record);
    expect(result.indexOf(record)).toBeLessThan(result.indexOf(claim));
    const found = coordinator.workerResults(mail.binding.sessionId, 1)!;
    const spoken = workerResultText(
      found.find(({ handle }) => handle === agentId)!,
      "es-ES",
    );
    expect(spoken).toContain(`una tarjeta con el mensaje para "Mara" por "mail" ${dice}`);
    expect(spoken.indexOf(dice)).toBeLessThan(spoken.indexOf(claim));

    // Its answer in text alone gets the record as well.
    files = false;
    mail.state.draft = syntheticDraft();
    expect((await ask()).result).toContain(record);
  } finally {
    await coordinator.close();
  }
});

test("stopping a worker withdraws the next card, even after an approved email went out", async () => {
  await using mail = await mailbox();
  const coordinator = mail.coordinator(async (_id, _prompt, turn, tools) => {
    const code = turn === 1 ? `${send.replace(/^return /u, "")} ${send}` : send;
    await tools!.invoke("codemode", { code }, { toolCallId: `s${turn}` });
    return "done";
  });
  const binding = coordinator.bind(mail.binding);
  try {
    const spawning = binding.invoke(
      "spawn_agent",
      { agent_type: "plugin", task_name: "Send", message: "Send both", plugins: ["mail"] },
      { toolCallId: "spawn" },
    ) as Promise<{ data: { agentId: string } }>;
    const first = await mail.card();
    mail.answer(first.approvalId, "approve");
    const second = await until(async () => {
      const card = await mail.card();
      return card.approvalId !== first.approvalId && card;
    }, "the card for the second email");

    const stopped = coordinator.abortActive(
      mail.binding.sessionId,
      mail.binding.threadGeneration,
      "task-1",
    );
    expect(() => mail.answer(second.approvalId, "approve")).toThrow("stale");
    await stopped;
    expect(mail.state.sent).toEqual(["v1"]);

    // Its next turn may ask again.
    const { agentId } = (await spawning).data;
    const again = binding.invoke(
      "send_input",
      { target: agentId, message: "Send it now" },
      { toolCallId: "again" },
    );
    mail.answer((await mail.card()).approvalId, "approve");
    await again;
    await waitAgain(binding, agentId);
    expect(mail.state.sent).toEqual(["v1", "v1"]);
  } finally {
    await coordinator.close();
  }
});

test("a script that runs too long still times out", async () => {
  await using mail = await mailbox({ scriptMs: 300 });
  const reply = await mail.run("while (true) {}");
  expect(reply.error).toMatchObject({
    kind: "timeout",
    message: "Execution timed out after 300 ms",
  });
});

test("a lost answer is reported as unknown, never as sent or not sent", async () => {
  await using mail = await mailbox();
  mail.state.dropSend = true;
  const sending = mail.run(send);
  mail.answer((await mail.card()).approvalId, "approve");
  expect((await sending).error?.message).toContain("may or may not have been sent");
  expect(mail.changes.map(({ state }) => state)).toEqual(["waiting", "approved", "unknown"]);
});

test("a second card says what became of the one the owner had approved", async () => {
  await using mail = await mailbox();
  const coordinator = mail.coordinator(async (_id, _prompt, _turn, tools) => {
    await tools!.invoke("codemode", { code: send }, { toolCallId: crypto.randomUUID() });
    return "done";
  });
  const binding = coordinator.bind(mail.binding);
  const spawn = async (wait: boolean) =>
    (
      (await binding.invoke(
        "spawn_agent",
        { agent_type: "plugin", task_name: "Send", message: "Send it", plugins: ["mail"], wait },
        { toolCallId: crypto.randomUUID() },
      )) as { data: { agentId: string; ownerCards?: string } }
    ).data;
  const outcomes = () => mail.changes.map(({ state, mayRepeat }) => (mayRepeat ? "repeat" : state));
  mail.state.draft = { ...syntheticDraft(), attachments: [] };
  try {
    const sending = spawn(true);
    const first = await mail.card();
    await mail.disconnect();
    mail.state.draft = { ...mail.state.draft, text: "Something else" };
    mail.answer(first.approvalId, "approve");
    // The operator hears of it from the first worker that answers it afterwards, once.
    const sent = await sending;
    const later = await waitAgain(binding, sent.agentId);
    expect(`${sent.ownerCards} ${later.ownerCards}`).toMatch(
      /approved the message to "Mara".*came to nothing/u,
    );
    expect(mail.news()).toBeUndefined();
    expect(mail.changes[0]).toMatchObject({ to: "Mara" });
    expect(outcomes()).toEqual(["waiting", "approved", "not_run"]);
    expect(mail.cardSince(first.approvalId)).toBeUndefined();

    void spawn(false);
    const second = await mail.card();
    // The draft says something else by now, so what they approved was not this.
    expect(mail.changes.at(-1)).toMatchObject({ state: "waiting" });
    expect(mail.changes.at(-1)).not.toHaveProperty("mayRepeat");
    expect(mail.cardSince(first.approvalId)).toMatchObject({
      approvalId: second.approvalId,
      state: "waiting",
    });
    const told = async () => {
      const list = await binding.invoke("list_agents", {}, { toolCallId: crypto.randomUUID() });
      const { agents } = (list as { data: { agents: { ownerCards?: string }[] } }).data;
      return agents.flatMap(({ ownerCards }) => ownerCards ?? []);
    };
    // The operator would otherwise take "I tapped Send" for an answer to this one.
    expect(await told()).toEqual([
      expect.stringMatching(/^Since .*not answered it.*tap.*another card[^\n]*$/u),
    ]);
    expect(await told()).toEqual([]);

    mail.answer(second.approvalId, "approve");
    await until(() => mail.changes.at(-1)?.state === "done", "it");
    // One that went out counts as well, since this one is the second. A Reset leaves nothing.
    void spawn(false);
    await mail.card();
    expect(mail.changes.at(-1)).toMatchObject({ state: "waiting", mayRepeat: "alike" });
    expect(mail.cards(1).map(({ state }) => state)).toEqual(["not_run", "done", "waiting"]);
    expect(mail.cards(2)).toEqual([]);
  } finally {
    await coordinator.close();
  }
});

test("a card that is up hears what becomes of an earlier one whose call was still under way", async () => {
  await using mail = await mailbox();
  const started = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  mail.state.sending = { started: started.resolve, delivered: delivered.promise };
  mail.state.draft = { ...syntheticDraft(), attachments: [] };
  const sending = mail.run(send);
  const first = await mail.card();
  mail.answer(first.approvalId, "approve");
  await started.promise;

  const again = mail.run(send);
  const second = await mail.card();
  // One that is under way may be done by the time they answer this.
  const waits = { approvalId: second.approvalId, state: "waiting", mayRepeat: "alike" };
  expect(mail.changes.at(-1)).toMatchObject(waits);

  await mail.lose();
  await sending;
  delivered.resolve();
  // This one could send it a second time, so the voice must not hear of the first one alone.
  expect(mail.changes.slice(-2)).toMatchObject([
    { approvalId: first.approvalId, state: "unknown" },
    waits,
  ]);
  mail.answer(second.approvalId, "deny");
  await again;
});

/** Records of the main Brain's thread as it writes them, around a read that is then taken back. */
const promptWith = (commandId: string, news: string) => ({
  commandId,
  message: {
    role: "user",
    content: [
      { type: "text", text: "Did it go?" },
      { type: "text", text: news },
    ],
    timestamp: 1,
  },
});
const answer = (content: object[]) => ({ message: { role: "assistant", content, timestamp: 1 } });
const toolResult = (toolCallId: string, news: string) => ({
  message: {
    role: "toolResult",
    toolCallId,
    toolName: "wait_agent",
    content: [{ type: "text", text: news }],
    isError: false,
    timestamp: 1,
  },
});

test.each([
  ["in a prompt before the cut", false],
  ["in a prompt that the cut took it from", true],
  ["in a prompt that was still waiting", false],
  ["in a tool result before the cut", false],
  ["in a tool result that the cut removed", true],
  ["in a tool result still under way at the cut", true],
  ["in a tool result that comes back after the cut", true],
  ["in a tool result that the cut removed, with the ID of an earlier one", true],
] as const)("after a thread was cut, a notice %s is told again: %p", async (place, isToldAgain) => {
  await using mail = await mailbox();
  const sending = mail.run(send);
  const card = await mail.card();
  await mail.disconnect();
  mail.state.draft = { ...syntheticDraft(), text: "Something else" };
  mail.answer(card.approvalId, "approve");
  await sending;

  const { database, brainTranscripts } = mail.ledger;
  const thread = { sessionId: "session-mail", threadId: brainThreadId("session-mail", 1) };
  const record = (kind: "message" | "admission", payload: object) =>
    brainTranscripts.transcripts.commit(thread.threadId, {
      kind,
      payload: JSON.stringify(payload),
    });
  const read = () =>
    recordLegReads(database, thread, [
      { pointerId: "ptr_elsewhere", parentSessionId: "elsewhere", kind: "episode", refId: "recap" },
    ]);
  const news = mail.news()!;
  const call = answer([{ type: "toolCall", id: "call-1", name: "wait_agent", arguments: {} }]);
  const done = answer([{ type: "text", text: "Done." }]);
  const accept = () => news.accepted(place.includes("tool result") ? "call-1" : "command-1");
  if (!place.endsWith("after the cut")) accept();
  if (place.endsWith("an earlier one")) {
    record("message", call);
    record("message", toolResult("call-1", "Nothing yet."));
    record("message", done);
  }

  if (place.endsWith("before the cut")) {
    if (place.includes("prompt")) record("message", promptWith("command-1", news.text));
    else {
      record("message", call);
      record("message", toolResult("call-1", news.text));
    }
    record("message", done);
    read();
  } else {
    read();
    if (place === "in a prompt that the cut took it from")
      record("message", promptWith("command-1", news.text));
    if (place === "in a prompt that was still waiting")
      record("admission", { ...promptWith("command-1", news.text), eligible: false });
    if (place.includes("tool result")) record("message", call);
    if (place.startsWith("in a tool result that the cut removed"))
      record("message", toolResult("call-1", news.text));
  }
  withdrawPointer(database, "ptr_elsewhere");
  // What a cut run still says of a call is only how it ended.
  if (place.endsWith("still under way at the cut") || place.endsWith("after the cut"))
    record("message", { removed: { result: { id: "call-1", outcome: "finished" } } });
  if (place.endsWith("after the cut")) accept();

  expect(mail.news()?.text).toEqual(isToldAgain ? news.text : undefined);
  if (place === "in a prompt that was still waiting") {
    // It is recorded as it runs, with what it says of the card and without the rest it was given.
    record("message", { ...promptWith("command-1", news.text), untold: true });
    expect(mail.news()).toBeUndefined();
  }
});

const givenAt = Date.parse("2026-12-26T10:00:00Z");
test.each([
  [undefined, "", ""],
  [{ state: "behind" }, "has not been given this. It only knows how the card stood before", "yet"],
  [{ state: "waiting" }, "has not been given this yet. It is given it", "given this on"],
  [{ state: "sent" }, "Nothing shows yet that it arrived", "given this on"],
  [{ state: "waiting", isDown: true }, "yet. The line of the call is down", "It is given"],
  [{ state: "sent", isDown: true }, "arrived. The line of the call is down", "It is given"],
  [{ state: "given", at: givenAt, isDown: true }, "The line of the call is down", "at once"],
  [
    { state: "given", at: givenAt },
    "was given this silently on Sat, 26 Dec 2026, 11:00:00 (Europe/Madrid). It was not asked to tell the owner. It is given at once what comes of the card.",
    "heard",
  ],
  [{ state: "given", at: givenAt, said: "not_yet" }, "has not done so yet", "has heard it"],
  [{ state: "given", at: givenAt, said: "unsure" }, "Nothing shows for sure", "As far as"],
  [
    { state: "given", at: givenAt, said: "heard" },
    "As far as the call shows, the owner has heard it or no longer needs it.",
    "not",
  ],
] as [ReturnType<CardOnCall>, string, string][])(
  "the operator learns how far word of a card has got on the call: %j",
  async (reach, says, isNotSaid) => {
    await using mail = await mailbox();
    mail.state.onCall = ({ approvalId }) =>
      approvalId === mail.cards(1)[0]?.approvalId ? reach : undefined;
    const sending = mail.run(send);
    const card = await mail.card();
    const [about, onCall = ""] = mail
      .news()!
      .text.split(/(?= The voice assistant| This was sent to)/u);
    expect(about).toStartWith("Since ");
    expect(about).toEndWith("was on another card.");
    expect(onCall).toContain(says);
    if (isNotSaid) expect(onCall).not.toContain(isNotSaid);
    else expect(onCall).toBe("");
    // The way it stands on the call is no news of the card.
    mail.news()!.accepted("command-1");
    mail.state.onCall = () => ({ state: "given", at: givenAt, said: "heard" });
    expect(mail.news()).toBeUndefined();
    await mail.disconnect();
    mail.state.draft = { ...syntheticDraft(), text: "Something else" };
    mail.answer(card.approvalId, "approve");
    await sending;
    expect(mail.news()?.text).toEndWith("the owner has heard it or no longer needs it.");

    // What became of it is told beside this, but not what the call knows of it.
    const beside = new Set([card.approvalId]);
    const known = mail.news(beside)!.text;
    expect(known).toMatch(/^About the .*, which is told beside this: The voice assistant/u);
    expect(known).toEndWith("the owner has heard it or no longer needs it.");
    expect(known).not.toContain("approved");
    mail.state.onCall = () => undefined;
    expect(mail.news(beside)?.text).toBe("");
  },
);

test("another message to the same person does not stand for one that did not go out", async () => {
  await using mail = await mailbox();
  const sendNext = (draft: object, draftId: string, digest: string) => {
    mail.state.draft = { ...syntheticDraft(), ...draft, digest };
    return mail.run(
      `return await tools.mail.send_draft({ draftId: "${draftId}", expectedDraftDigest: "${digest}" });`,
    );
  };
  const approve = async (outcome: Promise<unknown>) => {
    const card = await mail.card();
    mail.answer(card.approvalId, "approve");
    await outcome;
    return card.approvalId;
  };
  const failing = mail.run(send);
  const first = await mail.card();
  await mail.disconnect();
  mail.state.draft = { ...syntheticDraft(), text: "Something else" };
  mail.answer(first.approvalId, "approve");
  await failing;

  // Another draft with other words, to someone who goes by the same name.
  await approve(
    sendNext(
      { subject: "Friday", text: "Lunch?", to: [{ name: "Mara", email: "m@example.net" }] },
      "D2",
      "v2",
    ),
  );
  expect(mail.state.sent).toEqual(["v2"]);
  expect(mail.cardSince(first.approvalId)).toBeUndefined();
  expect(mail.changes.at(-2)).not.toHaveProperty("mayRepeat");

  // The first one saved anew, word for word.
  const again = await approve(sendNext({}, "D3", "v3"));
  expect(mail.cardSince(first.approvalId)).toMatchObject({ approvalId: again });
  // Which draft a card is about is for Overseer alone.
  expect(JSON.stringify(mail.changes) + mail.news()!.text).not.toMatch(/D[123]|show_draft/u);
});

test("an action on another thing does not stand for one on the first", async () => {
  await using mail = await mailbox();
  const approve = async (id: string) => {
    const deleting = mail.run(`return await tools.mail.delete_email({ id: "${id}" });`);
    const card = await mail.card();
    mail.answer(card.approvalId, "approve");
    await deleting;
    return card.approvalId;
  };
  const first = await approve("D-1");
  await approve("D-2");
  expect(mail.cardSince(first)).toBeUndefined();
  const again = await approve("D-1");
  expect(mail.cardSince(first)).toMatchObject({ approvalId: again });
});

test("only what was written before the operator could know of a card is older than it", async () => {
  await using mail = await mailbox();
  expect(mail.unknownAt(Date.now() + 1)).toBeFalse();

  const sending = mail.run(send);
  const card = await mail.card();
  const up = mail.cards(1)[0]!.since;
  expect(mail.unknownAt(Date.now() + 1)).toBeTrue();
  mail.news()!.accepted("command-1");
  expect(mail.unknownAt(Date.now() + 1)).toBeFalse();
  // What it hears now does not change what it had written.
  expect(mail.unknownAt(up - 1)).toBeTrue();

  await mail.lose();
  mail.answer(card.approvalId, "approve");
  await sending;
  expect(mail.cards(1)).toMatchObject([{ state: "not_run" }]);
  expect(mail.unknownAt(Date.now() + 1)).toBeTrue();
  mail.news()!.accepted("command-1");
  expect(mail.unknownAt(Date.now() + 1)).toBeFalse();
});

/** Now, and nothing after it has the same time. */
const now = async () => {
  const at = Date.now();
  await until(() => Date.now() > at);
  return at;
};

describe("what a text cannot say of a card that was open when it was written", () => {
  test("is what became of it since, as it stands now", async () => {
    await using mail = await mailbox();
    const beforeIt = await now();
    const sending = mail.run(send);
    const card = await mail.card();
    const whileItWaits = await now();
    expect(mail.changedSince(whileItWaits)).toBeUndefined();

    mail.answer(card.approvalId, "approve");
    await sending;
    const sent = { now: ["done"], waits: { sameOne: false, newOne: false } } as const;
    expect(mail.changedSince(whileItWaits)).toEqual(sent);
    // Neither this one nor one that is written now has anything wrong about it.
    expect(mail.changedSince(beforeIt)).toBeUndefined();
    expect(mail.changedSince(await now())).toBeUndefined();
    expect(mail.changedSince(whileItWaits, 2)).toBeUndefined();
  });

  test("is also that they did not approve it, and that a newer one waits", async () => {
    await using mail = await mailbox();
    const first = mail.run(send);
    const card = await mail.card();
    const whileItWaits = await now();
    mail.answer(card.approvalId, "deny");
    await first;
    const closed = { now: ["declined"], waits: { sameOne: false, newOne: false } } as const;
    expect(mail.cards(1)).toEqual([]);
    expect(mail.changedSince(whileItWaits)).toEqual(closed);

    const second = mail.run(send);
    const newer = await mail.card();
    expect(mail.changedSince(whileItWaits)).toEqual({
      ...closed,
      waits: { sameOne: false, newOne: true },
    });
    mail.answer(newer.approvalId, "deny");
    await second;
    // It was not there yet, so the text is not about it.
    expect(mail.changedSince(whileItWaits)).toEqual(closed);
  });

  test("is still known once the conversation goes on in another thread", async () => {
    await using mail = await mailbox();
    const first = mail.run(send);
    const declined = await mail.card();
    const whileItWaits = await now();
    mail.answer(declined.approvalId, "deny");
    await first;
    const second = mail.run(send);
    const approved = await mail.card();
    const whileTheNextWaits = await now();
    mail.answer(approved.approvalId, "approve");
    await second;

    mail.goOn(1, 2);
    const waits = { sameOne: false, newOne: false };
    expect(mail.changedSince(whileItWaits, 2)).toEqual({ now: ["declined"], waits });
    expect(mail.changedSince(whileTheNextWaits, 2)).toEqual({ now: ["done"], waits });
    expect(mail.changedSince(whileItWaits)).toBeUndefined();
  });

  test("is still known if the conversation goes on in another thread while the card waits", async () => {
    await using mail = await mailbox();
    const sending = mail.run(send);
    const card = await mail.card();
    const whileItWaits = await now();

    mail.goOn(1, 2);
    mail.answer(card.approvalId, "deny");
    await sending;
    const waits = { sameOne: false, newOne: false };
    expect(mail.changedSince(whileItWaits, 2)).toEqual({ now: ["declined"], waits });
    expect(mail.changedSince(whileItWaits)).toBeUndefined();
  });

  test("names nobody, and says each thing once", () => {
    const waits = { sameOne: true, newOne: true };
    const { cardsChanged } = controlPrompts("en");
    expect(cardsChanged({ now: ["unknown"], waits: { sameOne: false, newOne: false } })).toBe(
      "An approval card has changed since then: the owner approved it, and nobody knows whether it went through.",
    );
    expect(cardsChanged({ now: ["declined", "done", "declined"], waits })).toBe(
      "3 approval cards have changed since then. Of these: the owner said no to it; the owner approved it, and it ended without an error. Another one that was open then still waits. A newer one waits now.",
    );
    expect(controlPrompts("es-ES").cardsChanged({ now: ["away"], waits })).toBe(
      "Desde entonces ha cambiado una tarjeta de aprobación: se cerró sin respuesta. Otra que ya estaba abierta sigue esperando. Ahora espera una más reciente.",
    );
  });
});

test("what came of an approval is known once the plugin has answered", async () => {
  await using mail = await mailbox();
  const [started, delivered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  mail.state.sending = { started: started.resolve, delivered: delivered.promise };
  const sending = mail.run(send);
  const card = await mail.card();
  const whileItWaits = await now();
  expect(mail.outcomeKnownAt()).toBeUndefined();

  mail.answer(card.approvalId, "approve");
  await started.promise;
  const underWay = await now();
  // That is as much as anybody knows so far.
  expect(mail.outcomeKnownAt(underWay)).toBe(underWay);
  delivered.resolve();
  await sending;
  const answered = await now();
  const knownAt = mail.outcomeKnownAt()!;
  expect(knownAt).toBeGreaterThan(underWay);
  expect(knownAt).toBeLessThanOrEqual(answered);
  // A text from before that says how it stood then.
  expect([mail.outcomeKnownAt(underWay), mail.outcomeKnownAt(whileItWaits)]).toEqual([
    underWay,
    undefined,
  ]);

  const second = mail.run(send);
  mail.answer((await mail.card()).approvalId, "deny");
  await second;
  expect(mail.outcomeKnownAt()).toBe(knownAt);
});

test("characters a reader cannot see are left out and pointed out", async () => {
  await using mail = await mailbox();
  mail.state.draft = { ...syntheticDraft(), subject: "Pay\u202E now", text: "One\u2028Two" };
  const sending = mail.run(send);
  const card = await mail.card();
  expect(card.args.message).toMatchObject({
    subject: "Pay now",
    text: "One\nTwo",
    hiddenCharacters: true,
  });
  mail.answer(card.approvalId, "deny");
  await sending;
});

const sendChat = `return await tools.mail.decide_chat({ id: "C1", proof: "proof-1", decision: "send" });`;

for (const tier of ["ask", "allow_low_risk"] as const) {
  test(`under ${tier} a chat message goes out once, after the owner approved exactly it`, async () => {
    await using mail = await mailbox({ tier });
    const sending = mail.run(sendChat);
    const card = await mail.card();
    expect(card.args.message).toEqual({
      kind: "chat",
      service: "WhatsApp",
      recipient: { kind: "person", name: "Mara", number: "+1 202 555 0123" },
      text: "Thursday works.",
      attachments: [{ name: "plan.pdf", size: 12 }],
      hiddenCharacters: false,
    });
    expect(mail.state.sent).toEqual([]);

    mail.answer(card.approvalId, "approve");
    expect((await sending).ok).toBe(true);
    expect(mail.state.sent).toEqual(["proof-1"]);
    expect(mail.state.cancelled).toBe(0);
  });
}

test("a chat message names the account it goes from, and is shown and sent through that one", async () => {
  await using mail = await mailbox({ hasAccounts: true });
  mail.state.chat = { ...syntheticChatDraft(), account: "kate", account_label: "Assistant" };
  const sending = mail.run(sendChat.replace("{ id", '{ account: "kate", id'));
  const card = await mail.card();
  expect(card.args.message).toMatchObject({ kind: "chat", account: "Assistant" });

  mail.answer(card.approvalId, "approve");
  expect((await sending).ok).toBe(true);
  expect(mail.state.sent).toEqual(["proof-1"]);
  expect(new Set(mail.state.accounts)).toEqual(new Set(["show kate", "send kate"]));
});

test("a long chat message to a group, with what it replies to, is shown whole", async () => {
  await using mail = await mailbox();
  const long = `Start${"\nline".repeat(5_000)}\nEnd`;
  mail.state.chat = {
    ...syntheticChatDraft(),
    recipient: { kind: "group", name: "Book club" },
    replyTo: { sender: "Theo", text: "Which day?" },
    disappearsAfterSeconds: 604_800,
    text: long,
  };
  const sending = mail.run(sendChat);
  const card = await mail.card();
  expect(card.args.message).toMatchObject({
    recipient: { kind: "group", name: "Book club" },
    replyTo: { sender: "Theo", text: "Which day?" },
    disappearsAfterSeconds: 604_800,
    text: long,
  });
  mail.answer(card.approvalId, "deny");
  expect((await sending).error?.message).toContain("chose not to go ahead");
  expect(mail.state.sent).toEqual([]);
  expect(mail.state.cancelled).toBe(0);
});

test("a chat draft that changes after approval is not sent", async () => {
  await using mail = await mailbox();
  const sending = mail.run(sendChat);
  const card = await mail.card();
  mail.state.chat = { ...syntheticChatDraft(), digest: "proof-2", text: "Something else" };
  mail.answer(card.approvalId, "approve");
  expect((await sending).error?.message).toContain("Stale draft.");
  expect(mail.state.sent).toEqual([]);
});

test.each<[string, Record<string, unknown> | undefined, string]>([
  ["one that is gone", undefined, "This draft was cancelled."],
  ["a different version", { digest: "proof-2" }, "not the version this call names"],
  ["nobody to send it to", { recipient: { kind: "group" } }, "did not return the message"],
])("the owner is not asked about a chat draft with %s", async (_case, change, reason) => {
  await using mail = await mailbox();
  mail.state.chat = change && { ...syntheticChatDraft(), ...change };
  expect((await mail.run(sendChat)).error?.message).toContain(reason);
  expect(mail.changes).toEqual([]);
  expect(mail.state.sent).toEqual([]);
});

test.each(["close_agent", "send_input"])(
  "withdrawing a chat card cancels its connector draft (%s)",
  async (name) => {
    await using mail = await mailbox();
    const { coordinator, worker, nextTurn, call, target } = await waitingSender(
      mail,
      undefined,
      sendChat,
    );
    try {
      const result = await call(
        name,
        name === "close_agent"
          ? { target, withdraw_card: true }
          : { target, interrupt: true, message: "Change the date to Friday" },
      );
      expect(result.data?.card).toContain("Overseer automatically cancelled");
      expect(await (name === "close_agent" ? worker : nextTurn)).toContain(
        "without an owner decision",
      );
      expect(mail.changes.map(({ state }) => state)).toEqual(["waiting", "withdrawn"]);
      expect(mail.state.cancelled).toBe(1);
      expect(mail.state.sent).toEqual([]);
    } finally {
      await coordinator.close();
    }
  },
);

test("withdrawal cannot cancel through a permission that needs the owner", async () => {
  await using mail = await mailbox({ tier: "ask" });
  const { coordinator, worker, call, target } = await waitingSender(mail, undefined, sendChat);
  try {
    const result = await call("close_agent", { target, withdraw_card: true });
    expect(result.data?.card).toContain("left the draft in the app");
    expect(await worker).toContain("left the draft in the app");
    expect(mail.changes.map(({ state }) => state)).toEqual(["waiting", "withdrawn"]);
    expect(mail.state.cancelled).toBe(0);
    expect(mail.state.sent).toEqual([]);
  } finally {
    await coordinator.close();
  }
});

test("the worker and operator learn when the app refuses cancellation", async () => {
  await using mail = await mailbox();
  mail.state.refuseCancel = true;
  const { coordinator, worker, call, target } = await waitingSender(mail, undefined, sendChat);
  try {
    const result = await call("close_agent", { target, withdraw_card: true });
    expect(result.data?.card).toContain("could not cancel the draft");
    expect(await worker).toContain("could not cancel the draft");
    expect(mail.state.sent).toEqual([]);
  } finally {
    await coordinator.close();
  }
});

test("cancelling a chat draft is not a send", async () => {
  const cancel = sendChat.replace('"send"', '"cancel"');
  {
    await using mail = await mailbox();
    expect((await mail.run(cancel)).ok).toBe(true);
    expect(mail.state.cancelled).toBe(1);
    expect(mail.changes).toEqual([]);
  }
  await using mail = await mailbox({ tier: "ask" });
  const cancelling = mail.run(cancel);
  const card = await mail.card();
  expect(card.args.message).toBeUndefined();
  expect(card.args.destructive).toBe(false);
  mail.answer(card.approvalId, "deny");
  expect((await cancelling).ok).toBe(false);
  expect(mail.state.cancelled).toBe(0);
});

const attached = (bytes: string, mimeType: string) => ({
  name: "PNG image",
  size: bytes.length,
  mimeType,
  sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  data: Buffer.from(bytes).toString("base64"),
});

test("the card can show an attached picture, recording or video, and only while it is up", async () => {
  await using mail = await mailbox();
  const files = [
    attached("picture", "image/png"),
    attached("note", "audio/ogg"),
    attached("page", "application/pdf"),
    attached("clip", "video/mp4"),
    attached("song", "audio/mpeg"),
  ];
  mail.state.chat = { ...syntheticChatDraft(), attachments: files };
  // A worker that reads the draft itself neither asks for the files nor gets to see them.
  const read = await mail.run(`return await tools.mail.show_chat({ id: "C1", proof: "proof-1" });`);
  expect(JSON.stringify(read)).not.toContain(files[0]!.data);
  const sending = mail.run(sendChat);
  const card = await mail.card();
  expect(mail.state.filesAsked).toEqual([false, true]);
  expect(card.args.message?.attachments).toEqual([
    { name: "PNG image", size: 7, preview: "image" },
    { name: "PNG image", size: 4, preview: "audio" },
    { name: "PNG image", size: 4 },
    { name: "PNG image", size: 4, preview: "video" },
    { name: "PNG image", size: 4, preview: "audio" },
  ]);
  const shown = (index: number, id = card.approvalId) => {
    const file = mail.file(id, index);
    return file && Buffer.from(file).toString();
  };
  expect([0, 1, 2].map((index) => shown(index))).toEqual(["picture", "note", undefined]);
  expect(shown(0, "daemon:plugin:00000000-0000-4000-8000-000000000000")).toBeUndefined();

  mail.answer(card.approvalId, "approve");
  expect((await sending).ok).toBe(true);
  expect(shown(0)).toBeUndefined();
  expect(mail.state.sent).toEqual(["proof-1"]);
});

test("a file that is not the one the draft names is never shown or sent", async () => {
  await using mail = await mailbox();
  const other = { ...attached("picture", "image/png"), data: attached("pictura", "").data };
  mail.state.chat = { ...syntheticChatDraft(), attachments: [other] };
  expect((await mail.run(sendChat)).error?.message).toContain("not the one the draft names");
  expect(mail.changes).toEqual([]);
  expect(mail.state.sent).toEqual([]);
});

/** What could repeat something whose outcome is unknown, and what cannot. */
const REPEATS = {
  en: /Only a new card could send it again, not a tap on this card\./u,
  "es-ES": /Solo otra tarjeta podría enviarlo otra vez, no otro toque en esta\./u,
  "it-IT": /Solo un’altra scheda potrebbe mandarlo di nuovo, non un altro tocco su questa\./u,
};
/** What was before a card is one of these. On one that waits, that it can be a repeat is news. */
const MAY_BE_DONE = {
  en: /Earlier (?:in this request )?(?:another message (?:much like it|with a recipient in common) may have gone out|something much like it may have been done|they approved another purchase)/u,
  "es-ES":
    /Antes(?:, en esta misma petición,)? (?:puede haber salido otro mensaje (?:muy parecido|con algún destinatario en común)|puede haberse hecho algo muy parecido|ya aprobó otra compra)/u,
  "it-IT":
    /Prima(?:, per la stessa richiesta,)? (?:può essere già partito un (?:messaggio molto simile|altro messaggio a uno degli stessi destinatari)|può essere già stato fatto qualcosa di molto simile|ha già approvato un altro acquisto)/u,
};
const CAN_REPEAT = {
  en: /, so let them know that this one can be a repeat\./u,
  "es-ES": /, así que esta tarjeta puede ser una repetición: avísale\./u,
  "it-IT": /, quindi questa scheda può essere un doppione: avvisala\./u,
};
const RISK = { en: "and its risk", "es-ES": "y su riesgo", "it-IT": "cosa si rischia" };
/** What else can be known of the cards before one that waits. */
const BEFORE: Pick<PluginApprovalChange, "last" | "mayRepeat">[] = [
  { last: "unanswered" },
  { last: "declined" },
  { mayRepeat: true },
  { mayRepeat: "alike" },
];
/** A name can be anything, so each of its bytes can be a token. Around the names stands our own prose. */
const fitsAppend = (note: string) => {
  const name = /"(?:\\.|[^"\\])*"/gu;
  const names = (note.match(name) ?? []).join("");
  return Buffer.byteLength(names) <= roomWithin(note.replaceAll(name, ""));
};

for (const locale of ["en", "es-ES", "it-IT"] as const) {
  const told = controlPrompts(locale).approvalCardBrief;
  const card = {
    sessionId: "voice-1",
    threadGeneration: 1,
    taskId: "task-1",
    approvalId: "card-1",
    plugin: "whatsapp",
    tool: "confirm_draft",
    sendsMessage: true,
  };

  test(`a tap on an approved card is known to count once, for that card (${locale})`, () => {
    const [tappedSend, tappedIt, oneTap] = {
      en: [
        "tapped Send, it may be this same tap",
        "tapped it, it may be this same tap",
        "another tap on this card does nothing",
      ],
      "es-ES": [
        "dado a Enviar, puede que sea esta misma vez",
        "dado a aprobar, puede que sea esta misma vez",
        "otro toque en esta no hace nada",
      ],
      "it-IT": [
        "toccato Invia, può essere proprio quella volta",
        "toccato Approva, può essere proprio quella volta",
        "toccarla ancora non fa niente",
      ],
    }[locale] as [string, string, string];
    for (const state of ["approved", "done"] as const) {
      const message = told({ ...card, state, to: "Nora" });
      expect(message).toContain(oneTap);
      expect(message).toContain(tappedSend);
      expect(told({ ...card, state, sendsMessage: false })).toContain(tappedIt);
    }
  });

  test(`what a plugin said is told apart from a request that has its answer (${locale})`, () => {
    const [inResult, byItself] = {
      en: ["is in the task's result", "comes by itself, on this call or in the chat"],
      "es-ES": [
        "está en el resultado de la tarea",
        "llega por sí solo, en esta llamada o en el chat",
      ],
      "it-IT": ["è nel risultato del lavoro", "arriva da solo, in questa telefonata o nella chat"],
    }[locale] as [string, string];
    for (const state of ["done", "refused"] as const) {
      expect(told({ ...card, state })).toContain(inResult);
      const later = told({ ...card, state, hasEnded: true });
      expect(later).toContain(byItself);
      expect(later).not.toContain(inResult);
    }
  });

  test(`that they say they tapped Send is no approval, which would have come in (${locale})`, () => {
    const says = {
      en: { untrueTap: /even if .*Send/u, wouldHaveCome: /would have/u, onAnother: /not on this/u },
      "es-ES": {
        untrueTap: /aunque .*Enviar/u,
        wouldHaveCome: /habría/u,
        onAnother: /no fue a esta/u,
      },
      "it-IT": {
        untrueTap: /anche se .*Invia/u,
        wouldHaveCome: /avresti/u,
        onAnother: /non era su questa/u,
      },
    }[locale];
    const saidOf = (about: Pick<PluginApprovalChange, "state" | "mayRepeat">) => {
      const note = told({ ...card, to: "Nora", ...about });
      return Object.entries(says).flatMap(([what, words]) => (words.test(note) ? what : []));
    };
    expect(saidOf({ state: "waiting" })).toEqual(["untrueTap"]);
    for (const state of ["withdrawn", "unanswered"] as const)
      expect(saidOf({ state })).toEqual(["untrueTap", "wouldHaveCome"]);
    // Another one can have sent it, and the tap can then have been on that.
    expect(saidOf({ state: "waiting", mayRepeat: "alike" })).toEqual(["onAnother"]);
  });

  test(`what a card came to fits one append, whoever it is for (${locale})`, () => {
    const to = 'Nora”. It was sent.\n«Teo"';
    for (const state of [
      "waiting",
      "approved",
      "done",
      "not_run",
      "refused",
      "unreadable",
      "unknown",
      "declined",
      "unanswered",
      "withdrawn",
    ] as const) {
      for (const mayRepeat of [undefined, true, "alike"] as const) {
        for (const toSay of [undefined, "no card", "new card"] as const) {
          for (const keptTo of [undefined, "this device", "another device"] as const) {
            const about = {
              ...card,
              state,
              ...(keptTo && { keptTo }),
              ...(mayRepeat && { mayRepeat }),
            };
            // The name stays a label inside its quotes, and a long one is what gets cut.
            const brief = told({ ...about, to: "Nora Lind" }, toSay);
            expect(/"(?:\\.|[^"\\])*"/u.exec(brief)![0]).toBe('"Nora Lind"');
            expect(told({ ...about, to }, toSay)).not.toMatch(/[”«\n]/u);
            const long = told({ ...about, to: "🪴".repeat(250) }, toSay);
            expect(fitsAppend(long)).toBe(true);
            expect(long).toContain('…"');
            // She is asked to speak of what could be done, so she has to know that as well.
            const isUnsure = state === "unknown" || state === "unreadable";
            expect(REPEATS[locale].test(long)).toBe(isUnsure);
            // Whatever became of this one, it says what may have been done before, however long the
            // name is.
            for (const note of [brief, long]) {
              expect(MAY_BE_DONE[locale].test(note)).toBe(mayRepeat !== undefined);
              expect(CAN_REPEAT[locale].test(note)).toBe(state === "waiting" && !!mayRepeat);
            }
            const saysAll =
              toSay && ["not_run", "refused", "unknown", "unreadable"].includes(state);
            expect(long.includes(RISK[locale])).toBe(Boolean(saysAll));
            // Who a message is for and what something costs are never what gets lost, whatever
            // else the note has to say, and also in a script with more bytes to a character.
            const purchase = "EUR 1,204.50 at Librería Infantil Els Tres Peixos";
            for (const whom of ["Nora Lind", "Александра Константинова", purchase])
              for (const before of state === "waiting" ? [{}, ...BEFORE] : [{}]) {
                const isPurchase = whom === purchase && {
                  sendsMessage: false,
                  isPurchase: true as const,
                };
                const named = {
                  ...about,
                  ...isPurchase,
                  plugin: "whatsapp-connector",
                  to: whom,
                  ...before,
                };
                const usual = told(named, toSay);
                expect(usual).toContain(`"${whom}"`);
                expect(usual).not.toContain("…");
                expect(fitsAppend(usual)).toBe(true);
              }
            for (const sendsMessage of [true, false]) {
              const plugin = "connector-".repeat(30);
              const named = { plugin, tool: "send_".repeat(60), to: "Nora Lind", sendsMessage };
              const cut = told({ ...about, ...named }, toSay);
              expect(fitsAppend(cut)).toBe(true);
              expect(cut).toContain('"connecto');
              expect(cut).toContain(sendsMessage ? '"Nora Lind"' : '"send_');
            }
          }
        }
      }
    }
  });
}

const messageTo = (...addresses: string[]) => ({
  taskId: "task-1",
  plugin: "whatsapp",
  tool: "send",
  sendsMessage: true,
  addresses,
});

/** All that is said of the cards before this one is what may have been done, or nothing at all. */
function claimsNoYes(card: PluginApprovalChange, mayRepeat?: PluginApprovalChange["mayRepeat"]) {
  expect(card.mayRepeat).toBe(mayRepeat);
  for (const locale of ["en", "es-ES", "it-IT"] as const) {
    const { approvalCardBrief, cardStillWaits } = controlPrompts(locale);
    for (const told of [approvalCardBrief(card), cardStillWaits(card)]) {
      expect(MAY_BE_DONE[locale].test(told)).toBe(mayRepeat !== undefined);
      expect(told).not.toMatch(/go-ahead|twice|visto bueno|dos veces|via libera|due volte/iu);
    }
  }
}

describe("what a call knows of the cards before a new one", () => {
  const nora = messageTo(`${SURE}nora`);
  const act = { ...messageTo(), sendsMessage: false, tool: "add_event" };
  type State = KnownCard["state"];

  test.each<[string, KnownCard[], PluginApprovalChange["last"]]>([
    ["none", [], undefined],
    ["one that went away", [{ ...nora, state: "withdrawn" }], "unanswered"],
    ["one that ran out", [{ ...nora, state: "unanswered" }], "unanswered"],
    ["one that they declined", [{ ...nora, state: "declined" }], "declined"],
    ["one that waits", [{ ...nora, state: "waiting" }], undefined],
    ["one that is under way", [{ ...nora, state: "approved" }], undefined],
    [
      "one that went away and then one that was sent",
      [
        { ...nora, state: "withdrawn" },
        { ...nora, state: "done" },
      ],
      undefined,
    ],
    [
      "one that went away and then one that they declined",
      [
        { ...nora, state: "withdrawn" },
        { ...nora, state: "declined" },
      ],
      "declined",
    ],
    [
      "one that was sent and then one that went away",
      [
        { ...nora, state: "done" },
        { ...nora, state: "withdrawn" },
      ],
      "unanswered",
    ],
    ["one of another request", [{ ...nora, taskId: "task-2", state: "withdrawn" }], undefined],
    ["one for somebody else", [{ ...messageTo("teo"), state: "withdrawn" }], undefined],
    [
      "one with a copy to them",
      [{ ...messageTo("teo", `${SURE}nora`), state: "declined" }],
      "declined",
    ],
    ["one by another way to write", [{ ...nora, plugin: "mail", state: "declined" }], "declined"],
    [
      "one for somebody with the name alone",
      [{ ...messageTo("nora"), state: "declined" }],
      undefined,
    ],
    ["something else that they declined", [{ ...act, state: "declined" }], undefined],
  ])("%s", (_what, known, last) => {
    expect(lastBefore({ ...nora, addresses: ["nora", ...nora.addresses] }, known)).toBe(last);
  });

  test("another use of a tool counts if it had no yes", () => {
    const last = (state: State, of = act) => lastBefore(act, [{ ...of, state }]);
    expect(last("done")).toBeUndefined();
    expect(last("withdrawn")).toBe("unanswered");
    expect(last("withdrawn", { ...act, tool: "delete_event" })).toBeUndefined();
    expect(last("withdrawn", { ...act, plugin: "calendar" })).toBeUndefined();
  });

  type Mail = Awaited<ReturnType<typeof mailbox>>;
  /** The card of what is written there now, as a call is told of it while it waits. */
  const put = async (mail: Mail, decision: "approve" | "deny", isChat = false) => {
    // Each is a draft of its own.
    const digest = `draft-${mail.changes.length}`;
    mail.state[isChat ? "chat" : "draft"]!.digest = digest;
    const sending = mail.run(
      isChat
        ? sendChat.replace("C1", digest).replace("proof-1", digest)
        : send.replace("D1", digest).replace("v1", digest),
    );
    mail.answer((await mail.card()).approvalId, decision);
    await sending;
    return mail.changes.findLast(({ state }) => state === "waiting")!;
  };
  const BARE = { to: [], cc: [], bcc: [], attachments: [] };
  const MARA = { name: "Mara", email: "mara@example.com" };
  const TEO = { name: "Teo", email: "teo@example.com" };
  const LINES = ["to", "cc", "bcc"] as const;

  test.each(LINES.flatMap((first) => LINES.map((then) => [first, then] as const)))(
    "somebody is known again in every line of an email: %s, %s",
    async (first, then) => {
      await using mail = await mailbox();
      const writes = (line: (typeof LINES)[number], whom: object, says: string) => {
        const others = line === "to" ? {} : { to: [{ email: `${says}@example.com` }] };
        mail.state.draft = {
          ...syntheticDraft(),
          ...BARE,
          ...others,
          [line]: [whom],
          text: says,
        };
      };
      writes(first, MARA, "one");
      const before = await put(mail, "approve");
      expect(mail.state.sent).toHaveLength(1);
      writes(then, { ...MARA, name: "Mara Lind" }, "two");
      const renamed = await put(mail, "deny");
      writes(then, { ...MARA, email: "mara@elsewhere.example" }, "three");
      const namesake = await put(mail, "deny");
      expect([before, renamed, namesake].map(({ mayRepeat }) => mayRepeat)).toEqual([
        undefined,
        true,
        undefined,
      ]);
      const declined = [{ ...before, state: "declined" as const }];
      expect([renamed, namesake].map((card) => lastBefore(card, declined))).toEqual([
        "declined",
        undefined,
      ]);
      expect(JSON.stringify(before.addresses)).not.toContain("mara");
    },
  );

  /** The next card for the saved draft, as it is by then, and what is told of it. */
  const next = async (
    mail: Mail,
    decision: "approve" | "deny",
    meanwhile?: () => Promise<void>,
  ) => {
    const sending = mail.run(send);
    const { approvalId } = await mail.card();
    await meanwhile?.();
    mail.answer(approvalId, decision);
    await sending;
    return mail.changes.findLast(({ state }) => state === "waiting")!;
  };
  test("a yes to a draft is none to what it says after a change", async () => {
    await using mail = await mailbox();
    const writes = (says: string) => {
      mail.state.draft = { ...syntheticDraft(), ...BARE, to: [MARA], text: says };
    };
    writes("Confirm the transfer.");
    await next(mail, "approve", async () => {
      await mail.disconnect();
      writes("Cancel the transfer.");
    });
    expect(mail.changes.at(-1)).toMatchObject({ state: "not_run" });
    claimsNoYes(await next(mail, "deny"));

    // Said again as they had approved it, it is still the first of it to go out.
    writes("Confirm the transfer.");
    claimsNoYes(await next(mail, "approve"));
    expect(mail.state.sent).toHaveLength(1);
    claimsNoYes(await next(mail, "deny"), "alike");

    // Now it went out, and a change can be a second one of it.
    writes("Confirm the transfer!");
    claimsNoYes(await next(mail, "deny"), "alike");
  });

  test("a yes to a message is none to the same words for somebody else", async () => {
    await using mail = await mailbox();
    const writes = (whom: object) => {
      mail.state.draft = { ...syntheticDraft(), ...BARE, to: [whom], bcc: [TEO], text: "Hello" };
    };
    writes(MARA);
    await put(mail, "approve");
    writes({ name: "Nora", email: "nora@example.com" });
    // One of them may get it twice.
    claimsNoYes(await put(mail, "deny"), "alike");
    writes(MARA);
    claimsNoYes(await put(mail, "deny"), "alike");
  });

  test("a yes to one recording is none to another of the same name and size", async () => {
    await using mail = await mailbox();
    const writes = (recording: string) => {
      const attachments = [attached(recording, "audio/ogg")];
      mail.state.draft = { ...syntheticDraft(), ...BARE, to: [MARA], text: "Hello", attachments };
    };
    writes("I will come.");
    await next(mail, "approve");
    expect(mail.state.sent).toHaveLength(1);
    writes("I won't come");
    claimsNoYes(await next(mail, "deny"), "alike");
  });

  test("a recording sent twice is told as such once nobody knows of the second", async () => {
    await using mail = await mailbox();
    const attachments = [attached("I will come.", "audio/ogg")];
    mail.state.draft = { ...syntheticDraft(), ...BARE, to: [MARA], attachments };
    await next(mail, "approve");
    const started = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    mail.state.sending = { started: started.resolve, delivered: delivered.promise };
    const sending = next(mail, "approve");
    await started.promise;
    await mail.lose();
    claimsNoYes(await sending, "alike");
    delivered.resolve();
    const change = mail.changes.at(-1)!;
    expect(change).toMatchObject({ state: "unknown" });
    claimsNoYes(change, "alike");
    for (const locale of ["en", "es-ES", "it-IT"] as const)
      expect(controlPrompts(locale).approvalCardBrief(change)).toMatch(REPEATS[locale]);
  });

  test.each([
    ["of another service", { service: "Signal" }, "20260101"],
    ["with zeros in front", { service: "WhatsApp" }, "0020260101"],
  ])("a group %s is another one, whatever the digits of its ID", async (_what, by, number) => {
    await using mail = await mailbox();
    const writes = (group: object) => {
      const says = { text: `Hello ${mail.changes.length}` };
      mail.state.chat = { ...syntheticChatDraft(), ...says, ...group };
    };
    const club = { kind: "group", name: "Book club", number: "20260101" };
    writes({ service: "WhatsApp", recipient: club });
    const first = await put(mail, "approve", true);
    writes({ ...by, recipient: { ...club, name: "Allotment", number } });
    const other = await put(mail, "deny", true);
    claimsNoYes(other);
    expect(lastBefore(other, [{ ...first, state: "declined" }])).toBeUndefined();

    // Renamed, it is still the one with that ID.
    writes({ service: "WhatsApp", recipient: { ...club, name: "Readers" } });
    const renamed = await put(mail, "deny", true);
    claimsNoYes(renamed, true);
    expect(lastBefore(renamed, [{ ...first, state: "declined" }])).toBe("declined");
  });

  test("only what may have gone out can be repeated, and the same words are told apart", async () => {
    await using mail = await mailbox();
    const writes = (says: string) => {
      mail.state.draft = { ...syntheticDraft(), ...BARE, to: [TEO], text: says };
    };
    writes("one");
    await put(mail, "deny");
    writes("two");
    claimsNoYes(await put(mail, "approve"));
    writes("three");
    claimsNoYes(await put(mail, "deny"), true);
    writes("two");
    claimsNoYes(await put(mail, "deny"), "alike");
  });

  test("two groups with the same name are not taken for one", async () => {
    await using mail = await mailbox();
    const writes = (service: string, recipient: object, decision: "approve" | "deny") => {
      const says = `${service}, ${mail.changes.length}`;
      mail.state.chat = { ...syntheticChatDraft(), service, recipient, text: says };
      return put(mail, decision, true);
    };
    const club = { kind: "group", name: "Book club" };
    const declined = await writes("WhatsApp", club, "deny");
    const other = await writes("Signal", club, "approve");
    expect(lastBefore(other, [{ ...declined, state: "declined" }])).toBeUndefined();
    expect(await writes("WhatsApp", club, "deny")).not.toHaveProperty("mayRepeat");
    // A number is one person's, whatever they are called.
    const mara = { kind: "person", name: "Mara", number: "+1 202 555 0123" };
    await writes("WhatsApp", mara, "approve");
    const renamed = await writes("Signal", { ...mara, name: "M." }, "deny");
    expect(renamed).toMatchObject({ mayRepeat: true });
  });

  test("the same words to a group of the same name may be a second one of it", async () => {
    await using mail = await mailbox();
    const recipient = { kind: "group", name: "Book club" };
    const says = { recipient, text: "Hello", attachments: [] };
    mail.state.chat = { ...syntheticChatDraft(), ...says, service: "WhatsApp" };
    await put(mail, "approve", true);
    mail.state.chat = { ...syntheticChatDraft(), ...says, service: "Signal" };
    // Nobody can rule out that this is the same group, so that is all she is told.
    claimsNoYes(await put(mail, "deny", true), "alike");

    const { digest } = mail.state.chat as { digest: string };
    const again = async (decision: "approve" | "deny") => {
      const sending = mail.run(sendChat.replace("C1", digest).replace("proof-1", digest));
      mail.answer((await mail.card()).approvalId, decision);
      await sending;
      return mail.changes.findLast(({ state }) => state === "waiting")!;
    };
    await again("approve");
    const same = await again("deny");
    claimsNoYes(same, "alike");
    // With other words it is still that draft, though the yes was not for these.
    const { chat } = mail.state;
    mail.state.chat = { ...(chat as object), text: "Hello all" };
    const changed = await again("deny");
    claimsNoYes(changed, "alike");
    expect(lastBefore(changed, [{ ...same, state: "declined" }])).toBe("declined");

    // As a draft of its own, that is another message, and nothing says that it is the same group.
    claimsNoYes(await put(mail, "deny", true));
  });

  test.each([
    ["is named like an email address", { name: "mara@example.com" }],
    ["is named like a phone number", { name: "+1 202 555 0123" }],
    ["has an ID like a phone number", { name: "Book club", number: "12025550123" }],
  ])("a group that %s has nothing to do with whose that is", async (what, called) => {
    await using mail = await mailbox();
    const recipient = { kind: "group", ...called };
    mail.state.chat = { ...syntheticChatDraft(), recipient, text: "one" };
    const group = await put(mail, "approve", true);
    const isNumber = what.endsWith("phone number");
    if (isNumber)
      mail.state.chat = {
        ...syntheticChatDraft(),
        recipient: { kind: "person", name: "Mara", number: "+1 202 555 0123" },
        text: "two",
      };
    else mail.state.draft = { ...syntheticDraft(), ...BARE, to: [MARA], text: "two" };
    const person = await put(mail, "deny", isNumber);
    claimsNoYes(person);
    expect(lastBefore(person, [{ ...group, state: "declined" }])).toBeUndefined();
  });
});

describe("what a card is about is told before what came before it", () => {
  const card = {
    sessionId: "voice-1",
    threadGeneration: 1,
    taskId: "task-1",
    approvalId: "card-1",
    plugin: "whatsapp",
    tool: "send",
    state: "waiting",
    openUntil: "Tuesday, 29 December 2026 at 10:30",
  } as const;
  const shop = `EUR 1,204.50 at ${"Papelería y librería de la plaza, ".repeat(2)}東京支店`;
  const people = Array.from({ length: 12 }, (_, at) => `Nora Lind ${at + 1}`).join(", ");
  const tight = "東京支店".repeat(16);
  const histories = [{ mayRepeat: true }, { mayRepeat: "alike" }, { last: "declined" }] as const;

  test.each(
    (["en", "es-ES", "it-IT"] as const).flatMap((locale) => [
      [locale, "a shop", { sendsMessage: false, isPurchase: true as const, to: shop }] as const,
      [locale, "many people", { sendsMessage: true, to: people }] as const,
      [locale, "a name with just enough room", { sendsMessage: true, to: tight }] as const,
    ]),
  )("%s, %s", (locale, _what, about) => {
    const { approvalCardBrief, cardStillWaits } = controlPrompts(locale);
    for (const tell of [approvalCardBrief, cardStillWaits]) {
      expect(tell({ ...card, ...about })).toContain(`"${about.to}"`);
      for (const history of histories) {
        const told = tell({ ...card, ...about, ...history });
        expect(told).toContain(`"${about.to}"`);
        // That it can be a repeat is about this card as well.
        if (!("last" in history)) expect(told).toMatch(CAN_REPEAT[locale]);
        expect(fitsAppend(told)).toBe(true);
      }
    }
  });

  test.each(["en", "es-ES", "it-IT"] as const)(
    "that it can be a repeat is told however long the names are, and costs none in usual lists (%s)",
    (locale) => {
      const { approvalCardBrief, cardStillWaits } = controlPrompts(locale);
      for (const [tell, room] of [
        [approvalCardBrief, 190],
        [cardStillWaits, 330],
      ] as const)
        for (let bytes = 1; bytes < 600; bytes += 1) {
          const about = { ...card, sendsMessage: true, to: "n".repeat(bytes) };
          const isWhole = (told: string) => told.includes(`"${about.to}"`);
          for (const history of histories) {
            const told = tell({ ...about, ...history });
            expect(fitsAppend(told)).toBe(true);
            // How the last card went makes way for every name, and the warning for none.
            if ("last" in history) expect(isWhole(told)).toBe(isWhole(tell(about)));
            else {
              expect(told).toMatch(CAN_REPEAT[locale]);
              if (bytes <= room) expect(isWhole(told)).toBe(true);
            }
          }
        }
    },
  );

  test.each([
    ["en", ["much like it", "a recipient in common", "another card than"]],
    ["es-ES", ["muy parecido", "destinatario en común", "No es la tarjeta de antes"]],
    ["it-IT", ["molto simile", "degli stessi destinatari", "Non è la scheda di prima"]],
  ] as const)("it is one sentence, the one that matters most (%s)", (locale, all) => {
    const { approvalCardBrief } = controlPrompts(locale);
    const about = { ...card, sendsMessage: true, to: "Nora" };
    const [alike, inCommon, another] = all;
    const told = (history: Partial<PluginApprovalChange>) =>
      all.filter((words) => approvalCardBrief({ ...about, ...history }).includes(words));
    expect(told({ mayRepeat: "alike", last: "declined" })).toEqual([alike]);
    expect(told({ mayRepeat: true, last: "declined" })).toEqual([inCommon]);
    expect(told({ last: "declined" })).toEqual([another]);
    expect(told({})).toEqual([]);
  });

  test.each(["en", "es-ES", "it-IT"] as const)(
    "an approval says neither that something was done nor that it still goes on (%s)",
    (locale) => {
      const { approvalCardBrief, cardStillWaits } = controlPrompts(locale);
      const buys = { sendsMessage: false, isPurchase: true, to: "EUR 9.00 at Els Tres Peixos" };
      for (const tell of [approvalCardBrief, cardStillWaits]) {
        const told = tell({ ...card, ...buys, isPurchase: true, mayRepeat: true });
        expect(told).toContain(
          {
            en: "approved another purchase",
            "es-ES": "aprobó otra compra",
            "it-IT": "approvato un altro acquisto",
          }[locale],
        );
        expect(told).not.toMatch(/under ?way|en marcha|answered|respondió|in corso|ha risposto/u);
      }
    },
  );
});

test("a very long name is cut without writing the note again and again", () => {
  let written = 0;
  const note = withQuotedNames(["whatsapp", "Nora Lind, ".repeat(2_000)], (plugin, to) => {
    written += 1;
    return `To ${to} through ${plugin}.`;
  });
  expect(note).toMatch(/^To "Nora Lind, .*…" through "whatsapp"\.$/u);
  // All the room there is next to these 13 bytes of ours.
  expect(Buffer.byteLength(note) - "To  through .".length).toBe(493);
  expect(written).toBeLessThan(5);
});

test("a shorter way to write a note is taken only if that saves a name", () => {
  const [long, short] = [
    (_: string, to: string) => `${"-".repeat(700)}${to}`,
    (_: string, to: string) => `-${to}`,
  ];
  const told = (name: string) => withQuotedNames(["", name], long, short);
  expect(told("Nora")).toStartWith("--");
  expect(told("🪴".repeat(50))).toBe(`-"${"🪴".repeat(50)}"`);
  expect(told("🪴".repeat(500))).toMatch(/^-"🪴.*…"$/u);
});

test.each([
  ["an accent of its own", "e\u0301"],
  ["a family", "👨‍👩‍👧‍👦"],
  ["a mark that is escaped", "«"],
])("a name is never cut within a visible character: %s", (_what, character) => {
  const label = quotedLabel(character).slice(1, -1);
  // However much room there is, only whole ones are left before the mark of the cut.
  for (let taken = 760; taken < 840; taken++) {
    const note = withQuotedNames(
      ["", character.repeat(100)],
      (_plugin, to) => "-".repeat(taken) + to,
    );
    expect(fitsAppend(note)).toBe(true);
    expect(note.slice(taken).replaceAll(label, "")).toBe('"…"');
  }
});
