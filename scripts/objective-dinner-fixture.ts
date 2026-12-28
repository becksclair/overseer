import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ObjectiveGrant, PurchaseTerms } from "../packages/protocol/src/index.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { chooseObjectiveTools } from "../apps/control/src/objective-authority.ts";
import { ObjectiveMessages } from "../apps/control/src/objective-messages.ts";
import { ObjectiveTool } from "../apps/control/src/objective-tool.ts";
import { PortableMcpGrants } from "../apps/control/src/portable-mcp-grants.ts";
import { PortableMcpPool } from "../apps/control/src/portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "../apps/control/src/portable-mcp-target.ts";
import {
  whatsappServer,
  recordWhatsApp,
  whatsappUpdates,
  type WhatsAppRead,
} from "../apps/control/src/whatsapp-awareness.ts";
import { syntheticWhatsApp, type SendFault } from "./synthetic-whatsapp.ts";

export const dinnerRequest = "Sort out dinner with Ana this week, somewhere near her, under €60.";
export const dinnerGrant: ObjectiveGrant = {
  what: "Arrange dinner with Ana this week near her",
  actions: ["message", "book"],
  contacts: [
    { name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } },
    { role: "a restaurant near Ana" },
  ],
  spend: { max: 60, currency: "EUR" },
};
const chats = ["ana", "ana-2", "lime", "casper"].map((id, i) => ({
  id,
  name: ["Ana", "Ana", "Lime House", "Casper"][i]!,
  kind: "direct",
}));

