/**
 * The owner's yes to a purchase in their own words (owner decision, 2 January 2027): said on their
 * own call, in the app or on a line that they unlocked, or typed. Whether it was a yes to just this
 * order is the model's judgment. What ties it to that order, and keeps it from counting twice, is
 * in `plugin-approvals.ts`. The card stays as the other way.
 */
import type { Database } from "bun:sqlite";
import { voiceTurnLeg } from "@overseer/protocol";
import { HIDDEN_QUESTION, type PurchaseJudge } from "@overseer/provider-openai";
import type { Ledger } from "./ledger.ts";
import { conversationOf, talkUpToNow } from "./said-elsewhere.ts";
import { startOf, turnsAfterHidden, voiceStarts } from "./spoken-order.ts";

export type OrderToJudge = {
  sessionId: string;
  /** As the card shows it. */
  order: string;
  /** Only what they said after this can be the yes. */
  since: number;
  /** What was on cards about purchases, and what they answered there. */
  onCards: readonly { at: number; text: string }[];
};

/**
 * What she says in a reply up to each of these shares of its time, and after the last. Nobody records
 * when she said which word, so it takes them as spread evenly. A word that had begun counts as said
 * only afterwards.
 */
export function splitWhereSpokenInto(text: string, shares: readonly number[]): string[] {
  const ends = shares.map((share) => text.lastIndexOf(" ", Math.floor(text.length * share)) + 1);
  return [...ends, text.length].map((end, nth) => text.slice(nth ? ends[nth - 1] : 0, end).trim());
}

/** With the time of each, which a judge can use as well. */
type Line = Parameters<PurchaseJudge>[0]["dialogue"][number] & { at: string };
type Said = {
  id: string;
  sequence: number;
  role: "user" | "assistant";
  text: string;
  at: string;
  isOutside?: boolean;
};

/**
 * These words as the judge reads them: each at the time when it was begun, as what was spoken can be
 * recorded late, and with all that is on record of how it was said.
 */
function asLines(
  database: Database,
  sessionId: string,
  turns: readonly Said[],
  since: number,
): Line[] {
  const beganAt = voiceStarts(database, sessionId);
  const latestFirst = turns
    .map((turn) => ({ turn, sequence: turn.sequence, began: beganAt(turn.id, turn.at) }))
    .toSorted((one, other) => other.began - one.began || other.sequence - one.sequence);
  const afterHidden = turnsAfterHidden(database, sessionId, latestFirst);
  const replies = new Map(
    database
      .query<
        { sequence: number; id: string; isOver: number | null; endMs: number | null },
        [string, string]
      >(`
          SELECT e.sequence, e.event_id AS id, e.envelope_json ->> '$.payload.spokenOver' AS isOver,
            e.envelope_json ->> '$.payload.endMs' AS endMs
          FROM json_each(?2) turn
          JOIN session_events e ON e.session_id = ?1 AND e.sequence = turn.value
          WHERE e.event_type = 'AssistantTurnFinal'
        `)
      .all(sessionId, JSON.stringify(turns.map(({ sequence }) => sequence)))
      .map((reply) => [reply.sequence, reply]),
  );
  const theirStarts = turns.flatMap(({ id, role }) => {
    const leg = voiceTurnLeg(id);
    return role === "user" && leg !== undefined ? [{ leg, startMs: startOf(id) }] : [];
  });
  /** Her reply in the parts that lie between the words that the owner began while she spoke. */
  const partsOf = (reply: { id: string; endMs: number | null } | undefined, text: string) => {
    if (!reply || reply.endMs === null) return [{ text, afterMs: 0 }];
    const [leg, fromMs, endMs] = [voiceTurnLeg(reply.id), startOf(reply.id), reply.endMs];
    const into = theirStarts
      .filter((one) => one.leg === leg && fromMs < one.startMs && one.startMs < endMs)
      .map(({ startMs }) => startMs - fromMs)
      .toSorted((one, other) => one - other);
    const parts = splitWhereSpokenInto(
      text,
      into.map((ms) => ms / (endMs - fromMs)),
    );
    return parts.map((part, nth) => ({ text: part, afterMs: nth && into[nth - 1]! + 1 }));
  };
  return latestFirst.toReversed().flatMap((said): Line[] => {
    const {
      turn: { role, text, isOutside },
      sequence,
      began,
    } = said;
    const reply = replies.get(sequence);
    const lines = partsOf(reply, text).flatMap((part, nth, parts): Line[] =>
      part.text
        ? [
            {
              role,
              text: part.text,
              at: new Date(began + part.afterMs).toISOString(),
              ...(role === "user" && began > since && { inRequest: true }),
              ...(nth > 0 && { goesOn: true }),
              // What came before they began to speak they have heard.
              ...(reply?.isOver && (nth > 0 || parts.length === 1) && { spokenOver: true }),
              ...(isOutside && { isOutside: true }),
            },
          ]
        : [],
    );
    if (afterHidden.has(said))
      lines.unshift({
        role: "assistant",
        text: HIDDEN_QUESTION,
        at: new Date(began).toISOString(),
      });
    return lines;
  });
}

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
  if (!words) return;
  const said = talk?.said ?? [];
  const lines: Line[] = [
    ...[...new Set(said.map((turn) => turn.sessionId))].flatMap((id) =>
      asLines(
        database,
        id,
        said.filter((turn) => turn.sessionId === id),
        since,
      ),
    ),
    ...(last ? asLines(database, last.sessionId, call, since) : []),
    ...onCards.map(({ at, text }) => ({
      role: "card" as const,
      text,
      at: new Date(at).toISOString(),
    })),
  ].toSorted((one, other) => Date.parse(one.at) - Date.parse(other.at));
  const turn = lines.findLast(({ inRequest }) => inRequest);
  if (turn?.role !== "user") return;
  return { key: JSON.stringify(words), at: turn.at, turn: turn.text, dialogue: lines };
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
