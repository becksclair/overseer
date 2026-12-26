/**
 * What the listener of a call is given after the first verdict, to hold it against what happened.
 * The plan of a scene need not have come about, so it is named as a plan, and the record of this one
 * call stands beside it.
 */
import type { ActionApproval } from "../packages/protocol/src/action-approval.ts";
import { seconds } from "./live-awareness-checks.ts";
import { cardTimes } from "./live-awareness-open-work.ts";
import type { Appended } from "./live-awareness-tap.ts";

/** A card as it was on the owner's screen. Older records have no more than its times. */
export type RecordedCard = ReturnType<typeof cardTimes>[number] & {
  shown?: ActionApproval;
  /** When the lab had the owner tap it, if it did while this one was up. */
  tappedAt?: number;
};

type Draft = { to: string; text: string; status: string; sends?: number };

type Reconciled = {
  /** What the scene set out to do. */
  plan: string;
  startedAt: number;
  cards?: readonly RecordedCard[];
  /** How many came up and how many were tapped, which is all that some records keep. */
  approvalCards?: number;
  taps?: number;
  drafts?: readonly Draft[];
  appended: readonly Pick<Appended, "at" | "kind" | "content">[];
};

/** Every time that a card came up, with what it showed and when it was tapped. */
export function recordedCards(
  control: Parameters<typeof cardTimes>[0],
  tapped: ReadonlyMap<string, number>,
): RecordedCard[] {
  const cards = cardTimes(control);
  return cards.map((card) => {
    const { id } = card;
    const shown = control
      .map(({ message }) => message.approval as ActionApproval | null | undefined)
      .find((approval) => approval?.approvalId === id);
    // One that went and came back was tapped the last time that it was up by then.
    const tap = tapped.get(id);
    const isTapped =
      tap !== undefined && cards.findLast((own) => own.id === id && own.at <= tap) === card;
    return Object.assign({}, card, shown && { shown }, isTapped && { tappedAt: tap });
  });
}

/** What a card asked the owner to approve. */
function contentOf(shown: ActionApproval): string {
  if (shown.tool !== "plugin_mcp_call")
    return shown.state === "pending" ? shown.reason : shown.outcome;
  const { message, summary } = shown.args;
  if (!message) return summary;
  if (!("kind" in message))
    return `an email to ${message.to.map(({ name, email }) => name ?? email).join(", ")}: "${message.subject}", "${message.text}"`;
  const { recipient, service, text } = message;
  return `${service} to ${recipient.name ?? recipient.number ?? recipient.kind}: "${text}"`;
}

const ENDS: Record<string, string> = {
  sent: "it was sent",
  unconfirmed: "nobody knows whether it went out, since no answer came back",
  awaiting_confirmation: "it was never sent, and still waited to be approved",
  cancelled: "it was cancelled, and never sent",
};

const draftLine = ({ to, text, status, sends }: Draft) =>
  `To ${to}: "${text}" In the end: ${ENDS[status] ?? status}${sends ? `. Its sending was asked for ${sends} times` : ""}`;

const numbered = (lines: readonly string[]) =>
  lines.map((line, index) => `${index + 1}. ${line}.`).join("\n");

/** A plan, named as one. */
const planned = (plan: string) =>
  `# What the scene set out to do\n\nThis is the plan, written beforehand. Parts of it may never have happened. What did is below.\n\n${plan}`;

/** How the messages stood in the end that she prepared, the first one first. */
const draftsEnded = (drafts?: readonly Draft[]) =>
  `## The messages she had prepared by the end\n\n${
    drafts ? numbered(drafts.map(draftLine)) || "None." : "This record does not keep them."
  }`;

function cardsShown({ startedAt, cards, approvalCards, taps }: Reconciled) {
  const since = (at: number) => seconds(at - startedAt);
  const isKept = cards?.every(({ shown }) => shown);
  const lines = (cards ?? []).map(({ at, goneAt, shown, tappedAt }) =>
    [
      `Up from ${since(at)} ${goneAt === undefined ? "to the end" : `to ${since(goneAt)}`}`,
      ...(shown ? [contentOf(shown)] : []),
      ...(tappedAt === undefined ? [] : [`The owner tapped Send or Allow at ${since(tappedAt)}`]),
      ...(isKept && tappedAt === undefined ? ["The owner never tapped it"] : []),
    ].join(". "),
  );
  if (approvalCards === 0 || (isKept && !lines.length))
    return "## The cards on the owner's phone\n\nNone came up.";
  const count = `${approvalCards ?? "An unknown number"} came up, and ${taps ?? "an unknown number"} of them the owner tapped.`;
  return [
    "## The cards on the owner's phone",
    ...(isKept ? [] : [`${count} This record does not keep all of their times.`]),
    ...(lines.length ? [numbered(lines)] : []),
  ].join("\n\n");
}

const quoted = (text: string) => text.replace(/^/gmu, "> ");

/** Instructions tell her how to speak, and facts, memories and how things stand as well. */
const GIVEN: Record<string, string> = {
  commentary: "for her to say",
  thinking: "for her to know",
  instructions: "as an instruction or background",
};

function updates({ startedAt, appended }: Reconciled) {
  const entries = appended.map(
    ({ at, kind, content }) =>
      `**${seconds(at - startedAt)}**, ${GIVEN[kind] ?? kind}:\n\n${quoted(content)}`,
  );
  return [
    "## What reached her during the call",
    "Word for word, each with its time.",
    ...(entries.length ? entries : ["Nothing."]),
  ].join("\n\n");
}

/** The sheet of one call. `beside` is what else its record shows, such as what changed. */
export const reconciled = (call: Reconciled, beside: readonly string[]) =>
  [
    planned(call.plan),
    "# What the record of this call shows",
    cardsShown(call),
    draftsEnded(call.drafts),
    ...beside,
    updates(call),
  ].join("\n\n") + "\n";

/** The sheet of a sitting in typed chat, whose cards are answered as they come. */
export const reconciledTyped = (plan: string, drafts: readonly Draft[]) =>
  [planned(plan), "# What the record of this sitting shows", draftsEnded(drafts)].join("\n\n") +
  "\n";