/** Only loopback. The goal uses the real draft review and dispatch path. */
export async function dinner(
  options: {
    fault?: SendFault;
    outcome?: "failed" | "unknown";
    purchase?: PurchaseTerms;
    beforeSend?: () => void;
    afterSend?: () => void;
    mismatch?: "text" | "number";
    group?: boolean;
    dynamicCursor?: boolean;
    grant?: ObjectiveGrant;
    afterRecord?: (db: Ledger) => void;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "dinner-"));
  const lines: {
    id: string;
    chat_id: string;
    text: string;
    time: string;
    from_me: boolean;
    kind: string;
    origin?: string;
    send_outcome?: string;
    quote?: { id: string; from_me: boolean };
  }[] = [];
  const add = (
    chat_id: string,
    text: string,
    from: "connector" | "owner" | "contact" = "contact",
  ) => {
    const row = {
      chat_id,
      text,
      time: new Date().toISOString(),
      kind: "text",
      from_me: from !== "contact",
      id: String(lines.length + 1),
      ...(from === "connector" && { origin: from, send_outcome: "accepted" }),
    };
    lines.push(row);
    return row;
  };
  let reads = 0;
  const plugin = syntheticWhatsApp(
    (tool, args) => {
      if (tool === "read_messages") reads++;
      return {
        chats: chats
          .filter((c) => c.id === args.chat_id)
          .map((c) =>
            Object.assign(
              { phone: null },
              c,
              options.group && { kind: "group" },
              options.mismatch === "number" && { phone: "fixture-number" },
            ),
          ),
        ...(options.dynamicCursor && { next_cursor: crypto.randomUUID() }),
        messages: lines.filter((m) => m.chat_id === args.chat_id).toReversed(),
      };
    },
    {
      drafts: chats,
      proposalContract: options.outcome ?? "accepted",
      sendFault: options.fault,
      onSent: (chat, text) => {
        add(chat, text, "connector");
        options.afterSend?.();
      },
    },
  );
  await plugin.plugin.setup(home, "http://127.0.0.1:1");
  const roots = [join(home, ".overseer", "plugins")];
  const stateDirectory = join(home, "plugin-state");
  const path = join(home, "ledger");
  const ledger = new Ledger(path);
  const grants = new PortableMcpGrants(ledger.database);
  grants.enable(
    whatsappServer,
    (await resolvePortableMcpTarget(whatsappServer, stateDirectory, roots)).revision,
  );
  ledger.plugins.upsertInstallation({
    plugin: whatsappServer.plugin,
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  const pool = new PortableMcpPool({ grants, stateStore: ledger.plugins, stateDirectory, roots });
  const read: WhatsAppRead = async (name, args, signal) =>
    (await pool.callReadOnlyTool(whatsappServer, name, args, { signal })).data;
  const connect = (db: Ledger) =>
    new ObjectiveMessages(
      db,
      read,
      async (server, name, args, invoke) => {
        if (
          name === "confirm_draft" &&
          args &&
          typeof args === "object" &&
          "decision" in args &&
          args.decision === "send"
        ) {
          options.beforeSend?.();
          const authorize = invoke?.authorize;
          if ((options.afterRecord || options.mismatch) && authorize) {
            invoke.authorize = Object.assign(async (review: Parameters<typeof authorize>[0]) => {
              const message = review.message;
              if (options.mismatch && message && "kind" in message && message.kind === "chat") {
                if (options.mismatch === "text") message.text = "Other text";
                else if (message.recipient.kind === "person")
                  message.recipient.number = "different-fixture-number";
              }
              const allowed = await authorize(review);
              if (allowed) options.afterRecord?.(db);
              return allowed;
            }, authorize);
          }
        }
        return pool.callTool(server, name, args, invoke);
      },
      () => true,
    );
  const messages = connect(ledger);
  const sessionId = "owner";
  startSession(ledger, sessionId);
  const request = options.purchase
    ? dinnerRequest + " If Lime House requires prepayment, buy one dinner up to €60 before 2099."
    : dinnerRequest;
  const turn = {
    sessionId,
    id: exchange(ledger, sessionId, request, "I'll arrange it with Ana and the restaurant."),
  };
  const tool = new ObjectiveTool(
    ledger,
    { sessionId, lane: "work" },
    () => turn,
    () => false,
    undefined,
    undefined,
    undefined,
    (id) => {
      const goal = ledger.objectives.read(id)!;
      return chooseObjectiveTools([messages.offer(goal)], goal).tools.map((t) => t.name);
    },
  );
  const created = ledger.objectives.create(
    {
      title: "Dinner with Ana",
      goal: request,
      seenOpen: [],
      next: { kind: "waiting", for: "owner", text: "Dinner" },
    },
    { by: "kate", turn, sources: [] },
  );
  if (!created.ok) throw new Error(created.reason);
  const { id, revision } = created.objective;
  const authorize = (judge: Parameters<ObjectiveTool["invoke"]>[3]) =>
    tool.invoke(
      {
        request: {
          action: "allow_grant",
          id,
          expectedRevision: revision,
          grant: options.grant ?? dinnerGrant,
          terms: options.purchase,
          next: { kind: "wake" },
        },
      },
      [],
      false,
      judge,
    );
  const current = () => ledger.objectives.read(id)!;
  const open = (via = messages) => {
    const objective = current();
    const tools = chooseObjectiveTools([via.offer(objective)], objective);
    return (chatId: string, text?: string, contact = 0, booking?: unknown) =>
      tools.invoke(
        text ? "objective_message" : "objective_chat",
        { chatId, contact, ...(text && { text, booking }) },
        { toolCallId: crypto.randomUUID() },
      );
  };
  const ordinary: string[] = [];
  async function incoming(chat_id: string, ...texts: string[]) {
    for (const text of texts) add(chat_id, text);
    const updates = await whatsappUpdates(
      read,
      { chat_id, chat_kind: "direct", kinds: ["message"] },
      new Date().toISOString(),
      new AbortController().signal,
      undefined,
      ledger,
    );
    for (const update of updates)
      recordWhatsApp(
        ledger,
        update,
        false,
        { offer: (u) => ordinary.push(u.summary) },
        messages.replies,
      );
  }
  return {
    id,
    request,
    ledger,
    current,
    read,
    messages,
    reads: () => reads,
    open,
    add,
    authorize,
    lines,
    ordinary,
    incoming,
    plugin,
    pause: () =>
      ledger.objectives.pause(id, { expectedRevision: current().revision }, { by: "user" }),
    snapshot: join(home, "snapshot"),
    reconnect: (source = path) => {
      const second = new Ledger(source);
      return { messages: connect(second), store: second.objectives, close: () => second.close() };
    },
    async close() {
      await pool.close();
      plugin.stop();
      ledger.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
