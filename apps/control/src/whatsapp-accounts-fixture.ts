/**
 * A WhatsApp connector with one or two accounts of the same person, as docs/accounts.md of the
 * connector describes it. The owner and her number have a chat with each other, and what one of them
 * sends arrives in the other's account.
 */
import { now } from "./event-wakes-fixture.ts";
import type { PortableMcpCallOutcome } from "./portable-mcp-pool.ts";
import type { WhatsAppMessage } from "./whatsapp-awareness.ts";

const LABELS: Record<string, string> = { own: "Personal", kate: "Assistant" };
/** The chat with the other of the two numbers has a name that says nothing of who it is. */
export const US = "chat-7";
export const FRIEND = "friend";

type Draft = { account: string; chat: string; text: string; reply?: string; state: string };

export function whatsappConnector(accounts: readonly string[] = ["own", "kate"]) {
  const several = accounts.length > 1;
  const messages = new Map(accounts.map((account) => [account, [] as WhatsAppMessage[]]));
  const drafts = new Map<string, Draft>();
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const sent: Omit<Draft, "state">[] = [];
  let count = 0;
  let fault:
    | ((
        tool: string,
        args: Record<string, unknown>,
      ) => "lost" | "unreachable" | "offline" | undefined)
    | undefined;
  /** The chat of the two, which gets another ID if WhatsApp merges it. */
  let us = US;
  /** Whether the connector can tell now who is on the other side. */
  let isResolved = true;

  function accountFor({ account }: Record<string, unknown>): string {
    if (!several && account !== undefined) throw new Error("-32602: this tool takes no account");
    const id = account ?? "own";
    if (typeof id !== "string" || !accounts.includes(id)) throw new Error("-32602: no account");
    return id;
  }
  const labelled = (account: string) =>
    several ? { account, account_label: LABELS[account] } : {};
  const rowOf = (account: string, id: string) => ({
    id,
    kind: id === "choir" ? "group" : "direct",
    name: id === FRIEND ? "Ilo" : id === us ? "~" : id,
    phone: null,
    ...(several && {
      peer_account: id === us && isResolved ? accounts.find((other) => other !== account) : null,
    }),
  });

  function add(account: string, chat: string, words: Partial<WhatsAppMessage>): WhatsAppMessage {
    const message = {
      id: `m${++count}`,
      chat_id: chat,
      time: now(),
      from_me: false,
      kind: "text",
      ...words,
    };
    messages.get(account)!.push(message);
    return message;
  }

  function read(tool: string, args: Record<string, unknown>): unknown {
    calls.push({ tool, args });
    const account = accountFor(args);
    const id = args.chat_id as string | undefined;
    const since = typeof args.since === "string" ? Date.parse(args.since) : 0;
    const found = messages
      .get(account)!
      .filter((one) => (id === undefined || one.chat_id === id) && Date.parse(one.time) >= since)
      .toReversed();
    if (tool !== "get_unread_messages")
      return { ...labelled(account), chats: id ? [rowOf(account, id)] : [], messages: found };
    const chats = [...new Set(found.map(({ chat_id: chat }) => chat))];
    return {
      ...labelled(account),
      chats: chats.map((chat) =>
        Object.assign(rowOf(account, chat), {
          messages: found.filter((one) => one.chat_id === chat && !one.from_me),
        }),
      ),
    };
  }

  function prepare(args: Record<string, unknown>) {
    const account = accountFor(args);
    const draft: Draft = {
      account,
      chat: args.chat_id as string,
      text: args.text as string,
      ...(typeof args.reply_to_message_id === "string" && { reply: args.reply_to_message_id }),
      state: "pending",
    };
    if (/(?![\n\t])[\p{Cc}\p{Cf}]/u.test(draft.text) || [...draft.text].length > 4_000)
      return { error: "invalid_text", message: "The text cannot be proposed." };
    // The same words to the same chat are the same proposal for a while.
    const same = [...drafts].find(
      ([, other]) => JSON.stringify({ ...other, state: "pending" }) === JSON.stringify(draft),
    );
    const id = same?.[0] ?? `prp_${++count}`;
    if (!same) drafts.set(id, draft);
    const { state } = drafts.get(id)!;
    return { proposal_id: id, proof: `proof of ${id}`, state, sent: state === "accepted" };
  }

  function confirm(args: Record<string, unknown>, broken?: string) {
    const account = accountFor(args);
    const id = args.proposal_id as string;
    const draft = drafts.get(id);
    if (draft?.account !== account || args.proof !== `proof of ${id}`)
      return { error: "not_found", message: "This call sent nothing." };
    // Before an approval the owner's rules show the message, and a draft that is settled has none.
    if (draft.state !== "pending") throw new Error("The plugin has no message to show the owner");
    if (broken === "offline") {
      draft.state = "cancelled";
      return { error: "send_unavailable", message: "This call sent nothing." };
    }
    draft.state = "accepted";
    const { state: _, ...message } = draft;
    sent.push(message);
    const { chat, text } = draft;
    const out = { from_me: true, text, origin: "connector", send_outcome: "accepted" };
    add(account, chat, out);
    // It arrives with the other of the two as well.
    const other = accounts.find((one) => one !== account);
    if (chat === us && other) add(other, chat, { text });
    return { proposal_id: id, state: draft.state, sent: draft.state === "accepted" };
  }

  function look(args: Record<string, unknown>) {
    const account = accountFor(args);
    const id = args.proposal_id as string;
    const draft = drafts.get(id);
    if (draft?.account !== account) return { error: "not_found", message: "No such proposal." };
    return { proposal_id: id, state: draft.state, sent: draft.state === "accepted" };
  }

  return {
    calls,
    sent,
    /** WhatsApp finds that two chats are with one person, and keeps the other one. */
    merges(into: string) {
      for (const message of [...messages.values()].flat())
        if (message.chat_id === us) message.chat_id = into;
      us = into;
    },
    /** Somebody writes in this chat of an account. From the owner to her it stands in both. */
    writes(account: string, chat: string, words: Partial<WhatsAppMessage>) {
      const other = accounts.find((one) => one !== account);
      if (chat === us && other) add(other, chat, { ...words, from_me: true });
      return add(account, chat, words);
    },
    breaks(next: typeof fault) {
      fault = next;
    },
    resolves(is: boolean) {
      isResolved = is;
    },
    /** What the signed event of a chat says. */
    event: (account: string, chat: string, kinds = ["message"]) => ({
      chat_id: chat,
      chat_kind: chat === "choir" ? "group" : "direct",
      kinds,
      account,
      account_label: LABELS[account],
    }),
    options: {
      whatsappEnabled: () => true,
      whatsappRead: async (tool: string, args: Record<string, unknown>) => read(tool, args),
      whatsappCall: async (
        _server: unknown,
        tool: string,
        input: unknown,
      ): Promise<PortableMcpCallOutcome> => {
        const args = input as Record<string, unknown>;
        calls.push({ tool, args });
        const broken = fault?.(tool, args);
        if (broken === "unreachable") throw new Error("WhatsApp cannot be reached");
        const data = {
          ...labelled(accountFor(args)),
          ...{ prepare_draft: prepare, confirm_draft: confirm, get_proposal: look }[tool]!(
            args,
            broken,
          ),
        };
        if (broken === "lost") throw new Error("The connection broke before the answer");
        return {
          trust: "untrusted",
          data,
          text: JSON.stringify(data),
          isError: "error" in data,
          durationMs: 1,
        };
      },
    },
  };
}
