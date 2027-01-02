/**
 * The owner's yes to a purchase in their own words (owner decision, 2 January 2027): said on their
 * own call, in the app or on a line that they unlocked, or typed. Whether it was a yes to just this
 * order is the model's judgment. What ties it to that order, and keeps it from counting twice, is
 * in `plugin-approvals.ts`. The card stays as the other way.
 */
import type { PurchaseJudge } from "@overseer/provider-openai";
import type { Ledger } from "./ledger.ts";
import { conversationOf, talkUpToNow } from "./said-elsewhere.ts";

export type OrderToJudge = {
  sessionId: string;
  /** As the card shows it. */
  order: string;
  /** Only what they said after this can be the yes. */
  since: number;
  /** What was on cards about purchases, and what they answered there. */
  onCards: readonly { at: number; text: string }[];
};

/** With the time of each, which a judge can use as well. */
type Line = Parameters<PurchaseJudge>[0]["dialogue"][number] & { at: string };

/**
 * All that was said in the owner's conversation and on the line that they unlocked last, in order.
 * Nobody else speaks in either. Nothing if they have said nothing since, or nobody may read it.
 */
function read(
  { database, conversation, objectives }: Ledger,
  { sessionId, since, onCards }: OrderToJudge,
) {
  const { purchases } = objectives;
  const last = purchases.lastOnPhone();
  const call = last ? purchases.phoneDialogue(last.sessionId, last.call) : [];
  const conversationId =
    conversationOf(database, sessionId) ??
    (last?.sessionId === sessionId ? conversation.id : undefined);
  if (!conversationId) return;
  const talk = talkUpToNow(database, conversationId);
  const isPhoneLast = last && (!talk || last.at > talk.last.at);
  if (isPhoneLast && !call.some(({ id }) => id === last.id)) return;
  const words = isPhoneLast ? last : talk?.last;
  if (!words || Date.parse(words.at) <= since) return;
  const marked = (role: "user" | "assistant", text: string, at: string): Line => ({
    role,
    text,
    at,
    ...(role === "user" && Date.parse(at) > since && { inRequest: true as const }),
  });
  const lines: Line[] = [
    ...(talk?.said ?? []).map(({ by, text, at }) =>
      marked(by === "owner" ? "user" : "assistant", text, at),
    ),
    ...call.map(({ role, text, at }) => marked(role, text, at)),
    ...onCards.map(({ at, text }) => ({
      role: "card" as const,
      text,
      at: new Date(at).toISOString(),
    })),
  ].toSorted((one, other) => Date.parse(one.at) - Date.parse(other.at));
  const turn = lines.findLast(({ inRequest }) => inRequest);
  if (turn?.role !== "user") return;
  return {
    key: JSON.stringify(words),
    at: words.at,
    turn: turn.text,
    dialogue: lines,
  };
}

/** Says whether their yes still stands for as long as nothing else was said, if they gave one. */
export async function saidYesTo(
  ledger: Ledger,
  asked: OrderToJudge,
  {
    judge,
    isSpeaking,
    timeZone,
  }: {
    judge: PurchaseJudge | undefined;
    isSpeaking: () => boolean;
    timeZone: string | undefined;
  },
  signal: AbortSignal,
): Promise<(() => boolean) | undefined> {
  if (!judge) return;
  for (;;) {
    while (isSpeaking()) {
      signal.throwIfAborted();
      await Bun.sleep(50);
    }
    const said = read(ledger, asked);
    if (!said) return;
    const { dialogue, turn, at, key } = said;
    const isYes = await judge({ dialogue, turn, at, timeZone, order: asked.order }, signal);
    signal.throwIfAborted();
    const stillStands = () => !isSpeaking() && read(ledger, asked)?.key === key;
    // They can have taken it back in the meantime.
    if (stillStands()) return isYes === true ? stillStands : undefined;
  }
}
