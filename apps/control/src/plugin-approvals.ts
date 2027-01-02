import { cardRefusals } from "./card-reasons.ts";
import { isDeepStrictEqual } from "node:util";
import {
  defineLocaleCatalog,
  pluginMcpApprovalSchema,
  SHORT_APPROVAL_SUMMARY,
  type OutgoingMessage,
  type PluginMcpApproval,
  type VoiceLocale,
  type VoiceProvider,
} from "@overseer/protocol";
import {
  cardHolder,
  RETURN_APPROVAL_LIFETIME_MS,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import { keepsDelivery } from "@overseer/brain-operator";
import {
  forCard,
  HIDDEN_CONTROL_CHARS,
  isHiddenOnCard,
  LINE_BREAK_CHARS,
} from "./approval-display.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import type { ActionDetails } from "./action-review.ts";
import { ApprovedCardStore } from "./approved-cards.ts";
import type { WorkerCard } from "./brain-subagent-store.ts";
import { cardLanguage } from "./card-language.ts";
import {
  approvedRepeat,
  askedBut,
  boughtBefore,
  declinedBefore,
  doneBefore,
  DOUBTS,
  earlierMessage,
  mayBeBought,
  mayPayAgain,
  nobodyCanTell,
  notAsApproved,
  orderWaits,
  otherAccount,
  ownToolWaits,
  pluginWaits,
  type Reason,
  remembersRecipient,
  reviewMessage,
  statedRepeat,
  together,
  type Words,
  whatDiffers,
  whyClosed,
  whenWritten,
} from "./card-reasons.ts";
import { note } from "./diagnostic-note.ts";
import type { Ledger } from "./ledger.ts";
import { untilAborted } from "./live-context-briefing.ts";
import { onLegReadsWithdrawn } from "./leg-reads.ts";
import { quotedLabel } from "./prompts/en.ts";
import { type MessageOnCard, messageOnCard } from "./message-on-card.ts";
import type { ReviewedFiles } from "./message-review.ts";
import {
  AskedByOwner,
  addressesOf,
  claimKey,
  contentKey,
  delivered,
  deliveredInWords,
  recipientKeys,
  type StatedAction,
  type AskedCheck,
  type JobAsked,
  statedValues,
  toRemember,
} from "./owner-asked.ts";
import type { FactReach } from "@overseer/provider-openai";
import type { CachedMcpTool } from "./plugin-state-store.ts";
import type {
  AllowedCallOutcome,
  OwnCallOutcome,
  PhoneActionOpen,
  PortableMcpCallAuthorization,
} from "./portable-mcp-pool.ts";
import { isCodingThreadCall, isHarmless } from "./portable-mcp-pool.ts";
import { fingerprint } from "./portable-mcp-target.ts";
import {
  type AskedAs,
  cardAccount,
  cardCall,
  type CardClosed,
  type CardVersions,
  isOwnCard,
  ownWorker,
  notSent,
  type OpenCard,
  OpenCardStore,
  RESTARTING,
} from "./open-cards.ts";
import {
  lookLimits,
  mayHavePaid,
  onlyScrolls,
  openingOf,
  reopenable,
  type Opening,
} from "./purchase-look.ts";
import {
  HAND_OVER_FIELD,
  isSameShop,
  mayBeSameOrder,
  type PurchaseOrder,
} from "./purchase-order.ts";
import type { OrderToJudge } from "./purchase-yes.ts";
import { type RequestProgress, RequestRecord } from "./request-progress.ts";
import { type Clock, clockIn } from "./owner-clock.ts";

/**
 * How far ahead the end of a card is that has none. Every app needs a date, and one that is
 * further away than its timer can count makes an app take the card for expired. It moves on by the
 * day, so a card on screen never gets there.
 */
const SHOWN_DAYS = 14;
const DAY_MS = 86_400_000;
const shownUntil = () => (Math.ceil(Date.now() / DAY_MS) + SHOWN_DAYS) * DAY_MS;

export const pluginApprovalPrefix = "daemon:plugin:";

const APPROVAL_TTL_MS = 2 * 60_000;
/** The same action again within this time is more likely done twice than asked for twice. */
const REPEAT_MS = 10 * 60_000;
/** A message, or a long action, takes longer to read. */
const LONG_APPROVAL_TTL_MS = 10 * 60_000;
/** A phone closes its connection on a frame over 256 KiB, and a card is most of one. */
export const MAX_CARD_BYTES = 200_000;

/** What became of a request for approval. The model is told which, so it never has to guess. */
export type PluginApprovalOutcome =
  | "approved"
  | "declined"
  | "unanswered"
  | "away"
  /** The call is over, and the card stays open for the owner. */
  | "aside"
  | "withdrawn"
  | "over"
  | "screen_lost"
  | "no_screen"
  | "outdated_app"
  | "unshowable"
  | "busy";

const refusals: Record<Exclude<PluginApprovalOutcome, "approved">, string> = {
  declined:
    "The owner saw the approval card and chose not to go ahead. That is their decision: nothing failed. It stands until they ask for this again.",
  unanswered: "The owner was shown an approval card and it closed with no answer.",
  away: "The owner was away from the app. An approval card waited for them and expired with no answer, and they may never have seen it. Nothing was done.",
  aside:
    "The owner has not answered yet. The card with exactly this stays open for them, for as long as they need, and nothing was sent or done. This call is over, so do not wait for it. Leave a draft for it as it is, make no other call for the same, and report that it waits for their answer on the card. Once they approve it you are told, and make this same call again then.",
  withdrawn:
    "The approval card was withdrawn before the owner answered: the request it belonged to ended or changed, or another card replaced it.",
  over: "The request this call belonged to is over.",
  screen_lost: "The screen showing the approval card went away before the owner answered.",
  no_screen: "The owner was not asked: no connected screen can show an approval card right now.",
  outdated_app:
    "The owner was not asked: the Overseer app they are using is an older version that cannot show all of what they would approve, so that app needs an update. The plugin and its connection are fine.",
  unshowable:
    "The owner was not asked: this is too long or too deeply nested to show them all of it on a card, and they approve nothing that they cannot read. It can be asked for in a shorter form or in parts.",
  busy: "The owner was not asked: another approval card is already waiting for an answer.",
};
const APPROVED_ALREADY =
  "Nothing was done, and the owner was not asked: they have already approved a card with exactly this, and that is being seen to. Look at what became of that before trying again.";
const ONLY_THIS_CALL =
  "Nothing was done, and the owner was not asked. This turn is only for the one call that they approved. Report what else is left to do.";
const SENT_MEANWHILE =
  "Nothing was done now: exactly this was already sent or done another way after the owner had approved it. It is not to be made again.";
/** The same for a request that asked itself, with a tool of Overseer's own. */
const ownAside = (approvalId: string) =>
  `The owner has not answered yet. The card with exactly this (${approvalId}) stays open for them, for as long as they need, and nothing was done. This request stays open with it. Do what else can be done now and end your turn. You are called back here once they have answered, with what they said, and finish the rest then. They have the card on their screen, so there is nothing that you need to say about it meanwhile.`;
/** For a job that came to an order for which another job of its request has the card. */
const ASIDE_FOR_ANOTHER =
  "The owner has not answered yet. The card for this order is that of another job of this request. It stays open for them, for as long as they need, and that job goes on with the order once they approve it. Leave it to that one, and report so.";
/** The same once they have approved that card. */
const ORDER_APPROVED =
  "Nothing was done, and the owner was not asked: they have already approved a card of this request for an order from this shop, and the job that had put it up goes on with that. Look at what became of it before asking again.";
/** The sign-in of a tool of Overseer's own, which has none. */
const OWN_ACCOUNT = "overseer";
const NOT_KEPT =
  "The owner was not asked: Overseer could not save a card that waits for them. Nothing was sent or done. Report that this still has to be done.";
const BEING_CHECKED =
  "Nothing was done, and the owner was not asked: another call for the same thing that they asked for is being checked right now. Look at what became of that one first. If this one is still needed then, it can be tried again.";

/** What a card shows of a call. Not every app can show a message or a long summary. */
export type ShownCall = Pick<PluginMcpApproval["args"], "message" | "summary">;

/** Whether the owner's screen can show a card now or, if not, why the owner cannot be asked. */
export type PluginApprovalScreen = "ready" | "no_screen" | "outdated_app" | "busy";

/**
 * The same for a message that is yet to be written, whatever card is up meanwhile. With `later` its
 * card waits for the first device that opens the app.
 */
export type MessageApprovalScreen = Exclude<PluginApprovalScreen, "busy"> | "later";

/** A plugin that shows the owner each message before it sends one. */
export type ApprovedSender = { name: string; draftsFreely: boolean };

/** A card appearing or going and what the call it allowed came to. */
export type PluginApprovalChange = {
  sessionId: string;
  /** The conversation it belongs to. A call can end after a Reset has left that behind. */
  threadGeneration: number;
  taskId: string;
  approvalId: string;
  plugin: string;
  tool: string;
  sendsMessage: boolean;
  /** It asks before the last click of a purchase, which the operator makes itself. */
  isPurchase?: true;
  /** Whom the message is for, in the plugin's words, or the shop and the total of a purchase. */
  to?: string;
  /**
   * Fingerprints of everyone a message goes to, of the name where nothing else is known of them. What
   * no other message can have by chance is there once more, marked as `SURE`.
   */
  addresses?: readonly string[];
  /** No card was shown, because the owner had asked for exactly this. */
  isAsked?: true;
  /** The owner said yes to this purchase in the conversation, and not on the card. */
  isSaid?: true;
  /** The whole order, as the card of a purchase shows it. Only while it waits. */
  order?: string;
  /** Only while the card waits. It is not kept with what became of the card. */
  message?: MessageOnCard;
  /** When it closes if nobody answers it. Only while it waits, and not if it stays open. */
  expiresAt?: number;
  /** It waits for as long as the owner needs. */
  staysOpen?: true;
  /** It waits without the call that asked, so it holds nothing up. */
  isAside?: true;
  state: "waiting" | PluginApprovalOutcome | AllowedCallOutcome;
  /**
   * Something may have been done before this card, in whatever state this one is. `alike`: the same,
   * or much like it, on a card or as what they had asked for. `true`: another message to one of the
   * same people in this request, or another purchase that they approved in it. Never that they agreed
   * to what is on this card, which nobody can compare to the last byte.
   */
  mayRepeat?: true | "alike";
  /**
   * Only while it waits. The last card for one of the same people, or for another use of the tool,
   * that the call had word of went without a yes. What the owner heard of it does not hold for this.
   */
  last?: "unanswered" | "declined";
};

/**
 * A card that is up now, or one the owner approved and what has become of the call so far. A message
 * that they had asked for themselves counts as approved, without having been shown.
 */
export type OwnerCard = Omit<
  PluginApprovalChange,
  "state" | "message" | "order" | "expiresAt" | "staysOpen" | "isAside" | "mayRepeat" | "last"
> & {
  /** When it went up or, once approved, when the owner tapped it. */
  at: number;
  state: "waiting" | "approved" | AllowedCallOutcome | OwnCallOutcome;
  /** Since when it stands like this. */
  since: number;
  /**
   * Fingerprints. A later card shares one of them if it asks for the same again. The last is of what
   * it says or does, and one before it is of the draft, which can say something else by then.
   */
  matches: readonly string[];
  /**
   * The text of a message, unless it may hold what is kept from other models. The ledger keeps
   * nothing of what a message says, so this is gone after a restart.
   */
  said?: string;
  /**
   * The state in which the operator last heard of it, and when. `by` is the prompt's command or the
   * tool call that carried it there, and `isInDoubt` says that the thread may not have it: it is
   * not known to be recorded yet, or the thread was cut since.
   */
  told?: { state: OwnerCard["state"]; at: number; by?: string; isInDoubt?: true };
  /** The calls that were told what became of it. */
  toldOnCall?: readonly string[];
  /**
   * Its work ended before the operator had read all of it: a new message ended Overseer's own check
   * of a reply, somebody cancelled the work, or the daemon stopped in it and the thread goes on.
   */
  cutOff?: "check" | "cancel" | "stop";
  /** The operator makes the call itself, with a tool of Overseer's own. */
  isOwnTool?: true;
  /** Nothing says here how that ended. */
  isUntracked?: true;
  /** Nothing was sent on the owner's yes, and a new card is up for the message. */
  isAskedAnew?: true;
  /** In what the message was not the approved one any more, as the new card says it. */
  differs?: Words;
};

/** What has moved on about the cards that were open when a text was written. */
export type CardsChanged = {
  /** How each of them stands now, the latest change last. */
  now: readonly (OwnerCard["state"] | PluginApprovalOutcome)[];
  /** Another one that was up then, and one that came later, still waits for the owner. */
  waits: { sameOne: boolean; newOne: boolean };
};

/** An order that was on a card, or that the owner said yes to without one. */
type OrderCard = {
  /** The total with its currency. */
  price: string;
  /** All of it, as the card shows it. */
  order: string;
  /** When it was shown. */
  at?: number;
};

/** One that is over without an approval. Nothing else needs to know of it any more. */
type ClosedCard = Pick<OwnerCard, "threadGeneration" | "since"> & {
  state: PluginApprovalOutcome;
  upAt: number;
};

/** Whether the owner approved something that did not come about, or may not have. */
export const cameToNothing = (
  state: PluginApprovalChange["state"] | OwnerCard["state"],
): state is Exclude<AllowedCallOutcome, "done"> =>
  state === "not_run" || state === "refused" || state === "unreadable" || state === "unknown";

/** What can come of a card that the owner approved, once it is over. */
const CAME_TO = ["done", "unknown", "unreadable", "refused", "not_run"] as const;

/** Marks the fingerprint of an address with its kind, or of a draft whatever it says by now. */
export const SURE = "sure:";
/**
 * Whether two messages surely go to one of the same people, or are the same draft. Two that only
 * share a name can be to different people. A card may warn of that, but it is no history to tell.
 */
const surelyShare = (one: Pick<OwnerCard, "addresses">, other: Pick<OwnerCard, "addresses">) =>
  !!one.addresses?.some((key) => key.startsWith(SURE) && other.addresses?.includes(key));

/** A card that a call has had word of, as far as another one is compared with it. */
export type KnownCard = Pick<
  PluginApprovalChange,
  "taskId" | "sendsMessage" | "plugin" | "tool" | "addresses" | "state"
>;

/** How the last card went, of those before this one that a call knows of, if that was without a yes. */
export function lastBefore(
  card: Pick<PluginApprovalChange, "taskId" | "sendsMessage" | "plugin" | "tool" | "addresses">,
  known: readonly KnownCard[],
): PluginApprovalChange["last"] {
  const state = known.findLast(
    (other) =>
      other.taskId === card.taskId &&
      (card.sendsMessage
        ? surelyShare(card, other)
        : !other.sendsMessage && other.plugin === card.plugin && other.tool === card.tool),
  )?.state;
  if (!state || ["waiting", "approved", ...CAME_TO].includes(state)) return;
  return state === "declined" ? "declined" : "unanswered";
}

/** The call may have reached the plugin, which can have done it and still answered with an error. */
const mayBeOut = ({ state }: OwnerCard) => state !== "waiting" && state !== "not_run";

/** Whether one of these cards from before it may have done this already, or something near it. */
function mayRepeat(
  card: OwnerCard,
  others: readonly OwnerCard[],
): Pick<PluginApprovalChange, "mayRepeat"> {
  const before = others.filter(mayBeOut);
  if (before.some((other) => isSame(other, card))) return { mayRepeat: "alike" };
  const isNear = (other: OwnerCard) =>
    other.taskId === card.taskId && (card.isPurchase ? other.isPurchase : surelyShare(card, other));
  return before.some(isNear) ? { mayRepeat: true } : {};
}

/** What became of a call that the owner approved, or that needed no approval. */
const BECAME: Record<Acted["state"] | PhoneActionOpen, string> = {
  declined: refusals.declined,
  approved: "The call is under way.",
  done: "The plugin answered it, and the worker reports with what.",
  not_run: "It came to nothing before it reached the plugin, and that approval is used up.",
  refused: "The plugin answered it with an error.",
  unreadable:
    "The plugin answered, but Overseer could not read the answer, so nobody knows whether it went through.",
  unknown: "No answer came back, so nobody knows whether it went through.",
  awaiting_tap:
    "It was not done then. The phone answered that the owner has to tap its notification there first, and it does not report whether they have.",
  requested:
    "The phone passed the request on to the other app. Whether that app did it is not known.",
  after_call:
    "It was not done then. The phone answered that it is due after the call, and it does not report whether it has happened.",
};

/** What is said before a message while nobody knows whether one of an earlier run arrived. */
const mayHaveArrived = (earlier: readonly Acted[]) =>
  `Nobody knows yet whether an earlier message of this request arrived: ${earlier
    .map(({ tool, sends, state, errorSaid }) => {
      const error = errorSaid?.();
      return `"${tool}" with ${JSON.stringify(sends)}. ${BECAME[state]}${error ? ` It said: ${JSON.stringify(error)}.` : ""}`;
    })
    .join(
      " ",
    )} If an error itself shows that nothing was sent, put right what was wrong and make this call again. Otherwise first look in the app whether it is there. If it arrived, do not send it again, in these or other words. If it is clear that it did not, or if yours is another message, make this call again after you have looked. If that stays open, ask the owner.`;

/** After the run was cut off, nobody reports what the plugin answered. */
const ANSWERED = "The plugin answered it without an error.";
const UNTRACKED = "Overseer has no record of how it ended.";
const CLICKED =
  "That approval was for one click and is used up. Overseer cannot see whether the click was made or the order went through, so look for the order before anything else, and never click again for it.";

/** The same for a tool of Overseer's own, which no plugin or worker answers for. */
const OWN_BECAME: Partial<typeof BECAME> = {
  approved: "It is under way.",
  done: "It ended without an error.",
  refused: "It ended with an error. Whether it had done part of it is not known.",
  unknown: "How it ended is not known, so it may or may not have been done.",
};

/** Why the same purchase is not asked about twice. */
export const APPROVED_BEFORE =
  "The owner already approved this order in this request, for one click, and has added nothing since, so they were not asked again.";
const STILL_STANDS =
  " If you have not made that click yet, that approval still stands for it. If you have, or cannot tell, the order may have gone through.";
/** What everybody is told once who had it may have clicked and ended without settling the outcome. */
const USED_UP =
  "That approval is used up and no longer holds for any job. The job that had it did something that can have been its click, and ended without settling what came of it, so the order may have gone through. It cannot be handed over.";

/** The same for whoever has not got the approval: a helper, or the operator while a helper has it. */
export const NOT_YOUR_CLICK =
  "The owner already approved this order in this request, but for another job, and has added nothing since, so they were not asked again. That approval is for one click of that job and not for you. The order may have gone through, so find out what came of it.";
const CAN_BE_HANDED = " If that job has not made the click, it can hand the approval over, once.";
const WAS_HANDED =
  " It was handed over to that job, and an approval is handed over only once. If the click was not made, tell the owner, and ask again when they have answered.";

const NO_SUCH_PURCHASE = "This request has no approval of a purchase with that ID.";

const NOT_USED =
  "Nothing but reading has followed that approval, so its click was not made and nothing was bought. There is nothing to look after.";

/** For a job that hands its click over with a result that does not settle whether it made it. */
const CLICK_LEFT_OPEN = `Nothing was filed. With that result nobody can tell whether the click was made, and what you did since the approval can have been it. If you know that you did not make it, file a result that settles that, and hand it over with it. If you cannot tell, file your result without ${HAND_OVER_FIELD}.`;

const AFTER_PURCHASE = `${nobodyCanTell("The owner")} It needs the owner's answer on a new card, and none could be shown for it now. Report what you have, and that this was not done.`;
/** With a no, for a job that can have had an approval from before. */
const NO_APPROVAL_HOLDS =
  " No approval of a purchase from earlier in this request holds any more, for any order or any job, so the next one needs a new card.";
/** The answer to a later question says nothing about a click that was made before it. */
export const BOUGHT_BEFORE =
  "The owner approved a purchase earlier in this request. If its click was made, that order may have gone through.";

/** Every field that tells one order from another, and `changed` does not. */
const HOW_TO_CHANGE =
  "ask again with it in the field it belongs to: `shop`, `items`, `total`, `currency`, `delivery`, `pay_with` or `commits_to`. Say in `changed` what is different, but not only there.";

/** For whoever asks for it in other words. Only a reader can tell whether it is the same order. */
const inOtherWords = (shown: string) =>
  ` That question was:\n\n${shown}\n\nIf yours is the same order in other words, do not ask again. If anything is different, ${HOW_TO_CHANGE}`;

/** For whoever was handed the click and says that something changed, but does not show what. */
export const COMPARE_FIRST =
  "The owner approved an order from this shop at this total in this request, and its one click was handed over to you, so they were not asked again yet.";
const compared = (shown: string) =>
  `${COMPARE_FIRST} They approved:\n\n${shown}\n\nIf yours is the same order, ask again without \`changed\`, and you get that approval. If anything is different, ${HOW_TO_CHANGE} The owner is asked about it then.`;
/** How often it is told so. After that the owner is asked, whatever the fields say. */
const COMPARES = 2;

/**
 * How far word of a card has got on the call that is up, if there is one that was to have it.
 * "behind" means that the call only knows how the card stood before.
 */
export type CardOnCall = (
  card: Pick<OwnerCard, "sessionId" | "taskId" | "approvalId" | "state">,
) => FactReach | { state: "behind" } | undefined;

/** What the voice assistant knows of a card, for the operator, which does not hear the call. */
function onCallBrief(
  reach: ReturnType<CardOnCall>,
  { state, isOwnTool }: Pick<OwnerCard, "state" | "isOwnTool">,
  clock: Clock,
): string {
  if (!reach) return "";
  const she = " The voice assistant on the call";
  if (reach.state === "behind")
    return `${she} has not been given this. It only knows how the card stood before.`;
  const line = " The line of the call is down at the moment.";
  switch (reach.state) {
    case "waiting":
      return `${she} has not been given this yet.${reach.isDown ? line : " It is given it at the next chance."}`;
    case "sent":
      return ` This was sent to the voice assistant on the call. Nothing shows yet that it arrived.${reach.isDown ? line : ""}`;
    case "given": {
      const said = {
        not_yet: "It is to tell the owner and has not done so yet.",
        unsure: "It was to tell the owner. Nothing shows for sure that they have heard it.",
        heard: "As far as the call shows, the owner has heard it or no longer needs it.",
        silently: "It was not asked to tell the owner.",
      }[reach.said ?? "silently"];
      // How a tool of Overseer's own ends is not told to the call.
      const isOpen = state === "waiting" || (state === "approved" && !isOwnTool);
      const next = isOpen ? " It is given at once what comes of the card." : "";
      return `${she} was given this${reach.said ? "" : " silently"} on ${clock.full(new Date(reach.at).toISOString())}. ${said}${reach.isDown ? line : next}`;
    }
  }
}

export const askedOn = ({
  plugin,
  tool,
  sendsMessage,
  isPurchase,
  to,
}: Pick<OwnerCard, "plugin" | "tool" | "sendsMessage" | "isPurchase" | "to">) =>
  isPurchase
    ? `one click for a purchase${to ? `, ${quotedLabel(to)}` : ""}`
    : sendsMessage
      ? `the message ${to ? `to ${quotedLabel(to)} ` : ""}through ${quotedLabel(plugin)}`
      : `the ${quotedLabel(plugin)} action ${quotedLabel(tool)}`;

const purchaseName = ({ shop, price }: { shop: string; price: string }) => `${price} at ${shop}`;
const shownPurchase = (order: PurchaseOrder): Words => ({
  en: shownLine(purchaseName(order), "a purchase"),
  "es-ES": shownLine(
    `${order.localPrice?.["es-ES"] ?? order.price} en ${order.shop}`,
    "una compra",
  ),
  "it-IT": shownLine(
    `${order.localPrice?.["it-IT"] ?? order.price} da ${order.shop}`,
    "un acquisto",
  ),
});

/** What the card for a call asks, in the words the operator hears it in. */
export const callAsks = (
  { plugin, tool, message, purchase }: Parameters<PortableMcpCallAuthorization>[0],
  isNamed: boolean,
) =>
  askedOn({
    plugin,
    tool: tool.name,
    sendsMessage: Boolean(message),
    ...(purchase && { isPurchase: true }),
    to: isNamed ? (message ? recipients(message) : purchase && purchaseName(purchase)) : undefined,
  });

/** For the operator, which cannot see the cards and hears of a tap only from the owner. */
export function ownerCardBrief(
  card: OwnerCard,
  clock: Clock,
  open?: Pick<OpenCard, "closed" | "shown">,
): string {
  const { at, state, isAsked, cutOff } = card;
  const what = askedOn(card);
  const time = clock.full(new Date(at).toISOString());
  if (state === "waiting")
    return `Since ${time} a card with ${what} has waited for the owner on their devices. They have not answered it: Overseer knows at once when they do, so a tap they speak of was on another card.`;
  if (isAsked) {
    const became =
      state === "not_run"
        ? `It came to nothing before it reached the plugin.${card.sendsMessage ? " Another try needs their answer on a card." : ""}`
        : state === "done" && cutOff
          ? ANSWERED
          : BECAME[state];
    // Held back by a stop, for example, so nothing was sent.
    const went = state === "not_run" ? "needed no card" : "was sent off without a card";
    return `On ${time} ${what} ${went}, as the owner had asked for exactly it. ${became}${cameToNothing(state) ? " They have not been shown that." : ""}`;
  }
  const kept = state === "not_run" && open && notSent("en", { ...open.shown, closed: open.closed });
  if (kept) return `On ${time} the owner approved ${what}. ${kept}.`;
  const unseen = cameToNothing(state)
    ? " The card closed and did not show them that. If they say that they tapped it, it may be this same tap and not another try."
    : "";
  const became =
    card.isUntracked && state === "approved"
      ? card.isPurchase
        ? CLICKED
        : UNTRACKED
      : ((card.isOwnTool && OWN_BECAME[state]) ??
        (state === "done" && cutOff ? ANSWERED : BECAME[state]));
  return `On ${time} the owner approved ${what}. ${became}${unseen}`;
}

/** Work that ended before the operator had read all of it, from `since` on. */
type CutOff = Pick<OwnerCard, "sessionId" | "threadGeneration" | "taskId"> & {
  since: number;
  cause: NonNullable<OwnerCard["cutOff"]>;
};

/** `accepted` takes the command of the prompt, or the tool call, that carries the text. */
export type OwnerCardNews = { text: string; taskIds: string[]; accepted: (by: string) => void };

type AskedFor = Pick<OwnerCard, "plugin" | "tool" | "matches">;

/** A request that can go on after its run, for the cards that it puts up itself. */
export type OwnRequest = {
  id: string;
  /** Calls in this prompt, even if another request has since done one of them. */
  approved: OwnCards["approved"];
  /** Saves that it waits, beside the card. */
  begins: () => void;
  /** Its card was answered or closed while the call that asked was still there. */
  ends: () => void;
};

/** What has become of the cards that a request put up itself, as far as it has not heard of it. */
export type OwnCards = {
  /** The owner said yes, and the request has yet to make these calls. */
  approved: readonly { approvalId: string; tool: string; args: Record<string, unknown> }[];
  closed: readonly { approvalId: string; tool: string; because: CardClosed }[];
};

/** Without an outcome to wait for elsewhere, the operator makes the call itself and sees it. */
const seenByOperator = (outcome: Promise<OwnCallOutcome> | undefined, at: number) =>
  ({
    isOwnTool: true,
    ...(!outcome && { isUntracked: true }),
    told: { state: "approved", at },
  }) as const;

/** Whether two cards ask for the same. */
const isSame = (one: AskedFor, other: AskedFor) =>
  one.plugin === other.plugin && one.tool === other.tool && shareOne(one.matches, other.matches);

/** It is known whether it was done. */
const isKnown = ({ state }: OwnerCard) =>
  state === "done" || state === "refused" || state === "not_run";

/** Nobody knows what came of it. */
const isUnclear = ({ state }: { state: string }) => state === "unknown" || state === "unreadable";

/**
 * A worker can correct a failed send before reporting back. Giving the operator only the error
 * then contradicts the result beside it. Match the whole message within the same request, even
 * when another worker made the correction. A reused draft ID alone is not enough.
 * Even when the operator already knows about the first attempt, it needs the later outcome.
 */
function retriedMessages(cards: readonly OwnerCard[]) {
  const earlier = new Map<string, OwnerCard[]>();
  const attempts = new Map<OwnerCard, "earlier" | "answered" | "both_possible">();
  for (const card of cards) {
    if (!card.sendsMessage) continue;
    const content = card.matches.at(-1);
    if (!content) continue;
    const key = JSON.stringify([card.taskId, card.plugin, content]);
    const tries = earlier.get(key);
    if (cameToNothing(card.state)) {
      if (tries) tries.push(card);
      else earlier.set(key, [card]);
    } else if (card.state === "done" && tries) {
      for (const previous of tries) attempts.set(previous, "earlier");
      attempts.set(card, tries.some(isUnclear) ? "both_possible" : "answered");
      earlier.delete(key);
    }
  }
  return attempts;
}

/**
 * It no longer matters what came of a try once a later one was done that says the same, or that has
 * the same of its fingerprints.
 */
const isSettled = (
  card: OwnerCard,
  others: readonly OwnerCard[],
  match = card.matches.at(-1)!,
): boolean =>
  others.some(
    (later) =>
      later.state === "done" && later.at >= card.at && isSame(later, { ...card, matches: [match] }),
  );

/**
 * Whether an approved try at the same may have worked, without anybody knowing. One that is under
 * way counts. If nothing records how it ends, only the operator can say, unless its work was cut off.
 */
const mayBeDone = (asked: AskedFor, tries: readonly OwnerCard[]) =>
  tries.some(
    (card) =>
      (isUnclear(card) || (card.state === "approved" && (!card.isUntracked || card.cutOff))) &&
      isSame(card, asked) &&
      !isSettled(card, tries) &&
      // Of the same draft, a changed version that was done settles it for the next one.
      asked.matches.some((match) => card.matches.includes(match) && !isSettled(card, tries, match)),
  );

const shareOne = (some: readonly string[], others: readonly string[]) =>
  some.some((one) => others.includes(one));

type ToolOfServer = { plugin: string; server: string; tool: CachedMcpTool };
type LimitedCall = ToolOfServer & {
  arguments: Record<string, unknown>;
  by?: string | undefined;
  browses?: boolean | undefined;
  /** What it says if it sends a message. */
  sends?: Record<string, unknown> | undefined;
};

/** A call that was allowed, or that the owner declined, and what has become of it so far. */
type Acted = {
  plugin: string;
  server: string;
  tool: string;
  /** The helper that made it, or else it was the operator. */
  by: string | undefined;
  matches: readonly string[];
  /** Only for the last click of a purchase. */
  purchase?: {
    order: PurchaseOrder;
    /** The order as the card showed it, which stays what was approved. */
    shown: string;
    approvalId: string | undefined;
    /** The helper whose click it is, or else it is the operator's. */
    worker: string | undefined;
    /**
     * Only once it was handed over, which can be done one time: whether who has it now is yet to
     * ask for it, or was given it.
     */
    handed?: "waits" | "given";
    /**
     * It no longer holds. The owner declined a later question about a purchase, or answered one that
     * says what has changed. Or whoever it was handed to has gone on to ask about another order. Once
     * a look has begun, every answer closes those before it.
     */
    isClosed?: true;
    /** Who knows what the owner was asked, and so can say that another question is not the same. */
    knownTo: Set<string | undefined>;
    /** How often who got the click was told to show in the fields what has changed. */
    compared: number;
    /**
     * A look has begun since, so it no longer holds: at this purchase, whose outcome is then open
     * whatever a job had said of it, or at another one of the request.
     */
    isLookedAfter?: "this" | "another";
    /** What who has it did while it held, each of which can have been its click. */
    mayBeClick: Acted[];
    /** Overseer ended since, and with it the record of that. All that is left is the plugins they had. */
    hadPlugins?: readonly string[];
    /** Known once the turn that can have made the click is over: whether its result settles it. */
    outcome?: "clear" | "unclear";
  };
  /**
   * The purchases of unclear outcome that its card named. The owner's yes to that lets the same job
   * go on with the same plugin.
   */
  accepts?: readonly Click[];
  /** The purchase that it can have been the click of. Known only once a look has begun. */
  spends?: object;
  isRead: boolean;
  /** What it said if it sends a message, without the digest. */
  sends?: Record<string, unknown>;
  /** What the plugin said of it, if it answered with an error. */
  errorSaid?: (() => string | undefined) | undefined;
  /** How much the request had done when somebody was told that nobody knows whether it arrived. */
  toldAt?: number;
  /** The address that it opened, if it did no more than that. */
  opens?: Opening;
  args: unknown;
  state: "approved" | "declined" | AllowedCallOutcome;
  /** The action that she had stated for it, if she had, or each that it can have been. */
  asked?: string[];
};
const isOf =
  ({ plugin, server, tool }: ToolOfServer) =>
  (what: Pick<Acted, "plugin" | "server" | "tool">) =>
    what.plugin === plugin && what.server === server && what.tool === tool.name;
type Click = NonNullable<Acted["purchase"]>;
/** Whether anything that who had the approval did, with that plugin or any, can have been its click. */
const mayBeMade = ({ mayBeClick, hadPlugins }: Click, plugin?: string) =>
  mayBeClick.some((one) => one.state !== "not_run" && (!plugin || one.plugin === plugin)) ||
  (hadPlugins !== undefined && (!plugin || hadPlugins.includes(plugin)));

/** The helper that has the click of a purchase that was approved on this card, if one has it. */
const clickerOf = (card: OpenCard) =>
  card.asked.clickOf ?? (isOwnCard(card) ? undefined : card.agentId);
/** Whether that helper still goes on with it. */
const hasClick = (card: OpenCard) =>
  card.state === "used" && !card.asked.click && clickerOf(card) !== undefined;
const hasLook = (record: RequestRecord<Acted> | false | undefined) =>
  !!record && record.some(({ purchase }) => purchase?.isLookedAfter !== undefined);
/** So that what is kept of a card says nothing of another one, or of the sign-in itself. */
const saltedSignIns = (salt: string, signIns: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(signIns).map(([server, signIn]) => [server, cardAccount(salt, signIn)]),
  );
/** Which order an answer was about, code cannot tell for sure, so it ends every approval before it. */
const endApprovals = (record: RequestRecord<Acted>) => {
  for (const { what } of record.all()) if (what.purchase) what.purchase.isClosed = true;
};

/**
 * The saved draft, or whatever else the plugin's review reads, stays itself when it is changed and
 * tried again. A message can also be saved anew, and then it says the same to the same people. A
 * call without either is its arguments. Only fingerprints of these are kept.
 */
function matchesOf(
  subject: readonly unknown[] | undefined,
  message: OutgoingMessage | undefined,
  args: Record<string, unknown>,
): string[] {
  const saved = subject ? [fingerprint({ subject })] : [];
  if (!message) return subject ? saved : [fingerprint({ args })];
  // These two tell of the draft's past and of its cleaning, not what the message is.
  const content = { ...message, hiddenCharacters: undefined, mayAlreadyBeSent: undefined };
  // The exact content stays last so that ledgers from before the address keys still match.
  const text = delivered(message);
  const deliveries = recipientKeys(message).map((recipient) => fingerprint({ recipient, text }));
  return [...saved, ...deliveries, fingerprint({ content })];
}

/** What says for sure that another message is to the same people, or is this draft. */
const sureKeys = (
  { plugin, tool }: AskedFor,
  subject: readonly unknown[] | undefined,
  message: OutgoingMessage,
): string[] =>
  [...addressesOf(message), ...(subject ? [{ plugin, tool, subject }] : [])].map(
    (key) => SURE + fingerprint(key),
  );

export function recipients(message: OutgoingMessage): string | undefined {
  const names =
    "kind" in message
      ? [message.recipient.name ?? message.recipient.number]
      : [message.to, message.cc, message.bcc]
          .find((addresses) => addresses.length)
          ?.map(({ name, email }) => name ?? email);
  return names?.filter(Boolean).join(", ") || undefined;
}

const versionsOf = (cards: Record<keyof CardVersions, ShownCard>): CardVersions => {
  const version = ({ card, exact }: ShownCard) => ({
    reason: card.reason,
    exact,
    ...(card.args.message?.mayAlreadyBeSent && { mayAlreadyBeSent: true as const }),
  });
  const { first, repeat, done, earlierWarning, doneAndOther } = cards;
  return {
    first: version(first),
    repeat: version(repeat),
    done: version(done),
    earlierWarning: version(earlierWarning),
    doneAndOther: version(doneAndOther),
  };
};

/** What is told of a card, whatever becomes of it. */
const reported = ({
  sessionId,
  threadGeneration,
  taskId,
  approvalId,
  plugin,
  tool,
  sendsMessage,
  to,
  addresses,
  isSaid,
}: OwnerCard): Omit<PluginApprovalChange, "state"> => ({
  sessionId,
  threadGeneration,
  taskId,
  approvalId,
  plugin,
  tool,
  sendsMessage,
  ...(to && { to }),
  ...(addresses && { addresses }),
  ...(isSaid && { isSaid }),
});

/** A card that the owner approved after the call that asked was over, and whose helper that was. */
export type ApprovedAside = Pick<OwnerCard, "approvalId" | "sessionId" | "taskId"> & {
  kind: "message" | "action" | "purchase";
  agentId: string;
  scope: DaemonToolScope;
};

/** `deliveries` say whom it reaches with which words. Those of a draft alone do not. */
type AsksToDeliver = AskedFor & { deliveries: readonly string[]; sendsMessage: boolean };

/** The last time that the same was done, or that it may have been. */
function earlierDelivery(
  cards: readonly OwnerCard[],
  asked: AsksToDeliver,
): OwnerCard | "possible" | undefined {
  const { deliveries, sendsMessage } = asked;
  let sent: OwnerCard | undefined;
  const possible = new Set<string>();
  // Approval order matters. Only a later retry that the owner approved and that
  // succeeded settles an error or unknown outcome for the same address and text.
  for (const card of cards) {
    const isAlike = sendsMessage ? card.sendsMessage : isSame(card, asked);
    if (!isAlike || !shareOne(card.matches, deliveries)) continue;
    if (card.state === "approved") return "possible";
    if (isUnclear(card) || card.state === "refused") {
      // The final fingerprint includes the display name. Rely on it only on an
      // older ledger without the address-and-text fingerprints.
      const shared = deliveries.slice(0, -1).filter((key) => card.matches.includes(key));
      for (const key of shared.length ? shared : deliveries.slice(-1)) possible.add(key);
    } else if (card.state === "done") {
      if (!card.isAsked) {
        for (const key of card.matches) possible.delete(key);
      }
      if (!sent || card.since >= sent.since) sent = card;
    }
  }
  return possible.size ? "possible" : sent;
}

/**
 * An approved delivery clears the warning for that address, but only a delivery of the same words
 * can settle those words in `earlierDelivery`. An in-flight call can still arrive even after the
 * owner has approved another message.
 */
function uncertainAddress(cards: readonly OwnerCard[], addresses: readonly string[]): boolean {
  const uncertain = new Set<string>();
  for (const card of cards) {
    if (!card.addresses) continue;
    for (const address of card.addresses) {
      if (!addresses.includes(address)) continue;
      if (card.state === "approved") return true;
      if (isUnclear(card) || card.state === "refused") uncertain.add(address);
      if (!card.isAsked && card.state === "done") uncertain.delete(address);
    }
  }
  return uncertain.size > 0;
}

/**
 * What a card has to say of the tries before it. `wasDone`: the owner knew of that one when they
 * asked for this.
 */
function versionOf(
  shown: OwnerCard,
  tries: readonly OwnerCard[],
  wasDone: (other: OwnerCard) => boolean,
  about: Pick<AsksToDeliver, "deliveries" | "sendsMessage"> & { isStated: boolean },
): keyof CardVersions {
  const { deliveries, sendsMessage, isStated } = about;
  const sameText = isStated && earlierDelivery(tries, { ...shown, deliveries, sendsMessage });
  if (sameText === "possible") return "repeat";
  const names = shown.addresses?.filter((key) => !key.startsWith(SURE)) ?? [];
  const otherInDoubt = sendsMessage && uncertainAddress(tries, names);
  const says = { ...shown, matches: deliveries.slice(-1) };
  const isDoneSince = tries.some(
    (other) => other.state === "done" && !wasDone(other) && isSame(other, says),
  );
  if (sameText || isDoneSince) return otherInDoubt ? "doneAndOther" : "done";
  if (mayBeDone(shown, tries)) return "repeat";
  return otherInDoubt ? "earlierWarning" : "first";
}

/** A card as the owner sees it, and the exact reason, which their own words for it leave out. */
type ShownCard = { card: PluginMcpApproval; exact: string };

type Pending = ShownCard & {
  fromOwnerLine?: boolean;
  owner: DaemonToolOwner;
  files: ReviewedFiles | undefined;
  shown: OwnerCard;
  /** That this card waits, with what has become of an earlier one by now. */
  waiting(): PluginApprovalChange;
  /** Shows the card again if it has to say something else of the tries before it by now. */
  review(): void;
  current(): boolean;
  /** With the owner's answer, `keepAnswer` writes its receipt. Throws if a yes cannot be kept. */
  finish(
    outcome: PluginApprovalOutcome,
    showsMessageReasons?: boolean,
    keepAnswer?: () => void,
  ): void;
};

/** A turn that repeats a call can ask anew about what it was for. Everything else waits for another. */
const isNewVersion = (
  approved: OwnerCard | undefined,
  now: Pick<OwnerCard, "plugin" | "tool" | "sendsMessage">,
) =>
  approved !== undefined &&
  approved.sendsMessage === now.sendsMessage &&
  (now.sendsMessage || (approved.plugin === now.plugin && approved.tool === now.tool));

/** Writes out what a reader cannot see, so that nothing of it goes unnoticed. */
const visible = (text: string, unseen = HIDDEN_CONTROL_CHARS) =>
  text.replace(unseen, (hidden) =>
    hidden.replace(/[^]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );

export const shownLine = (text: string, fallback: string) =>
  visible(text).replace(LINE_BREAK_CHARS, " ").replace(/\s+/g, " ").trim() || fallback;

const ARGUMENT_TEXTS = defineLocaleCatalog<
  Record<"none" | "unnamed" | "empty" | "detail" | "also", string>
>({
  en: {
    none: "(no arguments)",
    unnamed: "A name",
    empty: "(none)",
    detail: "Detail",
    also: "Also",
  },
  "es-ES": {
    none: "(sin argumentos)",
    unnamed: "Un nombre",
    empty: "(nada)",
    detail: "Detalle",
    also: "Además",
  },
  "it-IT": {
    none: "(nessun argomento)",
    unnamed: "Un nome",
    empty: "(niente)",
    detail: "Dettaglio",
    also: "Inoltre",
  },
});

/**
 * The arguments as JSON and a line for each that is hidden, or nothing if a part of them would be
 * missing from it.
 */
function shownArguments(
  args: Record<string, unknown>,
  language: VoiceLocale,
  isOwnTool?: boolean,
): string | undefined {
  const texts = ARGUMENT_TEXTS[language];
  if (Object.keys(args).length === 0) return texts.none;
  const card = forCard(args, isOwnTool);
  if (!card) return;
  const text = visible(visible(JSON.stringify(card.shown)), /[\p{Zl}\p{Zp}]/gu);
  const hidden = card.hidden.map(
    ({ path, isWhole }) =>
      `${shownLine(path, texts.unnamed)}: ${isHiddenOnCard(isWhole, language)}`,
  );
  return [text, ...hidden].join("\n");
}

/**
 * All details, each on lines of its own, and then the arguments that they leave out. The further
 * lines of a value are set in, so that none of them can pass for another detail.
 */
function describeAction(
  { details, covers }: ActionDetails,
  args: Record<string, unknown>,
  language: VoiceLocale,
  isOwnTool?: boolean,
): string | undefined {
  const texts = ARGUMENT_TEXTS[language];
  const others = Object.entries(args).filter(([name]) => !covers.includes(name));
  const rest = others.length ? shownArguments(Object.fromEntries(others), language, isOwnTool) : "";
  if (rest === undefined) return;
  const shown = details(language).map(({ label, value }) => {
    const lines = visible(value.trim() || texts.empty).split(/\r\n|[\r\n\p{Zl}\p{Zp}]/u);
    const text = lines.length > 1 ? ["", ...lines].join("\n  ") : ` ${lines[0]}`;
    return `${shownLine(label, texts.detail)}:${text}`;
  });
  return [...shown, ...(rest ? [`${texts.also}: ${rest}`] : [])].join("\n");
}

/**
 * Bubbles approval-gated plugin MCP calls (every write under `ask`, or destructive and outside-world
 * calls under `allow_low_risk`) from a plugin subagent up to the owning session's native ActionApproval card.
 */
export class PluginApprovals {
  readonly #queuedDrafts = new Set<{ session: string; plugin: string; fingerprint: string }>();
  readonly #pending = new Map<string, Pending>();
  readonly #cards = new Map<string, OwnerCard[]>();
  /** What was stated for the calls that are being checked, so that no two of them use the same. */
  readonly #beingChecked = new Set<string>();
  readonly #closed = new Map<string, ClosedCard[]>();
  /** What the calls that are under way come to. */
  readonly #underWay = new WeakMap<OwnerCard, Promise<AllowedCallOutcome>>();
  /** When a card that was approved since went up. After a restart that is not known. */
  readonly #upAt = new WeakMap<OwnerCard, number>();
  /**
   * What each request with the card of a purchase has done, as whoever goes on with it later has to
   * know of that too: a helper with a late yes, or the request once it comes back.
   */
  readonly #ordering = new Map<string, RequestRecord<Acted>>();
  /** The orders that the owner was asked about, by their cards, for a yes in the conversation. */
  readonly #orders = new Map<string, OrderCard>();
  /** Who was told what the card of a purchase says that is not theirs. */
  readonly #orderKnownTo = new WeakMap<OpenCard, Set<string | undefined>>();
  /** The purchases that the owner is being asked about, each until its answer is on record. */
  readonly #openOrders = new Set<{
    scope: DaemonToolScope;
    order: PurchaseOrder;
    answered: Promise<PluginApprovalOutcome>;
  }>();
  /** The time of the last approval. No two have the same, so it is known which came first. */
  #approvedAt = 0;
  readonly #store: ApprovedCardStore;
  readonly #openStore: OpenCardStore;
  /** The cards of helpers that go on without the call that asked, or can. */
  readonly #open = new Map<string, OpenCard>();
  /** What each card that was put aside says of the tries before it, as the apps have it. */
  readonly #asideAs = new WeakMap<OpenCard, keyof CardVersions>();
  /** The attached files of such a card, which a restart does not keep. */
  readonly #openFiles = new WeakMap<OpenCard, ReviewedFiles>();
  /** What an earlier process noted as told. The daemon may have ended before the thread had it. */
  readonly #inherited = new WeakSet<NonNullable<OwnerCard["told"]>>();
  readonly #shutdown = new AbortController();
  readonly #unsubscribe: () => void;

  constructor(
    private readonly ledger: Ledger,
    private readonly onChange?: (change: PluginApprovalChange) => void,
    private readonly onCall?: CardOnCall,
    private readonly timeZone?: () => string | undefined,
    private readonly asides: {
      /** Whether the request of a card that was put aside is still the owner's and not stopped. */
      isKept?: (scope: DaemonToolScope) => boolean;
      /** Whether the request itself is over. */
      endedAs?: (dispatchId: string) => "withdrawn" | "unused" | undefined;
      /** The daemon stops, which takes the call of a card and not the card. */
      isStopping?: () => boolean;
      /** The owner approved a card whose call is over, so its helper has to make it again. */
      onApproved?: (approved: ApprovedAside) => void;
      /** The cards of a session changed without a call that would say so. */
      onChanged?: (sessionId: string) => void;
      /** Says for how long a yes of the owner in the conversation to this order stands, if any. */
      saidYes?: (order: OrderToJudge, signal: AbortSignal) => Promise<(() => boolean) | undefined>;
    } = {},
  ) {
    this.#store = new ApprovedCardStore(ledger.database);
    this.#openStore = new OpenCardStore(ledger.database);
    for (const card of this.#store.restore(Date.now())) {
      if (card.told?.by) this.#inherited.add(Object.assign(card.told, { isInDoubt: true }));
      this.#cards.set(card.sessionId, [...(this.#cards.get(card.sessionId) ?? []), card]);
      // The clock may have gone back since.
      this.#approvedAt = Math.max(this.#approvedAt, card.at);
    }
    this.#restoreOpen();
    this.#unsubscribe = onLegReadsWithdrawn(ledger.database, ({ threadId }) => {
      for (const card of [...this.#cards.values()].flat())
        if (card.told?.by && brainThreadId(card.sessionId, card.threadGeneration) === threadId)
          card.told.isInDoubt = true;
    });
  }

  close(): void {
    this.#unsubscribe();
    this.#shutdown.abort();
  }

  /**
   * What an earlier process left. A card that was up has lost its call and stays open. One whose
   * call nobody noted cannot be sent any more, and says so.
   */
  #restoreOpen() {
    for (const card of this.#openStore.all()) {
      const { shown, state } = card;
      if (!this.ledger.isCurrentGeneration(shown.sessionId, shown.threadGeneration)) {
        this.#openStore.forget(card);
        continue;
      }
      if (state === "closed") continue;
      if (state === "used") {
        // The approved cards have it from here on, as one that nobody knows the outcome of.
        if (shown.isPurchase) this.#noteCutOff(card);
        else this.#openStore.forget(card);
        continue;
      }
      if (shown.told?.by) this.#inherited.add(Object.assign(shown.told, { isInDoubt: true }));
      this.#open.set(shown.approvalId, card);
      this.#cards.set(shown.sessionId, [...(this.#cards.get(shown.sessionId) ?? []), shown]);
      this.#approvedAt = Math.max(this.#approvedAt, shown.at);
      if (state === "up" && card.call) this.#putAside(card);
    }
  }

  /**
   * A purchase stays on record, so that its request does not buy that twice. If Overseer ended while
   * a helper had its click, nobody knows whether it was made. Its result says so, and so does the
   * news of the cards.
   */
  #noteCutOff(card: OpenCard): void {
    const { asked, shown } = card;
    const worker = clickerOf(card);
    if (!worker || asked.click) return;
    this.#openStore.noteAsked(card, { click: "unclear" });
    if (this.ledger.subagents.get(worker)) this.#noteForHelper(worker, shown, "unknown");
    const approved = this.cards(shown.sessionId, shown.threadGeneration).find(
      ({ approvalId }) => approvalId === shown.approvalId,
    );
    if (!approved) return;
    approved.cutOff ??= "stop";
    delete approved.told;
    this.#save(approved);
  }

  /** Goes on, once the daemon runs, with what an earlier process left of these cards. */
  resumeOpen(): void {
    for (const card of this.#open.values())
      if (card.state === "approved") this.#passOnYes(card);
      else if (card.state === "up" && !card.call) this.#closeOpen(card, "unrepeatable");
    this.reviewOpen();
    // The device that has the conversation may be off, and the others show them as well.
    this.#reviewWaiting();
  }

  /** Has the helper make the call. A request that asked itself comes back by itself. */
  #passOnYes(card: OpenCard): void {
    if (isOwnCard(card)) return;
    const { scope, agentId, shown } = card;
    const { approvalId, sessionId, taskId, sendsMessage, isPurchase } = shown;
    const kind = sendsMessage ? "message" : isPurchase ? "purchase" : "action";
    this.asides.onApproved?.({ approvalId, sessionId, taskId, agentId, scope, kind });
  }

  #isKept = (card: OpenCard) =>
    this.ledger.isCurrentGeneration(card.shown.sessionId, card.shown.threadGeneration) &&
    this.asides.isKept?.(card.scope) !== false &&
    !this.#endedAs(card);

  /** A helper can make its call after the request is over. Nobody else makes one of the request's. */
  #endedAs = (card: OpenCard) =>
    isOwnCard(card) ? this.asides.endedAs?.(card.scope.dispatchId) : undefined;

  /** Those that wait for this owner although nothing here does, oldest first. */
  #asideFor(owner: DaemonToolOwner): OpenCard[] {
    return [...this.#open.values()].filter(
      (card) =>
        card.state === "aside" &&
        card.shown.sessionId === owner.sessionId &&
        cardHolder(card.scope) === cardHolder(owner) &&
        this.#isKept(card),
    );
  }

  /** Whether a card waits without holding up its lane, another card or an update. */
  isAside(approvalId: string): boolean {
    return this.#open.get(approvalId)?.state === "aside";
  }

  /** Whether its call is approved and has yet to be made. */
  isToRepeat(approvalId: string): boolean {
    const card = this.#open.get(approvalId);
    return card?.state === "approved" && this.#isKept(card);
  }

  /** Why a card is closed, for the owner who still has it before them. */
  closedBecause(approvalId: string): Words | undefined {
    const card = this.#openStore.get(approvalId);
    return card?.closed && whyClosed(card.closed, card.shown.sendsMessage);
  }

  /** Those of a helper that the owner has yet to answer, or whose call is yet to be made again. */
  openOf(agentId: string): readonly OwnerCard[] {
    return [...this.#open.values()].flatMap(({ agentId: by, state, shown }) =>
      by === agentId && (state === "aside" || state === "approved") ? shown : [],
    );
  }

  /**
   * Whether the owner has yet to answer a card of this helper, or it has yet to act on their yes. For
   * a request that asked itself, only the first: the yes is what it comes back for.
   */
  awaitsOwner(agentId: string): boolean {
    return [...this.#open.values()].some(
      (card) =>
        card.agentId === agentId &&
        (card.state === "up" ||
          ((card.state === "aside" || (card.state === "approved" && !isOwnCard(card))) &&
            this.#isKept(card))),
    );
  }

  /** Whether a card of a helper goes on without its call, or would if that ended now. */
  outlivesCall(agentId: string): boolean {
    return [...this.#open.values()].some((card) => card.agentId === agentId && !!card.call);
  }

  /** The work of a helper was changed or called off, and its cards with it. */
  withdrawOf(agentId: string): readonly OwnerCard[] {
    const those = this.openOf(agentId);
    for (const { approvalId } of those) this.closeAside(approvalId, "withdrawn");
    return those;
  }

  closeAside(approvalId: string, because: CardClosed): void {
    const card = this.#open.get(approvalId);
    if (card && card.state !== "up") this.#closeOpen(card, because);
  }

  /** Closes those whose request the owner has stopped or left since. */
  reviewOpen(): void {
    for (const card of this.#open.values())
      if (card.state !== "up" && !this.#isKept(card))
        this.#closeOpen(
          card,
          card.state === "approved" ? (this.#endedAs(card) ?? "withdrawn") : "withdrawn",
        );
  }

  /** Those of a request's own that it has yet to act on or to hear of. */
  ownCards(agentId: string): OwnCards {
    const cards = this.#openStore.untold(agentId);
    return {
      approved: cards.flatMap(({ state, shown: { approvalId, tool }, asked: { args } }) =>
        state === "approved" && args ? { approvalId, tool, args } : [],
      ),
      closed: cards.flatMap(({ closed: because, shown: { approvalId, tool } }) =>
        because ? { approvalId, tool, because } : [],
      ),
    };
  }

  /** The request is told of these now. */
  ownCardsTold({ approved, closed }: OwnCards): void {
    for (const { approvalId } of [...approved, ...closed]) this.#openStore.noteTold(approvalId);
  }

  /** Whether the owner approved something that the request has yet to do itself. */
  hasOwnToMake(agentId: string): boolean {
    return [...this.#open.values()].some((card) => this.#isToMake(agentId, card));
  }

  #isToMake = (agentId: string, card: OpenCard) =>
    card.agentId === agentId && card.state === "approved" && this.#isKept(card);

  /** The request was cut off, and is told again of what it has yet to do. False if that is nothing. */
  tellOwnAgain(agentId: string): boolean {
    if (!this.hasOwnToMake(agentId)) return false;
    this.#openStore.tellAgain(agentId);
    return true;
  }

  /**
   * The owner has added something to a request, so what it had asked them before that is closed. What
   * they have approved still stands.
   */
  withdrawOwn(dispatchId: string): void {
    this.#ordering.get(dispatchId)?.ownerAdded();
    this.#openStore.noteAddition(dispatchId);
    const asides = [...this.#open.values()].filter(
      (card) => card.agentId === ownWorker(dispatchId) && card.state === "aside",
    );
    for (const card of asides) this.#closeOpen(card, "withdrawn");
  }

  /** Keep the link to a call made elsewhere while this prompt was in flight. Its closed
   * card refuses a duplicate even if an addition has lifted the silent-owner rule. */
  ownApproval(request: OwnRequest, tool: string, args: unknown): string | undefined {
    const open = this.#ownLike(tool, args).find((card) => this.#isToMake(request.id, card));
    if (open) return open.shown.approvalId;
    return request.approved.find(
      (call) =>
        call.tool === tool &&
        fingerprint(call.args) === fingerprint(args) &&
        this.#openStore.get(call.approvalId)?.closed === "sent",
    )?.approvalId;
  }

  /**
   * An order that the owner approved for this request, from the shop that it asks about now. If it is
   * not just the same order, it can only be that one as the shop has it by now.
   */
  #orderToMake(agentId: string, { shop }: PurchaseOrder): OpenCard | undefined {
    return [...this.#open.values()].find((card) => {
      const { order } = card.asked;
      return order && isSameShop(order.shop, shop) && this.#isToMake(agentId, card);
    });
  }

  /** The record of a request, for the next one that does something for it. */
  #recordOf(scope: DaemonToolScope, progress?: () => RequestProgress): RequestRecord<Acted> {
    const { dispatchId } = scope;
    const kept = this.#ordering.get(dispatchId) ?? this.#ordersBefore(scope);
    if (!kept) return new RequestRecord(progress);
    const record = progress ? kept.seenBy(progress) : kept.afterAnswer();
    if (progress || !this.#ordering.has(dispatchId)) this.#ordering.set(dispatchId, record);
    return record;
  }

  /**
   * Lets others go on with this record. Once no card of its request is open and nobody has a click,
   * what is kept of the cards is enough to build it again.
   */
  #shareRecord(scope: DaemonToolScope, record: RequestRecord<Acted>): void {
    if (this.#ordering.has(scope.dispatchId)) return;
    const waiting = new Set([...this.#open.values()].map((card) => card.scope.dispatchId));
    for (const dispatchId of this.#ordering.keys())
      if (!waiting.has(dispatchId) && !this.#openStore.orders(dispatchId).some(hasClick))
        this.#ordering.delete(dispatchId);
    this.#ordering.set(scope.dispatchId, record);
  }

  /** What an earlier process left of the purchases that the owner has answered for this request. */
  #ordersBefore(scope: DaemonToolScope): RequestRecord<Acted> | undefined {
    const cards = this.#openStore.orders(scope.dispatchId);
    if (!cards.length) return;
    const record = new RequestRecord<Acted>();
    for (const card of cards) {
      const { state, closed, asked } = card;
      const isAnswered = state === "approved" || state === "used" || closed === "declined";
      if (!isAnswered) continue;
      if (closed || asked.isChanged) endApprovals(record);
      if (state !== "approved") record.add(this.#answeredOrder(card));
      if (asked.isBeforeAddition) record.ownerAdded();
    }
    return record;
  }

  /** The purchase of a card that the owner answered, as the request has it on record. */
  #answeredOrder(card: OpenCard): Acted {
    const { server, shown, asked, text } = card;
    const { plugin, tool, matches, approvalId, to = "" } = shown;
    const worker = clickerOf(card);
    const isUsed = card.state === "used";
    const isLeftOpen = isUsed && worker !== undefined && asked.click !== "settled";
    return {
      plugin,
      server,
      tool,
      by: worker,
      matches,
      isRead: false,
      args: undefined,
      state: isUsed ? "approved" : "declined",
      purchase: {
        order: { shop: "", price: "", ...asked.order, items: "" },
        shown: text?.card.args.summary ?? to,
        approvalId,
        worker,
        knownTo: new Set([worker]),
        compared: 0,
        mayBeClick: [],
        // An approval ends with Overseer. What its click came to stays open if nobody had said.
        ...(isUsed && !isLeftOpen && { isClosed: true }),
        ...(isLeftOpen && {
          outcome: "unclear",
          hadPlugins: this.ledger.subagents.get(worker)?.plugins ?? [],
        }),
      },
    };
  }

  /**
   * The cards of this request that the owner has yet to answer, or whose click is yet to be made, and
   * that can be of the same order. `waiting` by the shop and the total. `former` are from who asks now
   * and says what has changed: any of those from the same shop can be what the order was, unless
   * that is known to be `original`.
   */
  #openOrdersLike(
    { dispatchId }: DaemonToolScope,
    purchase: PurchaseOrder & { isChanged: boolean },
    agentId: string | undefined,
    original: OpenCard | undefined,
  ): { waiting: OpenCard | undefined; former: OpenCard[] } {
    const ofShop = ({ asked: { order } }: OpenCard) =>
      order !== undefined && isSameShop(order.shop, purchase.shop);
    const hasOriginal = original !== undefined && ofShop(original);
    const those = [...this.#open.values()].filter(
      ({ state, scope }) => state !== "up" && scope.dispatchId === dispatchId,
    );
    return {
      waiting: those.find(({ asked: { order } }) => order && mayBeSameOrder(order, purchase)),
      former: those.filter(
        (card) => purchase.isChanged && !hasOriginal && card.agentId === agentId && ofShop(card),
      ),
    };
  }

  /** As with an answer that comes in time: a no to an order, or a yes to one that has changed. */
  #endOrders({ dispatchId }: DaemonToolScope, record = this.#ordering.get(dispatchId)): void {
    if (record) endApprovals(record);
    for (const card of this.#open.values())
      if (
        card.state === "approved" &&
        card.shown.isPurchase &&
        card.scope.dispatchId === dispatchId
      )
        this.#closeOpen(card, "withdrawn");
  }

  /** The open cards that a request put up itself for just this call. */
  #ownLike(tool: string, args: unknown): OpenCard[] {
    return [...this.#open.values()].filter(
      ({ state, shown, asked }) =>
        state !== "up" &&
        shown.tool === tool &&
        asked.args !== undefined &&
        fingerprint(asked.args) === fingerprint(args),
    );
  }

  /** The owner's own words were enough for this call, so no card has to ask about it any more. */
  doneWithoutCard(sessionId: string, tool: string, args: unknown, request?: OwnRequest): void {
    for (const card of this.#ownLike(tool, args)) {
      if (!this.#isTogether(sessionId, card.shown.sessionId)) continue;
      this.#closeOpen(card, "sent");
      // This request has the tool result already. Other requests still need the news.
      if (request && card.agentId === request.id) {
        this.#openStore.noteTold(card.shown.approvalId);
        request.ends();
      }
    }
  }

  /** The end of a card that nobody can send any more. `keepAnswer` writes the receipt of a no. */
  #closeOpen(card: OpenCard, because: CardClosed, keepAnswer?: () => void) {
    const { shown, agentId } = card;
    const { approvalId, sessionId } = shown;
    // They said yes and take it for done, so it counts as approved with nothing come of it.
    const wasApproved = card.state === "approved";
    const since = Date.now();
    const isMoved = this.ledger.database
      .transaction(() => {
        keepAnswer?.();
        if (!this.#openStore.move(card, "closed", because)) return false;
        if (wasApproved) this.#store.add({ ...shown, state: "not_run", since });
        return true;
      })
      .immediate();
    this.#open.delete(approvalId);
    card.state = "closed";
    if (isMoved && wasApproved) Object.assign(shown, { state: "not_run", since });
    else
      this.#cards.set(
        sessionId,
        (this.#cards.get(sessionId) ?? []).filter((other) => other !== shown),
      );
    // A Reset or a deletion took it, and what it was about.
    if (!isMoved) return this.asides.onChanged?.(sessionId);
    const state = wasApproved ? "not_run" : because === "declined" ? "declined" : "withdrawn";
    if (state !== "not_run") {
      const { threadGeneration, at: upAt } = shown;
      const closed: ClosedCard = { threadGeneration, state, since, upAt };
      this.#closed.set(sessionId, [...(this.#closed.get(sessionId) ?? []), closed]);
    }
    if (!isOwnCard(card)) this.#noteForHelper(agentId, shown, state, because);
    this.#reviewWaiting();
    this.#report({ ...reported(shown), state });
    this.asides.onChanged?.(sessionId);
  }

  /**
   * Keeps a card so that it can outlive its call. The helper's own record has the call before the
   * owner can say yes. If it cannot be kept there, the card has none and ends with its call.
   */
  #addOpen(
    about: Omit<OpenCard, "salt" | "call" | "state" | "since"> & { account: string },
    call: Parameters<typeof cardCall>[1],
    noteCall: () => void,
    signIns?: Record<string, string>,
  ): OpenCard | undefined {
    const salt = crypto.randomUUID();
    const { shown } = about;
    const card: OpenCard = {
      ...about,
      asked: { ...about.asked, ...(signIns && { signIns: saltedSignIns(salt, signIns) }) },
      // Its own, as the conversation can go on in another thread while the call still has this one.
      scope: { ...about.scope },
      salt,
      account: cardAccount(salt, about.account),
      call: cardCall(salt, call),
      state: "up",
      since: shown.at,
    };
    const add = () => {
      this.#openStore.add(card);
      this.#open.set(shown.approvalId, card);
      return card;
    };
    try {
      return this.ledger.database
        .transaction(() => {
          noteCall();
          return add();
        })
        .immediate();
    } catch (error) {
      note("approval.unsaved", { error });
    }
    try {
      card.call = undefined;
      return add();
    } catch {
      return undefined;
    }
  }

  /** Its call is over. If that cannot be saved, a restart does the same with it. */
  #putAside(card: OpenCard) {
    try {
      this.#openStore.move(card, "aside");
    } catch (error) {
      note("approval.unsaved", { error });
    }
    card.state = "aside";
  }

  /** A card ends while its call still waits, which itself tells what became of it. */
  #dropOpen(card: OpenCard, because: CardClosed, keepAnswer?: () => void) {
    this.ledger.database
      .transaction(() => {
        keepAnswer?.();
        this.#openStore.move(card, "closed", because);
        if (isOwnCard(card)) this.#openStore.noteTold(card.shown.approvalId);
      })
      .immediate();
    card.state = "closed";
    this.#open.delete(card.shown.approvalId);
  }

  /** Keeps the no to a purchase whose card could not outlive its call, as it has to outlive a restart. */
  #keepDeclined(
    scope: DaemonToolScope,
    by: string | undefined,
    server: string,
    shown: OwnerCard,
    asked: AskedAs,
  ) {
    const agentId = by ?? ownWorker(scope.dispatchId);
    const card: OpenCard = {
      scope,
      agentId,
      server,
      shown,
      text: undefined,
      salt: "",
      account: "",
      call: undefined,
      asked,
      state: "up",
      since: shown.at,
    };
    try {
      this.#openStore.add(card);
      this.#dropOpen(card, "declined");
    } catch (error) {
      note("approval.unsaved", { error });
    }
  }

  /** The call that the owner approved is made. From here on that yes is used up. */
  #useOpen(
    card: OpenCard,
    message: OutgoingMessage | undefined,
    outcome: Promise<AllowedCallOutcome> | undefined,
    ownOutcome: Promise<OwnCallOutcome> | undefined,
  ): Reason | undefined {
    const { shown, scope, asked } = card;
    const seen = outcome ? {} : seenByOperator(ownOutcome, Date.now());
    const unkept = this.#keep({ ...shown, ...seen }, () => {
      if (!this.#openStore.move(card, "used")) return DOUBTS.unrecorded;
      const refusal = message && this.#claim(scope, message, asked, false, outcome);
      return refusal === DOUBTS.unrecorded ? refusal : undefined;
    });
    if (unkept) return unkept;
    card.state = "used";
    Object.assign(shown, seen);
    this.#open.delete(shown.approvalId);
    this.#followOwn(shown, ownOutcome);
    this.#follow(shown, outcome, (state) => this.#report({ ...reported(shown), state }));
    return undefined;
  }

  /**
   * Keeps whose click it is and whether it is settled if that was made. After a restart nothing else
   * says so.
   */
  #noteClick({ approvalId, worker: clickOf }: Click, click?: AskedAs["click"]) {
    const card = approvalId === undefined ? undefined : this.#openStore.get(approvalId);
    if (card && (card.asked.click !== click || card.asked.clickOf !== clickOf))
      this.#openStore.noteAsked(card, { click, clickOf });
  }

  #noteForHelper(
    agentId: string,
    shown: OwnerCard,
    state: WorkerCard["state"],
    closed?: CardClosed,
  ) {
    const { approvalId: id, sessionId, plugin, tool, sendsMessage, isPurchase, to } = shown;
    const { isAskedAnew, differs } = shown;
    const at = new Date().toISOString();
    this.ledger.subagents.noteOwnerCard(agentId, sessionId, {
      id,
      plugin,
      tool,
      at,
      state,
      sendsMessage,
      ...(sendsMessage && { saysWhatSentMeans: true }),
      ...(isPurchase && { isPurchase }),
      ...(to && { to }),
      ...(closed && { closed }),
      ...(isAskedAnew && { isAskedAnew }),
      ...(differs && { differs }),
    });
  }

  /** The request learned from the answer to its call that an earlier card of it is closed. */
  #heardOwn({ shown }: OpenCard) {
    this.#openStore.noteTold(shown.approvalId);
    if (shown.state !== "not_run") return;
    shown.told = { state: shown.state, at: Date.now() };
    this.#save(shown);
  }

  /** A new card has taken the place of one that was approved. Whoever is told of that hears it. */
  #noteAskedAnew(approvalId: string): void {
    const card = this.#openStore.get(approvalId);
    if (card?.state !== "closed") return;
    card.shown.isAskedAnew = true;
    this.#openStore.note(card);
    if (!isOwnCard(card)) this.#noteForHelper(card.agentId, card.shown, "not_run", card.closed);
  }

  /** What an open card has to say by now of the tries before it. */
  #versionOf({ shown, text }: OpenCard) {
    const { isStated, deliveries, knownAt } = text!;
    const wasDone = (other: OwnerCard) => other.since <= knownAt;
    const about = { deliveries, isStated, sendsMessage: shown.sendsMessage };
    return versionOf(shown, this.#before(shown), wasDone, about);
  }

  /** The card as it stands now, with when it was written. */
  #cardOf(open: OpenCard): ShownCard {
    const { shown, text } = open;
    const { card, versions } = text!;
    const { reason, exact, mayAlreadyBeSent } = versions[this.#versionOf(open)];
    const language = cardLanguage(this.ledger, shown.sessionId);
    const written = whenWritten(shown.at, this.timeZone?.())[language];
    const message = card.args.message && {
      ...card.args.message,
      ...(mayAlreadyBeSent && { mayAlreadyBeSent }),
      // After a restart there is nothing left to show of a file but its name.
      attachments: card.args.message.attachments.map(({ preview, ...file }) => ({
        ...file,
        ...(preview && this.#openFiles.has(open) && { preview }),
      })),
    };
    return {
      card: {
        ...card,
        expiresAt: shownUntil(),
        reason: `${reason} ${written}`,
        args: {
          ...card.args,
          ...(message && { message }),
        },
      },
      exact,
    };
  }

  /** What an owner answers of a card that no call waits for any more. */
  #answerable(card: OpenCard): Pending {
    const { shown, scope } = card;
    return {
      ...this.#cardOf(card),
      owner: scope,
      files: this.#openFiles.get(card),
      shown,
      waiting: () => ({
        ...reported(shown),
        state: "waiting",
        staysOpen: true,
        isAside: true,
        ...(shown.isPurchase && card.text && { order: card.text.card.args.summary }),
        ...mayRepeat(shown, this.#before(shown)),
      }),
      review() {},
      current: () => card.state === "aside" && this.#isKept(card),
      finish: (outcome, showsMessageReasons, keepAnswer) => {
        const record = shown.isPurchase && this.#ordering.get(scope.dispatchId);
        const declined = record && outcome !== "approved" && this.#answeredOrder(card);
        if (shown.isPurchase && (outcome !== "approved" || card.asked.isChanged || hasLook(record)))
          this.#endOrders(scope);
        if (outcome === "approved") this.#approveOpen(card, showsMessageReasons, keepAnswer);
        else this.#closeOpen(card, "declined", keepAnswer);
        if (declined) record.add(declined);
      },
    };
  }

  /** The order on a card. After a restart only the card itself still has it. */
  #orderOn(approvalId: string): OrderCard | undefined {
    const open = this.#open.get(approvalId);
    const known = this.#orders.get(approvalId);
    if (known || !open?.text || !open.asked.order) return known;
    const { text, shown, asked } = open;
    const order = { price: asked.order!.price, order: text.card.args.summary, at: shown.at };
    this.#orders.set(approvalId, order);
    return order;
  }

  /**
   * Whether the owner has said yes to just this order in the conversation. One yes is good for one
   * purchase of it: only what they said after they last answered for the same total can be one, as
   * the shop can be in other words by now.
   */
  async #saidYes(
    { sessionId, price, order }: OrderCard & { sessionId: string },
    signal: AbortSignal,
  ): Promise<boolean> {
    const isOfTotal = ({ to }: OwnerCard) => to?.startsWith(purchaseName({ price, shop: "" }));
    const approved = () =>
      [...this.#cards.values()]
        .flat()
        .filter((card) => card.isPurchase && card.state !== "waiting");
    // Their no outlives a restart, which the whole order on its card does not.
    const declined = () =>
      this.#openStore
        .declinedOrders()
        .flatMap(({ shown, asked: { order: of }, since: at }) =>
          of ? { at, approvalId: shown.approvalId, shop: of.shop, price: of.price } : [],
        );
    const since = () =>
      Math.max(
        0,
        ...approved().flatMap((card) => (isOfTotal(card) ? card.at : [])),
        ...declined().flatMap((one) => (one.price === price ? one.at : [])),
      );
    const answeredAt = since();
    const onCards = [
      ...approved().map(({ at, to }) => ({ at, text: `The owner approved an order: ${to}` })),
      ...declined().map((one) => {
        const whole = this.#orders.get(one.approvalId)?.order;
        const what = whole ? `this order:\n${whole}` : `an order: ${purchaseName(one)}`;
        return { at: one.at, text: `The owner declined ${what}` };
      }),
    ];
    for (const { at, order: text } of this.#orders.values())
      if (at !== undefined)
        onCards.push({ at, text: `A card with this order was shown:\n${text}` });
    const asked = { sessionId, order, since: answeredAt, onCards };
    const stands = await this.asides.saidYes?.(asked, signal).catch(() => undefined);
    return stands?.() === true && since() === answeredAt;
  }

  /** The owner has said or typed something, which can be their yes to an order that waits for it. */
  ownerSpoke(): void {
    const asides = [...this.#open.values()].filter(
      (card) => card.state === "aside" && this.#isKept(card),
    );
    const waiting = [...this.#pending.values(), ...asides.map((card) => this.#answerable(card))];
    for (const { shown } of waiting) if (shown.isPurchase) void this.#hearYes(shown);
  }

  /** Takes up their yes to the order on a card that waits, as if they had tapped it there. */
  async #hearYes({ approvalId, sessionId }: OwnerCard) {
    const waits = () => {
      const open = this.#open.get(approvalId);
      const card =
        [...this.#pending.values()].find(({ shown }) => shown.approvalId === approvalId) ??
        (open && open.state !== "up" ? this.#answerable(open) : undefined);
      return card?.current() ? card : undefined;
    };
    const order = this.#orderOn(approvalId);
    if (!order) return;
    if (!(await this.#saidYes({ ...order, sessionId }, this.#shutdown.signal))) return;
    const card = waits();
    if (!card) return;
    card.shown.isSaid = true;
    try {
      card.finish("approved");
    } catch (error) {
      delete card.shown.isSaid;
      note("approval.unsaved", { error });
    }
  }

  /** Keeps a yes for the call that the helper makes again. Nothing is sent here. */
  #approveOpen(card: OpenCard, showsMessageReasons?: boolean, keepAnswer?: () => void) {
    const { shown, text } = card;
    const now = Date.now();
    this.#approvedAt = Math.max(now, this.#approvedAt + 1);
    const yes = { state: "approved", at: this.#approvedAt, since: now } as const;
    this.ledger.database
      .transaction(() => {
        keepAnswer?.();
        if (!this.#openStore.move({ ...card, shown: { ...shown, ...yes } }, "approved"))
          throw new Error(cardRefusals.closed[cardLanguage(this.ledger, shown.sessionId)]);
        if (text?.remembers && showsMessageReasons)
          this.ledger.plugins.knownRecipients.add(shown.plugin, ...text.remembers);
      })
      .immediate();
    this.#upAt.set(shown, shown.at);
    Object.assign(shown, yes);
    Object.assign(card, {
      state: "approved",
      since: now,
      text: undefined,
      approved: text?.card.args.message ?? text?.card.args.summary,
    });
    this.#report({ ...reported(shown), state: "approved" });
    this.#reviewWaiting();
    this.asides.onChanged?.(shown.sessionId);
    this.#passOnYes(card);
  }

  /**
   * The same can have been under way in the moment in which the owner approved this card, as they can
   * ask for it in their own words as well. Their yes then counts for neither what has gone out or was
   * done nor what nobody knows of, because the card did not say so.
   */
  async #settleTwins(approvalId: string, signal: AbortSignal): Promise<void> {
    const shown = this.#open.get(approvalId)?.shown;
    if (shown?.state !== "approved") return;
    const twins = () =>
      this.#everywhere(shown.sessionId).filter(
        (other) =>
          other !== shown &&
          !this.#open.has(other.approvalId) &&
          other.plugin === shown.plugin &&
          (shown.sendsMessage || other.tool === shown.tool) &&
          other.matches.includes(shown.matches.at(-1)!),
      );
    for (const twin of twins())
      if (twin.state === "approved")
        await untilAborted(Promise.resolve(this.#underWay.get(twin)), signal).catch(() => {});
    const since = twins().filter((twin) => twin.since >= shown.since);
    if (since.some(({ state }) => state === "done")) this.closeAside(approvalId, "sent");
    else if (since.some(isUnclear)) this.closeAside(approvalId, "replaced");
  }

  /**
   * The open cards that ask about the same, or about this draft, on any device of the owner's. A
   * message is the same whichever tool sends it, but two actions can have the same arguments.
   */
  #openLike(session: string, asked: AskedFor): OpenCard[] {
    return [...this.#open.values()].filter(
      ({ state, shown }) =>
        state !== "up" &&
        this.#isTogether(session, shown.sessionId) &&
        (isSame(shown, asked) || (shown.sendsMessage && shareOne(shown.matches, asked.matches))),
    );
  }

  #current(owner: DaemonToolOwner, approvalId?: string): Pending | undefined {
    const live = this.#live(owner);
    if (live && (approvalId === undefined || live.card.approvalId === approvalId)) return live;
    const aside = this.#asideFor(owner).find(
      ({ shown }) => approvalId === undefined || shown.approvalId === approvalId,
    );
    return aside && this.#answerable(aside);
  }

  #live(owner: DaemonToolOwner): Pending | undefined {
    const pending = this.#pending.get(owner.sessionId);
    if (
      // The card itself knows whether its request survived a reconnect.
      pending &&
      cardHolder(pending.owner) === cardHolder(owner) &&
      pending.current()
    )
      return pending;
  }

  /** The one that an app shows in its own session: that of a call that waits, or else the oldest. */
  currentCard(owner: DaemonToolOwner): PluginMcpApproval | undefined {
    return this.#current(owner)?.card;
  }

  /** All that this owner can answer, in the order in which they come up. */
  cardsFor(owner: DaemonToolOwner): PluginMcpApproval[] {
    const live = this.#live(owner)?.card;
    return [
      ...(live ? [live] : []),
      ...this.#asideFor(owner).map((card) => this.#cardOf(card).card),
    ];
  }

  /** Only this card goes from an unlocked phone line to the owner's apps. */
  ownerOnLine(sessionId: string, cardId?: string): DaemonToolOwner | undefined {
    const pending = this.#pending.get(sessionId);
    if (pending?.fromOwnerLine && (cardId === undefined || pending.card.approvalId === cardId))
      return pending.owner;
  }

  /** Why a card waits, as exact as the worker hears it. */
  exactReason({ approvalId }: Pick<PluginMcpApproval, "approvalId">): string | undefined {
    const live = [...this.#pending.values()].find(({ card }) => card.approvalId === approvalId);
    const open = this.#open.get(approvalId);
    return live?.exact ?? (open?.text && this.#cardOf(open).exact);
  }

  /**
   * What the owner approved in this conversation and the card that is up now, oldest first. A Reset
   * leaves nothing of it.
   */
  cards(sessionId: string, threadGeneration: number): readonly OwnerCard[] {
    const cards = this.#cards.get(sessionId) ?? [];
    return cards.filter((card) => card.threadGeneration === threadGeneration);
  }

  /** Chat and work share a session. A new card only replaces history left behind by a Reset. */
  #addCard(card: OwnerCard) {
    const active = this.ledger.currentGenerations(card.sessionId);
    const kept = (this.#cards.get(card.sessionId) ?? []).filter((other) =>
      active.includes(other.threadGeneration),
    );
    this.#cards.set(card.sessionId, [...kept, card]);
  }

  /** Whether what the owner approved on a card of this request is still being done. */
  isActingOnCard(sessionId: string, taskId: string): boolean {
    return (this.#cards.get(sessionId) ?? []).some(
      (card) =>
        card.taskId === taskId && card.state === "approved" && !card.isAsked && !card.isUntracked,
    );
  }

  /** The conversation went on in another thread, where what was told in a tool result is missing. */
  goOn(sessionId: string, from: number, to: number): void {
    for (const card of this.cards(sessionId, from)) {
      card.threadGeneration = to;
      if (card.told?.by) this.#inherited.add(Object.assign(card.told, { isInDoubt: true }));
      // One that has closed still says why.
      const open = this.#open.get(card.approvalId) ?? this.#openStore.get(card.approvalId);
      if (!open) continue;
      // A yes makes the call for this scope, and so does a card that comes of it.
      open.scope.threadGeneration = open.shown.threadGeneration = to;
      this.#openStore.note(open);
    }
    for (const card of this.#closed.get(sessionId) ?? [])
      if (card.threadGeneration === from) card.threadGeneration = to;
  }

  /** The card that waits for the owner now, if it is for a worker of this task. */
  waitingFor(sessionId: string, taskId: string): readonly OwnerCard[] {
    return (this.#cards.get(sessionId) ?? []).filter(
      (card) => card.taskId === taskId && card.state === "waiting",
    );
  }

  /**
   * Since when it was known what came of all that the owner had approved for this task `by` then.
   * What is still being done counts as it stood then. Undefined if they had approved nothing.
   */
  outcomeKnownAt(
    sessionId: string,
    taskId: string | undefined,
    by = Date.now(),
  ): number | undefined {
    const known = (this.#cards.get(sessionId) ?? [])
      .filter((card) => card.taskId === taskId && card.state !== "waiting" && card.at <= by)
      .map(({ state, since }) => (state === "approved" ? by : Math.min(since, by)));
    return known.length ? Math.max(...known) : undefined;
  }

  /**
   * The cards, after forgetting what a cut took from the thread. A delivery that the thread has not
   * recorded yet stays in doubt: a waiting prompt keeps what it says of a card. One of an earlier
   * process that is not recorded never will be.
   */
  #checked(sessionId: string, threadGeneration: number): readonly OwnerCard[] {
    const cards = this.cards(sessionId, threadGeneration);
    if (!cards.some(({ told }) => told?.isInDoubt)) return cards;
    const records = this.ledger.brainTranscripts.transcripts.load(
      brainThreadId(sessionId, threadGeneration),
    );
    for (const card of cards) {
      if (!card.told?.isInDoubt) continue;
      const isKept = keepsDelivery(records, card.told.by!);
      if (isKept) delete card.told.isInDoubt;
      else if (isKept === false || this.#inherited.has(card.told)) {
        delete card.told;
        this.#save(card);
      }
    }
    return cards;
  }

  /**
   * Keeps that something is about to be done, with what `claim` writes, or says why it must not be.
   * Other tasks after a restart know of it only from here, so nothing may go out before this.
   */
  #keep(card: OwnerCard, claim: () => Reason | undefined): Reason | undefined {
    let refusal: Reason | undefined;
    try {
      this.ledger.database
        .transaction(() => {
          refusal = claim();
          // Takes back whatever was written beside it.
          if (refusal) throw new Error(refusal.exact);
          this.#store.add(card);
        })
        .immediate();
    } catch (error) {
      if (refusal) return refusal;
      note("approval.unsaved", { error });
      return DOUBTS.unrecorded;
    }
    return undefined;
  }

  /**
   * Keeps what has become of a card since it was approved. If it cannot be kept, the ledger still
   * has it as under way, so a new daemon says that nobody knows whether it went through.
   */
  #save(card: OwnerCard) {
    try {
      this.#store.update(card);
      const open = this.#open.get(card.approvalId);
      if (open) this.#openStore.note(open);
    } catch (error) {
      note("approval.unsaved", { error });
    }
  }

  /**
   * The work of a task was cut off, and what the owner had approved for it since then is told with
   * its outcome. The operator may not have read any of it.
   */
  cutOff({ sessionId, threadGeneration, taskId, since, cause }: CutOff) {
    for (const card of this.cards(sessionId, threadGeneration)) {
      if (card.taskId !== taskId || card.at < since || this.#isOwnYes(card)) continue;
      // It had ended for another reason, and the daemon only stopped before that was over.
      card.cutOff = cause === "stop" ? (card.cutOff ?? cause) : cause;
      delete card.told;
      this.#save(card);
    }
    this.#reviewWaiting();
  }

  /** The owner's yes for a call that the request has yet to make. It hears of that as it comes back. */
  #isOwnYes({ approvalId }: OwnerCard): boolean {
    const open = this.#open.get(approvalId);
    return open?.state === "approved" && isOwnCard(open);
  }

  #brief(card: OwnerCard, clock: Clock) {
    return ownerCardBrief(card, clock, this.#openStore.get(card.approvalId));
  }

  /**
   * What the operator has not heard about these cards. One that was done is left to the worker's
   * result unless the work was cut off or a previous attempt failed or is in doubt. What became
   * of the approvals in `toldBeside` is told beside this.
   */
  news(
    sessionId: string,
    threadGeneration: number,
    toldBeside?: ReadonlySet<string>,
  ): OwnerCardNews | undefined {
    const all = this.#checked(sessionId, threadGeneration);
    const updates = retriedMessages(all);
    const cards = all.filter(
      (card) =>
        (card.state !== "done" || card.cutOff || updates.has(card)) &&
        card.state !== card.told?.state &&
        !this.#isOwnYes(card),
    );
    if (!cards.length) return;
    const states = cards.map(({ state }) => state);
    const clock = clockIn(this.timeZone?.(), true);
    return {
      text: cards
        .map((card) => {
          const onCall = onCallBrief(this.onCall?.(card), card, clock);
          // The text beside this does not know the call.
          if (card.state !== "waiting" && toldBeside?.has(card.approvalId))
            return onCall && `About ${askedOn(card)}, which is told beside this:${onCall}`;
          const attempt = updates.get(card);
          const brief = this.#brief(card, clock);
          if (!attempt) return brief + onCall;
          if (attempt === "earlier") return `This was an earlier attempt. ${brief}${onCall}`;
          const later = card.cutOff
            ? "This later attempt had the same recipient and text."
            : "This later attempt with the same recipient and text was answered without an error.";
          const unknown =
            attempt === "both_possible"
              ? " The earlier outcome is still unknown, so both copies may have arrived."
              : "";
          return `${brief} ${later}${unknown}${onCall}`;
        })
        .filter(Boolean)
        .join("\n"),
      taskIds: cards.map(({ taskId }) => taskId),
      accepted: (by) => {
        const at = Date.now();
        // In doubt until the thread has it: a cut may already have passed while it was on its way.
        for (const [index, card] of cards.entries()) {
          card.told = { state: states[index]!, at, by, isInDoubt: true };
          this.#save(card);
        }
      },
    };
  }

  /**
   * The cards of the owner's whole conversation, on all of their devices, oldest first. A session
   * that is no part of it has its own.
   */
  #everywhere(sessionId: string): OwnerCard[] {
    return [...this.#cards.keys()]
      .filter((other) => this.#isTogether(sessionId, other))
      .flatMap((other) =>
        this.ledger
          .currentGenerations(other)
          .flatMap((generation) => this.cards(other, generation)),
      )
      .toSorted((one, other) => one.at - other.at);
  }

  #isTogether(sessionId: string, other: string): boolean {
    const { conversation } = this.ledger;
    return other === sessionId || (conversation.has(sessionId) && conversation.has(other));
  }

  /** A pending decision belongs to the owner, even if a worker found another draft ID. */
  #waiting(session: string, asked: AskedFor, message?: OutgoingMessage) {
    for (const { shown, card } of this.#pending.values()) {
      if (!this.#isTogether(session, shown.sessionId)) continue;
      if (isSame(shown, asked)) return true;
      const draft = card.args.message;
      if (
        message &&
        draft &&
        delivered(draft) === delivered(message) &&
        shareOne(recipientKeys(draft), recipientKeys(message))
      )
        return true;
    }
    // The owner has said yes to it, and only its helper is yet to send it.
    return this.#openLike(session, asked).some(({ state }) => state === "approved");
  }

  /** The cards that the owner may have approved before this one, on any of their devices. */
  #before(card: OwnerCard): OwnerCard[] {
    return this.#everywhere(card.sessionId).filter(
      (other) => other !== card && (card.state === "waiting" || other.at <= card.at),
    );
  }

  /** The owner approved a card, or it is known what became of one, or that nobody will say. */
  #reviewWaiting() {
    for (const up of this.#pending.values()) up.review();
    // Nothing waits for a card that was put aside, so nobody else would show it again.
    const sessions = new Set<string>();
    for (const card of this.#open.values()) {
      if (card.state !== "aside") continue;
      const version = this.#versionOf(card);
      if (version === this.#asideAs.get(card)) continue;
      this.#asideAs.set(card, version);
      sessions.add(card.shown.sessionId);
    }
    for (const sessionId of sessions) this.asides.onChanged?.(sessionId);
  }

  /** Notes what the call came to, once it is over, and tells of it. */
  #follow(
    card: OwnerCard,
    outcome: Promise<AllowedCallOutcome> | undefined,
    report: (state: AllowedCallOutcome) => void,
  ) {
    if (outcome) this.#underWay.set(card, outcome);
    void outcome?.then((state) => {
      Object.assign(card, { state, since: Date.now() });
      this.#save(card);
      report(state);
      if (state === "done") this.#closeTwins(card);
      for (const up of this.#pending.values())
        if (isSame(up.shown, card) && this.#everywhere(up.shown.sessionId).includes(card))
          this.#report(up.waiting());
      for (const open of this.#open.values())
        if (
          open.state === "aside" &&
          this.#isKept(open) &&
          isSame(open.shown, card) &&
          this.#everywhere(open.shown.sessionId).includes(card)
        )
          this.#report(this.#answerable(open).waiting());
      this.#reviewWaiting();
    });
  }

  /** The same for a tool of Overseer's own, whose end the operator sees itself. */
  #followOwn(card: OwnerCard, outcome: Promise<OwnCallOutcome> | undefined) {
    void outcome?.then((state) => {
      card.state = state;
      card.since = Date.now();
      if (card.told) card.told = { state, at: card.since };
      this.#save(card);
      if (state === "done") this.#closeTwins(card);
      this.#reviewWaiting();
    });
  }

  /** This was done, so no other card needs to ask about it. */
  #closeTwins(card: OwnerCard) {
    for (const open of this.#openLike(card.sessionId, {
      ...card,
      matches: card.matches.slice(-1),
    }))
      if (open.shown !== card) this.#closeOpen(open, "sent");
  }

  /**
   * What the owner approved outside this thread and it cannot know: what nobody knows the outcome
   * of, and what was approved in work that a new message or a Cancel ended.
   */
  elsewhere(sessionId: string, threadGeneration: number) {
    const clock = clockIn(this.timeZone?.(), true);
    return this.#everywhere(sessionId).flatMap((card, _, all) => {
      const isEnded = card.cutOff === "check" || card.cutOff === "cancel";
      const isHere = card.sessionId === sessionId && card.threadGeneration === threadGeneration;
      return !isHere &&
        card.state !== "waiting" &&
        (isEnded || (isUnclear(card) && !isSettled(card, all)))
        ? [
            {
              ...card,
              text: this.#brief(card, clock),
              isKnown: isKnown(card),
            },
          ]
        : [];
    });
  }

  /**
   * Whether the operator could not know how it stands with these cards when it wrote something at
   * `writtenAt`. What was done it learns from its worker.
   */
  unknownAt(sessionId: string, threadGeneration: number, writtenAt: number): boolean {
    return this.#checked(sessionId, threadGeneration).some(({ state, since, told }) => {
      if (since > writtenAt) return true;
      return state !== "done" && !(told?.state === state && told.at <= writtenAt);
    });
  }

  /** What a text of this conversation cannot say of the cards that were open when it was written. */
  changedSince(
    sessionId: string,
    threadGeneration: number,
    writtenAt: number,
  ): CardsChanged | undefined {
    const cards = this.cards(sessionId, threadGeneration);
    const waiting = cards.filter(({ state }) => state === "waiting");
    const closed = (this.#closed.get(sessionId) ?? []).filter(
      (card) => card.threadGeneration === threadGeneration && card.upAt <= writtenAt,
    );
    // What went out on the owner's own words was never on a card.
    const answered = cards.filter(
      (card) =>
        card.state !== "waiting" && !card.isAsked && (this.#upAt.get(card) ?? 0) <= writtenAt,
    );
    const now = [...closed, ...answered]
      .filter(({ since }) => since > writtenAt)
      .toSorted((one, other) => one.since - other.since)
      .map(({ state }) => state);
    if (!now.length) return;
    return {
      now,
      waits: {
        sameOne: waiting.some(({ since }) => since <= writtenAt),
        newOne: waiting.some(({ since }) => since > writtenAt),
      },
    };
  }

  /**
   * What has become of the cards in the owner's conversation since then, as it was reported at the
   * time, without what this call was told already.
   */
  outcomesSince(sessionId: string, since: number, callId: string): PluginApprovalChange[] {
    return this.#everywhere(sessionId).flatMap((card, index, cards) => {
      const state = CAME_TO.find((outcome) => outcome === card.state);
      if (!state || card.since < since || card.toldOnCall?.includes(callId)) return [];
      const { threadGeneration, approvalId, taskId, plugin, tool, sendsMessage } = card;
      const { to, addresses, isAsked } = card;
      const of = { sessionId: card.sessionId, threadGeneration, taskId, approvalId };
      const about = {
        ...of,
        plugin,
        tool,
        sendsMessage,
        ...(to && { to }),
        ...(addresses && { addresses }),
        ...(isAsked && { isAsked }),
      };
      return [{ ...about, state, ...mayRepeat(card, cards.slice(0, index)) }];
    });
  }

  /** The call has been told what became of the card. */
  toldOnCall({ sessionId, approvalId }: Pick<OwnerCard, "sessionId" | "approvalId">, id: string) {
    const card = this.#cards.get(sessionId)?.find((other) => other.approvalId === approvalId);
    if (!card || !CAME_TO.some((outcome) => outcome === card.state)) return;
    if (card.toldOnCall?.includes(id)) return;
    card.toldOnCall = [...(card.toldOnCall ?? []), id];
    this.#save(card);
  }

  /** The latest card for the same thing after this one, unless the owner did not approve it. */
  cardSince({ sessionId, approvalId }: Pick<OwnerCard, "sessionId" | "approvalId">) {
    const cards = this.#cards.get(sessionId) ?? [];
    const first = cards.find((card) => card.approvalId === approvalId);
    const last =
      first &&
      cards.findLast(
        (card) => card.threadGeneration === first.threadGeneration && isSame(card, first),
      );
    return last === first ? undefined : last;
  }

  /** Whether the card waits, or was approved and what came of that is not known yet. */
  isOpen({ sessionId, threadGeneration, approvalId }: PluginApprovalChange): boolean {
    return this.cards(sessionId, threadGeneration).some(
      (card) =>
        card.approvalId === approvalId && (card.state === "waiting" || card.state === "approved"),
    );
  }

  /** Reports the cards that wait for the owner again, for a call here on a new connection. */
  retellWaiting(sessionId: string): void {
    for (const [other, up] of this.#pending)
      if (this.#isTogether(sessionId, other)) this.#report(up.waiting());
    for (const change of this.asidesIn())
      if (this.#isTogether(sessionId, change.sessionId)) this.#report(change);
  }

  #report(change: PluginApprovalChange) {
    if (!this.#shutdown.signal.aborted) this.onChange?.(change);
  }

  /** The cards of these sessions that wait for the owner. */
  waitingIn = (sessionIds: ReadonlySet<string>): PluginApprovalChange[] =>
    [...this.#pending].flatMap(([sessionId, up]) =>
      sessionIds.has(sessionId) ? up.waiting() : [],
    );

  /** Those that wait on after their call was over, in these sessions or in all. */
  asidesIn(sessionIds?: ReadonlySet<string>): PluginApprovalChange[] {
    return [...this.#open.values()].flatMap((card) =>
      card.state === "aside" &&
      sessionIds?.has(card.shown.sessionId) !== false &&
      this.#isKept(card)
        ? this.#answerable(card).waiting()
        : [],
    );
  }

  /** An attached file of the card this owner has on screen now. */
  file(owner: DaemonToolOwner, approvalId: string, index: number): Uint8Array | undefined {
    return this.#current(owner, approvalId)?.files?.get(index);
  }

  bind(
    scope: DaemonToolScope,
    current: () => boolean,
    screen: (shown: ShownCall) => PluginApprovalScreen,
    refresh: () => void,
    options: {
      signal?: AbortSignal;
      fromOwnerLine?: boolean;
      /**
       * Whether the same owner still has this conversation. A worker can outlive the turn that
       * started it: the owner may still answer what it asked about, and it may still look up what
       * came of it. What it may do without asking ends with the turn.
       */
      ownerStays?: () => boolean;
      /**
       * Whether an owner who leaves the app can come back to this request. Its card then waits
       * for them, until it is answered, cancelled or expires. A watch call in the same
       * conversation shows no cards either, and does not end the wait.
       */
      ownerReturns?: () => boolean;
      /** Given while the request can go on after its run, once the owner has answered a card. */
      ownRequest?: () => OwnRequest | undefined;
      /** Whether what needs no card goes on although the turn is over. */
      goesOn?: () => boolean;
      /** Waits until no other request has a card up. If one has, it says so first. */
      turn?: (signal: AbortSignal, onQueued?: () => void) => Promise<void>;
      /**
       * The card that the owner approved after its call was over. This is for the helper to make
       * just that call again, and for nothing else that needs a card.
       */
      repeats?: string;
      /** How far the request has come. A follow-up of Overseer's own does nothing twice. */
      progress?: () => RequestProgress;
      /**
       * Given if a message can go without a card because the owner asked for it. It is called as the
       * job is handed over, and says later what the request itself leaves in doubt.
       */
      ownerAsks?: (asked: JobAsked) => AskedCheck;
      /** Whether the owner's words ask for this call, in a follow-up that brings no new ones. */
      isInRequest?: (tool: string, args: unknown, signal: AbortSignal) => Promise<boolean>;
    } = {},
    /** The calls of this request that may have done something, or that the owner declined. */
    acted = this.#recordOf(scope, options.progress),
    /** What the owner asked for in the job of the worker that this is for. */
    asked?: AskedByOwner,
    /** What that worker was told to do. A click says little without it. */
    job?: string,
  ): PortableMcpCallAuthorization {
    const madeEarlier = (call: ToolOfServer) =>
      call.tool.annotations?.readOnlyHint === true
        ? []
        : acted
            .earlier()
            .filter(
              ({ what }) =>
                isOf(call)(what) && what.state !== "not_run" && what.state !== "refused",
            );
    const callsSoFar = () => acted.all().map(({ what }) => what);
    /**
     * The messages of earlier runs of which nobody knows whether they arrived, if this call sends one
     * with the same plugin. That can be the same message with another punctuation, which only who
     * sends it can tell. So it is told first, and sends once it has looked. Without a look the owner
     * decides. Whether an error leaves that open, such as a timeout, only its words tell. Who is told
     * of one judges that, and needs no card to correct what the plugin refused.
     */
    const openSends = ({ plugin, server, sends }: LimitedCall) => {
      const open = !sends
        ? []
        : acted
            .earlier()
            .flatMap(({ what }) =>
              what.sends &&
              what.plugin === plugin &&
              what.server === server &&
              (isUnclear(what) || what.state === "refused")
                ? [what]
                : [],
            );
      const untold = open.filter(({ toldAt }) => toldAt === undefined);
      const since = Math.max(...open.map(({ toldAt = 0 }) => toldAt));
      const hasLooked = callsSoFar()
        .slice(since)
        .some((what) => what.isRead && what.plugin === plugin && what.state === "done");
      return { open, untold, isUnseen: open.some(isUnclear) && !untold.length && !hasLooked };
    };
    const isOfOrder =
      options.repeats !== undefined && this.#openStore.get(options.repeats)?.shown.isPurchase;
    /**
     * The approved card that this run came back for. All that leads to the last click of a purchase
     * goes on as in any other run.
     */
    const repeatsHere = (purchase?: object) =>
      isOfOrder && !purchase ? undefined : options.repeats;
    const approvedPurchase = (approvalId: string) =>
      acted
        .all()
        .find(({ what }) => what.state === "approved" && what.purchase?.approvalId === approvalId);
    const hasBought = () =>
      acted.some(({ state, purchase }) => state === "approved" && purchase !== undefined);
    /**
     * What an approval of a purchase is still good for. What the question about a purchase says, how
     * it is handed over and which calls need a card all go by this. `open` says nothing of whether the
     * click was made. It is `used` once who had it may have clicked and ended without settling that.
     */
    const standingOf = ({ state, purchase }: Acted): "open" | "used" | "ended" | undefined => {
      if (state !== "approved" || !purchase) return;
      const isSpent = acted.some((call) => call.spends === purchase && call.state !== "not_run");
      if (purchase.isClosed || purchase.isLookedAfter || isSpent) return "ended";
      return purchase.outcome === "unclear" ? "used" : "open";
    };
    const holds = (what: Acted) => standingOf(what) === "open";
    /** The purchases that a job may go on after, because the owner said so knowing of them. */
    const acceptedBy = ({ plugin, by }: { plugin: string; by?: string | undefined }) =>
      callsSoFar().flatMap((what) =>
        what.plugin === plugin && what.by === by ? (what.accepts ?? []) : [],
      );
    /**
     * Whether nobody can tell if a call would pay for something once more, and then the purchases
     * whose outcome is open. That is so once a look has begun or the request is over. It is also so in
     * the plugin that a click can have been made with, once the job that had the approval has ended
     * its turn without a result that settles it. It is not so for a job whose approval is yet to be
     * used, nor for one that the owner let go on. With `named` it says whether it would still be so
     * after the owner's yes to a card that names those, so a card promises just what a yes gives.
     */
    const mayPayTwice = (call: LimitedCall, named: readonly Click[] = []): Click[] | undefined => {
      const { plugin, tool, arguments: args, by, browses } = call;
      if (
        !hasBought() ||
        isCodingThreadCall(call, tool.name, args) ||
        isHarmless(tool.annotations) ||
        onlyScrolls(tool.name, args)
      )
        return;
      if (
        acted.some((what) => what.purchase?.worker === by && !what.purchase?.outcome && holds(what))
      )
        return;
      const approved = callsSoFar().flatMap(({ state, purchase }) =>
        purchase && state === "approved" ? purchase : [],
      );
      // What cannot open a shop, and was not used for the purchase either, pays for nothing there.
      if (!browses && !approved.some((click) => mayBeMade(click, plugin))) return;
      const accepted = new Set([...acceptedBy(call), ...named]);
      const purchases = approved.filter((click) => !accepted.has(click));
      // From a look on, any browser counts and not only the plugins that the click can be made with.
      const unclear = purchases.filter(
        (click) =>
          (click.outcome === "unclear" || click.isLookedAfter === "this") &&
          mayBeMade(click, click.isLookedAfter ? undefined : plugin),
      );
      const isOver =
        (!current() && !(isOfOrder && options.goesOn?.())) ||
        purchases.some(
          ({ isLookedAfter, outcome }) =>
            isLookedAfter === "this" || (isLookedAfter && outcome !== "clear"),
        );
      return isOver || (unclear.length && !openingOf(tool.name, args)) ? unclear : undefined;
    };
    /**
     * That they need not see what a helper sends any more is about the message that it had for them.
     * If they approved a card of it that was not settled when they said so, that one can be out, so
     * another needs their yes as well.
     */
    const showsNext: PortableMcpCallAuthorization["showsNext"] = ({ by, plugin, tool }) =>
      by !== undefined &&
      !asked?.seesFirst &&
      this.#store.showsNext({
        by,
        plugin: shownLine(plugin, "plugin"),
        tool: shownLine(tool.name, "tool"),
        taskId: scope.taskId,
      });
    /** Why a call needs more than the plugin's own access here. */
    const limitOf = (call: LimitedCall) => {
      // It is compared with the card that they approved, also where full access would not ask.
      if (repeatsHere() && call.tool.annotations?.readOnlyHint !== true) return "repeats";
      const args = fingerprint({ args: call.arguments });
      const same = madeEarlier(call).findLast(({ what }) => what.matches.includes(args));
      const { open, isUnseen } = openSends(call);
      if (isUnseen || (same?.repeat === "unclear" && !open.includes(same.what))) return "unclear";
      if (mayPayTwice(call)) return "may_pay_twice";
      if (asked?.seesFirst || showsNext(call)) return "sees_first";
      // They can have let this job go on already, although it could pay again.
      if (acted.isOwnerSilent && !acceptedBy(call).length) return "silent";
    };
    const authorize: PortableMcpCallAuthorization = async ({
      plugin,
      server,
      tool,
      arguments: toolArgs,
      attached = [],
      permissionTier,
      decision,
      isCardForFollowUp,
      message,
      author,
      by,
      files,
      details,
      isOwnTool,
      ownArgs,
      isOneOfSeveral,
      browses,
      sends,
      purchase,
      subject,
      refuse,
      withdrawDraft,
      account: signIn,
      signIns,
      noteCall,
      answered,
      goesAsAsked,
      requestChanged,
      onCard,
      onQueued,
      outcome: callOutcome,
      errorSaid,
      ownOutcome,
      signal: callSignal,
    }) => {
      const destructive =
        tool.annotations?.readOnlyHint !== true && tool.annotations?.destructiveHint !== false;
      const session = scope.sessionId;
      const signals: AbortSignal[] = [this.#shutdown.signal];
      if (options.signal) signals.push(options.signal);
      if (callSignal) signals.push(callSignal);
      const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
      const thread = isCodingThreadCall({ plugin, server }, tool.name, toolArgs);
      const withMessage = message !== undefined;
      const outlivesTurn =
        thread || withMessage || decision !== "allow" || tool.annotations?.readOnlyHint === true;
      const valid = () =>
        !signal.aborted && (current() || (outlivesTurn && options.ownerStays?.() === true));
      const thisCall = { plugin, server, tool, arguments: toolArgs, by, browses, sends };
      const exactCall = {
        plugin,
        server,
        tool: tool.name,
        arguments: toolArgs,
        files: attached.map(({ content }) => content),
        // What the plugin says that the call is about, as an ID in it can stand for something else by now.
        // An order says all of that in its arguments.
        ...(details && !purchase && { details: details.details("en") }),
      };
      const unclearBefore = () => (purchase || isOwnTool ? undefined : mayPayTwice(thisCall));
      /**
       * What the card says about that, and what a yes to those words lets the job go on after. A yes to
       * a message sends that message and allows nothing else, so its card says nothing of it.
       */
      const paysTwice = (): { says: Reason; accepts?: readonly Click[] } | undefined => {
        const unclear = message ? undefined : unclearBefore();
        if (!unclear?.length) return unclear && { says: mayPayAgain };
        // Cards by the plugin's own access hold for each call.
        const goesOn = permissionTier === "full_access" && !mayPayTwice(thisCall, unclear);
        const orders = unclear.map(({ order }) => ({
          items: shownLine(order.items, "something"),
          price: shownPurchase(order),
        }));
        return {
          says: mayBeBought(orders, goesOn ? shownLine(plugin, "plugin") : undefined),
          ...(goesOn && { accepts: unclear }),
        };
      };
      const to = message ? recipients(message) : purchase && purchaseName(purchase);
      const matches = matchesOf(subject, message, toolArgs);
      const asksFor = {
        plugin: shownLine(plugin, "plugin"),
        tool: shownLine(tool.name, "tool"),
        matches,
      };
      // A new task, a renamed contact or another send tool does not undo a delivery.
      // A saved draft ID alone is insufficient: the owner may have changed the text.
      const deliveries = message && subject ? matches.slice(1) : matches;
      const addresses = message ? recipientKeys(message).map(fingerprint) : [];
      const asks = { ...asksFor, deliveries, sendsMessage: withMessage };
      const said =
        message && author?.sources !== "kept-out" ? { said: deliveredInWords(message) } : {};
      /**
       * What was stated can say the same as an earlier message to them in other words. Code cannot
       * tell, so whoever judges it gets all that went out to them or may have.
       */
      const sentBefore = () =>
        message && asked && !asked.fromDraft
          ? this.#everywhere(session).filter(
              (card) => mayBeOut(card) && shareOne(card.addresses ?? [], addresses),
            )
          : [];
      // What was done once can be asked for anew, but not by the words that it was done for.
      // Without a statement, check other words too only against a fresh request since the last
      // delivery to this person.
      const beforeRequest = (cards: readonly OwnerCard[]): OwnerCard | "card" | undefined => {
        const earlier = earlierDelivery(cards, asks);
        if (earlier === "possible") return "card";
        if (earlier) {
          const isRecent = !message && Date.now() - earlier.since < REPEAT_MS;
          return isRecent || earlier.taskId === scope.taskId ? "card" : earlier;
        }
        if (!message || !asked?.fromDraft) return;
        if (uncertainAddress(cards, addresses)) return "card";
        let latest: OwnerCard | undefined;
        for (const card of cards) {
          if (!card.addresses || !shareOne(card.addresses, addresses)) continue;
          if (card.state === "done" && (!latest || card.since >= latest.since)) latest = card;
        }
        return latest;
      };
      const own = [...matches, fingerprint({ args: toolArgs })];
      const record = (
        state: "approved" | "declined",
        card?: { approvalId: string; args: { summary: string } },
        accepts?: readonly Click[],
      ) => {
        const isRead = tool.annotations?.readOnlyHint === true;
        if (isRead && state === "declined") return;
        const isScroll = onlyScrolls(tool.name, toolArgs);
        // Once a look has begun, any answer ends every earlier approval.
        if (purchase && (state === "declined" || purchase.isChanged || hasLook(acted)))
          this.#endOrders(scope, acted);
        const opens = purchase || message || isRead ? undefined : openingOf(tool.name, toolArgs);
        const canPay =
          !purchase && !isOwnTool && !thread && !isScroll && !isHarmless(tool.annotations);
        const held = canPay
          ? callsSoFar().filter((what) => what.purchase?.worker === by && holds(what))
          : [];
        // Before a look, code cannot tell the click from the calls that lead to it.
        const spent = hasLook(acted) ? held[0] : undefined;
        const call: Acted = {
          plugin,
          server,
          tool: tool.name,
          by,
          matches: own,
          ...(purchase && {
            purchase: {
              order: purchase,
              shown: card?.args.summary ?? "",
              approvalId: card?.approvalId,
              worker: purchase.worker,
              knownTo: new Set([purchase.worker]),
              compared: 0,
              mayBeClick: [],
            },
          }),
          ...(accepts && { accepts }),
          ...(action && !isRead && { asked: action.of.map(actionKey) }),
          ...(spent && { spends: spent.purchase }),
          isRead: isRead || isScroll,
          ...(sends && { sends, errorSaid }),
          ...(opens && { opens }),
          args: toolArgs,
          state,
        };
        acted.add(call);
        if (state === "approved" && !opens)
          for (const { purchase: click } of held) {
            click!.mayBeClick.push(call);
            this.#noteClick(click!);
          }
        if (state === "approved")
          void callOutcome?.then((cameTo) => {
            call.state = cameTo;
            // The turn can be over by then. Without a click it said nothing of the purchase.
            for (const { purchase: click } of held) if (!mayBeMade(click!)) delete click!.outcome;
          });
      };
      let doubt: Reason | undefined;
      const stated = message && asked?.match(message, plugin, toolArgs);
      const askedAs: AskedAs = {
        ...(message && stated?.asked && { key: fingerprint(claimKey(stated.asked, message)) }),
        ...(asked?.fromDraft && { fromDraft: true }),
        ...(purchase && { order: { shop: purchase.shop, price: purchase.price } }),
        ...(purchase?.isChanged && { isChanged: true }),
      };
      const action = message
        ? undefined
        : asked?.matchAction({ plugin, server, tool: tool.name, isOneOfSeveral }, toolArgs);
      const actionKey = ({ asked: one }: { asked: StatedAction }) =>
        fingerprint({
          request: scope.taskId,
          plugin,
          server,
          tool: tool.name,
          stated: statedValues(one),
        });
      /** What the owner asked for once is done once in a request, whatever a worker fills in. */
      const claims = (action?.of ?? []).map((one) =>
        Array.from({ length: one.times }, (_, nth) => ({
          nth,
          id: fingerprint({ stated: actionKey(one), nth }),
        })),
      );
      /** For each statement that the call can belong to, the first of its times that is still free. */
      const firstFree = () => {
        const held = new Set([
          ...this.#beingChecked,
          ...this.#everywhere(session).flatMap(({ state, matches: of }) =>
            state === "not_run" ? [] : of,
          ),
        ]);
        return claims.map((times) => times.find(({ id }) => !held.has(id)));
      };
      const freeClaims = () => firstFree().flatMap((claim) => claim ?? []);
      const withClaims = () => [...freeClaims().map(({ id }) => id), ...matches];
      /** The card tells the owner for whom this person was taken, and nothing else is in doubt. */
      let settlesRecipient = false;
      const whyNot = (
        outcome: Exclude<PluginApprovalOutcome, "approved">,
        approvalId: string | undefined,
      ) => {
        if (request && outcome === "aside") return ownAside(approvalId!);
        if (!purchase || !hasBought()) return refusals[outcome];
        const ended = outcome === "declined" && !acted.some(holds) ? NO_APPROVAL_HOLDS : "";
        return `${refusals[outcome]}${ended} ${BOUGHT_BEFORE}`;
      };
      const draft = subject && { session, plugin: asksFor.plugin, fingerprint: matches[0]! };
      using _ = { [Symbol.dispose]: () => draft && this.#queuedDrafts.delete(draft) };
      const shownAction = () => {
        const language = cardLanguage(this.ledger, session);
        return details
          ? describeAction(details, toolArgs, language, isOwnTool)
          : shownArguments(toolArgs, language, isOwnTool);
      };
      const request = ownArgs && !by ? options.ownRequest?.() : undefined;
      const account = ownArgs ? OWN_ACCOUNT : signIn;
      /** The card that the owner approved after its call was over, if this may be that call again. */
      const repeats =
        repeatsHere(purchase) ??
        (request &&
          (this.ownApproval(request, tool.name, ownArgs) ??
            (purchase && this.#orderToMake(request.id, purchase)?.shown.approvalId)));
      const repeatedCard = () => (repeats ? this.#openStore.get(repeats) : undefined);
      const wasClosed = repeatedCard()?.closed;
      const settle = (
        outcome: PluginApprovalOutcome,
        card?: Pick<PluginMcpApproval, "approvalId">,
        isAsked?: true,
        why = outcome === "approved" ? "" : whyNot(outcome, card?.approvalId),
      ) => {
        const approved = outcome === "approved";
        // Only the call that this happened to is told so, and not what the worker tries after it.
        const before = wasClosed ? undefined : repeatedCard();
        const unsent = before && notSent("en", { ...before.shown, closed: before.closed });
        const refusal = unsent ? `${unsent}. ${why}` : why;
        // An answer on a card was already recorded synchronously as the owner gave it.
        if (approved && (!card || isAsked)) record("approved");
        if (!approved) refuse?.(refusal);
        // A send stopped in the queue has no displayed card. A different card, including
        // one on another device, can still need that same draft or have sent it already.
        if (
          withdrawDraft &&
          draft &&
          ((outcome === "withdrawn" && card) ||
            (this.#queuedDrafts.has(draft) && outcome === "over")) &&
          ![...this.#queuedDrafts].some(
            (other) =>
              other !== draft &&
              this.#isTogether(session, other.session) &&
              other.plugin === draft.plugin &&
              other.fingerprint === draft.fingerprint,
          ) &&
          !this.#everywhere(session).some(
            (other) =>
              other.approvalId !== card?.approvalId &&
              other.plugin === asksFor.plugin &&
              other.matches.includes(draft.fingerprint) &&
              other.state !== "not_run" &&
              other.state !== "refused",
          )
        )
          withdrawDraft();
        if (decision === "require_approval")
          answered?.({
            outcome,
            ...(card && { approvalId: card.approvalId }),
            ...(to && { to }),
            ...(isAsked && { isAsked }),
            ...(doubt && { doubt: doubt.exact }),
            says: isAsked
              ? `The owner had asked for exactly this ${withMessage ? `message${to ? ` to ${quotedLabel(to)}` : ""}` : "action"} themselves, so they were shown no card.`
              : !approved
                ? refusal
                : withMessage
                  ? `The owner was shown a card with this exact message${to ? ` to ${quotedLabel(to)}` : ""} and approved it there.`
                  : purchase
                    ? "The owner approved just this order."
                    : "The owner was shown a card for this call and approved it there.",
          });
        return approved;
      };
      /** What the owner approved and this run is to send, or why it is not that. */
      let instead: Reason | undefined;
      if (repeats) {
        await this.#settleTwins(repeats, signal);
        if (!valid()) return settle("over");
        if (repeatedCard()?.closed === "sent")
          return settle("over", undefined, undefined, SENT_MEANWHILE);
      }
      /** Whether it is another version of what they approved, and not something else. */
      const isAnew =
        repeats !== undefined &&
        isNewVersion(repeatedCard()?.shown, { ...asksFor, sendsMessage: withMessage });
      const repeated = repeats ? this.#open.get(repeats) : undefined;
      const signedInWith = repeated?.asked.signIns;
      const signedInNow =
        signedInWith && ((await signIns?.now(Object.keys(signedInWith), signal)) ?? {});
      if (repeated?.state === "approved" && valid()) {
        const { agentId, salt, shown, call } = repeated;
        const isCall =
          (request?.id ?? by) === agentId &&
          call === cardCall(salt, exactCall) &&
          !purchase?.isChanged;
        const isAccount =
          account !== undefined &&
          cardAccount(salt, account) === repeated.account &&
          isDeepStrictEqual(signedInNow && saltedSignIns(salt, signedInNow), signedInWith);
        const isSaid = matches.at(-1) === shown.matches.at(-1);
        if (isCall && isAccount && isSaid) {
          const unkept = this.#useOpen(repeated, message, callOutcome, ownOutcome);
          if (unkept) return settle("over", undefined, undefined, unkept.exact);
          record("approved", {
            approvalId: shown.approvalId,
            args: { summary: shownAction() ?? "" },
          });
          return settle("approved", shown);
        }
        if (isAnew) {
          const now = message ?? shownAction();
          instead = !isAccount
            ? otherAccount
            : now === undefined
              ? undefined
              : notAsApproved(repeated.approved, now);
          if (isAccount && repeated.approved !== undefined && now !== undefined)
            shown.differs = whatDiffers(repeated.approved, now);
          this.#closeOpen(repeated, isAccount ? "changed" : "account");
          if (request) this.#heardOwn(repeated);
        }
      }
      if (repeatsHere(purchase) && decision === "require_approval" && !isAnew)
        return settle("over", undefined, undefined, ONLY_THIS_CALL);
      // Two jobs of one request can come to the same order at once. One card answers both.
      for (const open of purchase ? this.#openOrders : []) {
        if (open.scope.dispatchId !== scope.dispatchId || !mayBeSameOrder(open.order, purchase!))
          continue;
        const came = await untilAborted(open.answered, signal).catch(() => undefined);
        if (!valid()) return settle("over");
        if (came === "aside") return settle(came, undefined, undefined, ASIDE_FOR_ANOTHER);
        if (came && came !== "approved" && came !== "declined" && came !== "withdrawn")
          return settle(came);
      }
      const purchases = purchase ? acted.all().filter(({ what }) => what.purchase) : [];
      // A no stands. An approval that no longer holds answers nothing, so the owner is asked again.
      const alike = purchases.filter(
        ({ what }) =>
          standingOf(what) !== "ended" && mayBeSameOrder(what.purchase!.order, purchase!),
      );
      // Two orders can cost the same. The click that waits for who asks comes before any other.
      const last =
        alike.findLast(({ what: { purchase: click } }) => {
          return click!.handed === "waits" && click!.worker === purchase!.worker;
        }) ??
        alike.findLast(({ what }) => shareOne(what.matches, own)) ??
        alike.at(-1);
      if (last && !last.hasOwnerAdded && valid()) {
        const { state, matches: approved } = last.what;
        const click = last.what.purchase!;
        const used = standingOf(last.what) === "used" ? ` ${USED_UP}` : "";
        const isTheirs = click.worker === purchase!.worker;
        const hasSeenIt = click.knownTo.has(purchase!.worker);
        click.knownTo.add(purchase!.worker);
        if (isTheirs && click.handed === "waits" && !used && !purchase!.isChanged) {
          click.handed = "given";
          this.#noteClick(click);
          answered?.({
            outcome: "approved",
            ...(click.approvalId && { approvalId: click.approvalId }),
            says: "The owner approved this order on a card before.",
            handedOver: click.shown,
          });
          return true;
        }
        const isReworded = !shareOne(approved, own);
        const { isChanged } = purchase!;
        const mustShow = isChanged && isTheirs && click.handed !== undefined;
        const isShown = isReworded && hasSeenIt;
        if (!isChanged || !(isShown || (mustShow && click.compared >= COMPARES))) {
          if (mustShow) click.compared++;
          const why =
            state === "declined"
              ? whyNot(state, undefined)
              : isTheirs
                ? APPROVED_BEFORE + (used || STILL_STANDS)
                : NOT_YOUR_CLICK + used + (click.handed ? WAS_HANDED : used ? "" : CAN_BE_HANDED);
          if (mustShow && click.handed === "waits" && !used) refuse?.(compared(click.shown));
          else refuse?.(isReworded || mustShow ? why + inOtherWords(click.shown) : why);
          return false;
        }
      }
      const asker = request?.id ?? by;
      const { waiting, former = [] } = purchase
        ? this.#openOrdersLike(scope, purchase, asker, repeated)
        : {};
      if ([waiting, ...former].some((card) => card?.state === "approved"))
        return settle("busy", undefined, undefined, ORDER_APPROVED);
      // As with one that they have answered, a change counts once who says so knows what it was.
      if (waiting && !former.includes(waiting)) {
        const knownTo = this.#orderKnownTo.get(waiting) ?? new Set();
        if (!purchase!.isChanged || !knownTo.has(by)) {
          this.#orderKnownTo.set(waiting, knownTo.add(by));
          const { approvalId, matches: before } = waiting.shown;
          const why = waiting.agentId === asker ? whyNot("aside", approvalId) : ASIDE_FOR_ANOTHER;
          const words = shareOne(before, own) ? "" : inOtherWords(waiting.text!.card.args.summary);
          return settle("aside", undefined, undefined, why + words);
        }
      }
      // A click that was handed over ends once who has it asks about another order.
      for (const { what } of purchases)
        if (what.purchase!.handed && what.purchase!.worker === purchase!.worker)
          what.purchase!.isClosed = true;
      const same = purchase
        ? undefined
        : madeEarlier({ plugin, server, tool }).findLast(({ what }) => shareOne(what.matches, own));
      const { open: openBefore, untold, isUnseen } = openSends(thisCall);
      if (untold.length && valid()) {
        for (const what of untold) what.toldAt = callsSoFar().length;
        refuse?.(mayHaveArrived(untold));
        return false;
      }
      if (
        same?.repeat === "unasked" &&
        !openBefore.includes(same.what) &&
        !(thread && same.what.state === "declined") &&
        valid()
      ) {
        const { state } = same.what;
        refuse?.(
          state === "declined"
            ? `This request already asked the owner for exactly this, so they were not asked again. ${BECAME.declined}`
            : `This request already made exactly this call, so it was not made again. ${BECAME[state]}`,
        );
        return false;
      }
      if (decision === "allow") {
        if (tool.annotations?.readOnlyHint !== true && this.#waiting(session, asksFor, message))
          return settle("busy");
        if (!valid() && (signal.aborted || !options.goesOn?.())) return settle("over");
        // A look can have begun since the pool asked whether this needs a card.
        return unclearBefore()
          ? settle("over", undefined, undefined, AFTER_PURCHASE)
          : settle("approved");
      }
      if (stated?.findsOut && repeatsHere() === undefined && valid()) {
        refuse?.(stated.findsOut());
        return false;
      }
      // In a silent follow-up too, the plugin's own access holds for what their words ask for.
      if (
        isCardForFollowUp &&
        !stated &&
        !action &&
        limitOf(thisCall) === "silent" &&
        (await options.isInRequest?.(
          tool.name,
          { plugin, ...(job && { job }), arguments: message ?? toolArgs },
          signal,
        ))
      ) {
        if (!valid() || limitOf(thisCall) !== "silent") return settle("over");
        if (this.#waiting(session, asksFor, message)) return settle("busy");
        return settle("approved", undefined, true);
      }

      // A card for this one would not stop the other, and the owner would get both for one request.
      const free = firstFree();
      const isChecking = ({ id }: { id: string }) => this.#beingChecked.has(id);
      if (claims.some((times, one) => !free[one] && times.some(isChecking)))
        return settle("busy", undefined, undefined, BEING_CHECKED);

      const { threadGeneration } = scope;
      const { plugin: safePlugin, tool: safeTool } = asksFor;
      const safeServer = shownLine(server, "server");
      const approvalId = pluginApprovalPrefix + crypto.randomUUID();
      const about = {
        sessionId: session,
        threadGeneration,
        taskId: scope.taskId,
        approvalId,
        plugin: safePlugin,
        tool: safeTool,
        sendsMessage: withMessage,
        ...(purchase && { isPurchase: true as const }),
        ...(to && { to }),
        ...(message && {
          addresses: [...addresses, ...sureKeys(asksFor, subject, message)],
        }),
      };
      // What it did before, or after they had their answer, the card says.
      if (requestChanged) doubt = DOUBTS.hasAdded;
      else if (stated && asked?.wantsToSee(stated)) doubt = DOUBTS.wantedToSee;
      else if (message && showsNext({ by, plugin, tool })) doubt = DOUBTS.approvedOne;
      else if (permissionTier !== "ask" && asked && (stated || action) && !same) {
        let stillCurrent: (() => boolean) | undefined;
        doubt = stated ? stated.differs : action!.differs;
        if (action && tool.annotations?.destructiveHint === true) doubt ??= DOUBTS.pluginDestroys;
        const previous = beforeRequest(this.#everywhere(session));
        const confirmed = previous === "card" ? undefined : previous;
        if (stated && asked.fromDraft && author?.sources === "kept-out") doubt = DOUBTS.isPrivate;
        const [claim] = freeClaims();
        const proposed = stated
          ? stated.asked
          : {
              action: action!.of[0].asked,
              args: toolArgs,
              ...(action!.needsCheck && { needsCheck: true as const }),
              nth: claim?.nth ?? 0,
            };
        if (proposed && (stated || claim) && (!doubt || stated?.unproven) && previous !== "card") {
          if (claim) this.#beingChecked.add(claim.id);
          const before = sentBefore();
          const other = await asked
            .doubt(proposed, signal, confirmed?.since, before)
            .catch(() => DOUBTS.nobodyCompared);
          // What follows runs in one go until the call or its card holds the claim.
          if (claim) this.#beingChecked.delete(claim.id);
          if (typeof other === "function") stillCurrent = other;
          if (typeof other === "object") doubt ??= other;
          else if (stillCurrent && !stillCurrent()) doubt = DOUBTS.hasAdded;
          else if (sentBefore().some((card) => !before.includes(card))) doubt = DOUBTS.anotherWent;
          else settlesRecipient = !!stated?.unproven;
        }
        // A message that they asked for then has its usual card.
        doubt ??= message ? unclearBefore() && reviewMessage : paysTwice()?.says;
        // The owner's words do not outlast the request that they started.
        if (!doubt && !current() && !options.goesOn?.()) doubt = DOUBTS.requestOver;
        if (!doubt && this.#waiting(session, asksFor, message)) return settle("busy");
        if (!doubt) {
          const tries = this.#everywhere(session);
          const earlier = beforeRequest(tries);
          // A delivery during the check invalidates the decision too.
          if (
            (earlier &&
              (earlier !== confirmed || !stillCurrent || confirmed?.taskId === scope.taskId)) ||
            mayBeDone(asksFor, tries)
          )
            doubt = action ? DOUBTS.doAgain : DOUBTS.sendAgain;
        }
        // Their no holds for the call and for what was stated, whatever changes about the other.
        const isDeclined = (what: Acted) =>
          what.state === "declined" &&
          isOf({ plugin, server, tool })(what) &&
          shareOne(
            [...(what.asked ?? []), ...what.matches],
            [...action!.of.map(actionKey), ...own],
          );
        if (!doubt && action && acted.some(isDeclined)) doubt = DOUBTS.saidNo;
        if (!doubt && action && !freeClaims().length) doubt = DOUBTS.triedOnce;
        if (!doubt) {
          const now = Date.now();
          this.#approvedAt = Math.max(now, this.#approvedAt + 1);
          const change = { ...about, isAsked: true } as const;
          const times = { at: this.#approvedAt, since: now };
          const sent: OwnerCard = {
            ...change,
            matches: withClaims(),
            ...said,
            ...times,
            state: "approved",
          };
          doubt = this.#keep(sent, () =>
            message ? this.#claim(scope, message, askedAs, true, callOutcome) : undefined,
          );
          if (!doubt) {
            this.#addCard(sent);
            this.#reviewWaiting();
            this.#follow(sent, callOutcome, (state) => {
              // The worker reports an action that was done.
              if (message || cameToNothing(state)) this.#report({ ...change, state });
            });
            goesAsAsked?.(stillCurrent);
            return settle("approved", { approvalId }, true);
          }
        }
      }
      const summary = message ? "(shown as a message)" : shownAction();
      const display: ShownCall = { summary: summary ?? "", ...(message && { message }) };
      const look = (): PluginApprovalScreen => {
        const now = screen(display);
        return now === "no_screen" && options.ownerReturns?.() ? "ready" : now;
      };
      const toAnswer = () => ({
        approvalId,
        ...(to && { to }),
        needsRequest: !!purchase || !!paysTwice(),
      });
      // What was done before they asked for this, the owner knew. While it waits its turn, more can be.
      const knownAt = Date.now();
      // Two jobs can come to the same order here, and one answer of the owner is for both.
      const answer = Promise.withResolvers<PluginApprovalOutcome>();
      const upOrder = purchase && { scope, order: purchase, answered: answer.promise };
      if (upOrder) this.#openOrders.add(upOrder);
      using closing = new DisposableStack();
      closing.defer(() => {
        if (upOrder) this.#openOrders.delete(upOrder);
        answer.resolve("withdrawn");
      });
      const order = purchase && { price: purchase.price, order: display.summary };
      /** They were told of this order and said yes to it, so it needs no card and no screen. */
      const isSaid =
        !!order &&
        !!this.asides.saidYes &&
        (await this.#saidYes({ ...order, sessionId: session }, signal));
      const wasDone = new Set(this.#everywhere(session).filter(({ state }) => state === "done"));
      if (options.turn && !isSaid)
        await options.turn(signal, () => {
          if (draft) this.#queuedDrafts.add(draft);
          onQueued?.(toAnswer());
        });
      // This one is put aside at once, so it does not take the place of another card.
      const isAgain = repeats !== undefined;
      const ready = isSaid ? "ready" : this.#pending.has(session) && !isAgain ? "busy" : look();
      // A job that goes on after a hang-up learns that the owner has no screen, not that it is over.
      if (!signal.aborted && ready !== "ready") return settle(ready);
      if (!valid())
        return settle("over", undefined, undefined, unclearBefore() ? AFTER_PURCHASE : undefined);

      const waitingAlike = new Set([
        ...this.#openLike(session, asksFor),
        // What the card says can come out otherwise for the same call.
        ...(ownArgs ? this.#ownLike(tool.name, ownArgs) : []).filter(({ shown: other }) =>
          this.#isTogether(session, other.sessionId),
        ),
        ...former,
      ]);
      if ([...waitingAlike].some(({ state }) => state === "approved"))
        return settle("busy", undefined, undefined, APPROVED_ALREADY);

      /** How long this call waits. A card that can stay goes on without it. */
      const waitsUntil =
        Date.now() +
        (options.ownerReturns?.()
          ? RETURN_APPROVAL_LIFETIME_MS
          : message || display.summary.length > SHORT_APPROVAL_SUMMARY
            ? LONG_APPROVAL_TTL_MS
            : APPROVAL_TTL_MS);
      /** Whose card it is, and what lets the call be made again, if that can be. */
      const keeper = request
        ? { agentId: request.id, noteCall: request.begins }
        : by && noteCall && { agentId: by, noteCall: () => noteCall(approvalId) };
      const canStay = keeper && account && !options.fromOwnerLine && options.ownerReturns?.();
      const candidate: PluginMcpApproval = {
        state: "pending",
        taskId: scope.taskId,
        approvalId,
        expiresAt: canStay ? shownUntil() : waitsUntil,
        tool: "plugin_mcp_call",
        args: {
          plugin: safePlugin,
          server: safeServer,
          mcpTool: safeTool,
          destructive,
          ...display,
        },
        reason: "",
      };
      const language = cardLanguage(this.ledger, session);
      const reasons: Reason[] = [];
      const foremost = instead ?? (message && doubt);
      if (foremost) reasons.push(foremost);
      if (!message || !foremost) {
        const bought = purchases.filter(({ what }) => what.state === "approved");
        if (bought.length)
          reasons.push(boughtBefore(bought.map(({ what }) => shownPurchase(what.purchase!.order))));
        reasons.push(
          message
            ? reviewMessage
            : purchase
              ? orderWaits(shownPurchase(purchase))
              : isOwnTool
                ? ownToolWaits(destructive)
                : pluginWaits({
                    plugin: safePlugin,
                    tool: safeTool,
                    tier: permissionTier,
                    destructive,
                    reachesOut: tool.annotations?.openWorldHint === true,
                    doubt,
                  }),
        );
        if (isUnseen) reasons.push(statedRepeat(true, false));
        else if (same) reasons.push(same.what.state === "declined" ? declinedBefore : doneBefore);
        if (doubt) reasons.push(askedBut(doubt));
      }
      if (settlesRecipient && stated?.unproven)
        reasons.push(remembersRecipient(stated.unproven.to));
      // Last, so that whatever else the card has to say cannot take its place.
      const twice = paysTwice();
      if (twice && !together(reasons).exact.includes(twice.says.exact)) reasons.push(twice.says);
      const saysRepeat = (done: boolean) =>
        stated || action ? [statedRepeat(!!stated, done)] : same ? [] : [approvedRepeat(done)];
      // A different message needs a warning in the reason alone. The repeat flag tells
      // the app to say that this very message may already have been sent.
      const warnsOfEarlier = message
        ? [earlierMessage(addresses.length === 1 ? to : undefined)]
        : [];
      const showing = (more: readonly Reason[], isRepeat: boolean): ShownCard | undefined => {
        const whole = together([...reasons, ...more]);
        const { data: card } = pluginMcpApprovalSchema.safeParse({
          ...candidate,
          ...(isRepeat &&
            message && {
              args: { ...candidate.args, message: { ...message, mayAlreadyBeSent: true } },
            }),
          reason: whole[language],
        });
        return card && Buffer.byteLength(JSON.stringify(card)) <= MAX_CARD_BYTES
          ? { card, exact: whole.exact }
          : undefined;
      };
      // Each can be due while the card is up, so all have to fit.
      const inAllVersions = (): Record<keyof CardVersions, ShownCard> | undefined => {
        const first = showing([], false);
        const repeat = showing(saysRepeat(false), true);
        const done = showing(saysRepeat(true), true);
        const earlierWarning = showing(warnsOfEarlier, false);
        const doneAndOther = showing([...saysRepeat(true), ...warnsOfEarlier], true);
        if (!first || !repeat || !done || !earlierWarning || !doneAndOther) return;
        return { first, repeat, done, earlierWarning, doneAndOther };
      };
      const cards = inAllVersions();
      if (!cards) return settle("unshowable");

      const since = Date.now();
      const shown: OwnerCard = {
        ...about,
        matches: withClaims(),
        ...said,
        at: since,
        since,
        state: "waiting",
      };
      const isStated = Boolean(stated || action);
      const open = canStay
        ? this.#addOpen(
            {
              scope,
              agentId: keeper.agentId,
              server,
              shown,
              text: {
                card: cards.first.card,
                versions: versionsOf(cards),
                isStated,
                deliveries,
                knownAt,
                ...(settlesRecipient && stated && { remembers: toRemember(stated) }),
              },
              account,
              asked: { ...askedAs, ...(request && { args: ownArgs }) },
            },
            exactCall,
            keeper.noteCall,
            signIns?.known(),
          )
        : undefined;
      if (open && purchase) this.#shareRecord(scope, acted);
      if (open && files) this.#openFiles.set(open, files);
      // Nobody could repeat its call, so it lasts as long as this one waits.
      if (canStay && !open?.call)
        for (const { card } of Object.values(cards)) card.expiresAt = waitsUntil;
      if (isAgain && !open?.call) {
        if (open) this.#dropOpen(open, "unrepeatable");
        return settle("over", undefined, undefined, NOT_KEPT);
      }
      for (const other of waitingAlike) {
        this.#closeOpen(other, "replaced");
        if (other.agentId === request?.id) this.#heardOwn(other);
      }
      const version = () => {
        const kind = { deliveries, sendsMessage: withMessage, isStated };
        return cards[versionOf(shown, this.#before(shown), (other) => wasDone.has(other), kind)];
      };
      const standing = (state: PluginApprovalChange["state"]): PluginApprovalChange => ({
        ...about,
        ...(state === "waiting" && {
          ...(open?.call ? { staysOpen: true } : { expiresAt: waitsUntil }),
          ...(message && { message: messageOnCard(message, author) }),
          ...(order && { order: order.order }),
        }),
        ...(shown.isSaid && { isSaid: true }),
        state,
        ...mayRepeat(shown, this.#before(shown)),
      });
      const report = (state: PluginApprovalChange["state"]) => this.#report(standing(state));
      // It asks because they had said nothing. Once they do, on a call, the request has to read that
      // instead of waiting here. A worker reads nothing of it, so its card stays.
      const wasSilent = acted.isOwnerSilent;
      const lost = (): PluginApprovalOutcome | undefined => {
        if (!valid() || (wasSilent && !acted.isOwnerSilent)) return "withdrawn";
        if (Date.now() >= waitsUntil && open?.call) return "aside";
        if (Date.now() >= waitsUntil)
          return screen(display) === "no_screen" && options.ownerReturns?.()
            ? "away"
            : "unanswered";
        const now = look();
        if (now === "ready") return undefined;
        if (now === "outdated_app" && options.ownerReturns?.()) return now;
        return now === "busy" ? "withdrawn" : "screen_lost";
      };
      if (order) this.#orders.set(approvalId, { ...order, ...(!isSaid && { at: since }) });
      if (isAgain && open && !isSaid) {
        this.#putAside(open);
        this.#addCard(shown);
        onCard?.(toAnswer());
        refresh();
        report("waiting");
        // Only the first card of the turn is for what they had approved.
        if (!wasClosed) this.#noteAskedAnew(repeats);
        return settle("aside", candidate);
      }
      const outcome = await new Promise<PluginApprovalOutcome>((resolve) => {
        let settled = false;
        const finish: Pending["finish"] = (result, showsMessageReasons, keepAnswer) => {
          if (settled) return;
          const yes: Partial<OwnerCard> = {};
          if (result === "approved") {
            const now = Date.now();
            this.#approvedAt = Math.max(now, this.#approvedAt + 1);
            Object.assign(yes, { state: result, at: this.#approvedAt, since: now });
            // Without an outcome to wait for, the operator makes the call itself and sees it.
            if (!callOutcome) {
              const { told, ...seen } = seenByOperator(ownOutcome, now);
              Object.assign(yes, seen, !shown.cutOff && { told });
            }
            // Before the call can start, so that a stop from here on cannot lose it.
            const unkept = this.#keep({ ...shown, ...yes }, () => {
              keepAnswer?.();
              if (open) this.#openStore.move(open, "used");
              if (stated && settlesRecipient && showsMessageReasons)
                asked?.approved(stated, plugin);
              const refusal = message && this.#claim(scope, message, askedAs, false, callOutcome);
              // The device it was asked on may have left. The card's own record then stands alone.
              return refusal === DOUBTS.unrecorded ? refusal : undefined;
            });
            if (unkept)
              throw new Error(
                {
                  en: `Nothing was done, and the card stays open. ${unkept.exact}`,
                  "es-ES": `No se ha hecho nada. La tarjeta sigue abierta. ${unkept["es-ES"]}`,
                  "it-IT": `Non ho fatto nulla. La scheda è ancora aperta. ${unkept["it-IT"]}`,
                }[language],
              );
            if (open) this.#open.delete(approvalId);
          } else if (result === "aside" && open) this.#putAside(open);
          else if (open)
            this.#dropOpen(
              open,
              result === "declined" || result === "withdrawn" ? result : "unrepeatable",
              keepAnswer,
            );
          else {
            keepAnswer?.();
            if (purchase && result === "declined")
              this.#keepDeclined(scope, by, server, shown, askedAs);
          }
          settled = true;
          clearInterval(timer);
          signal.removeEventListener("abort", withdraw);
          if (result === "approved" || result === "declined") {
            // A yes allows what the card said, and nothing that it did not.
            const saysTwice =
              result === "approved" && twice && pending.card.reason.includes(twice.says[language]);
            record(result, candidate, saysTwice ? twice.accepts : undefined);
          }
          if (this.#pending.get(session) === pending) {
            this.#pending.delete(session);
          }
          // It still waits for the owner, only not in the way of anything else.
          if (result === "aside") {
            resolve(result);
            if (!this.#shutdown.signal.aborted) refresh();
            return;
          }
          if (result === "approved") {
            this.#upAt.set(shown, since);
            Object.assign(shown, yes);
          } else {
            // Record a refusal before handing control back to any other worker.
            if (result === "declined" && message)
              this.#claim(scope, message, askedAs, false, Promise.resolve("not_run"));
            this.#cards.set(
              session,
              (this.#cards.get(session) ?? []).filter((card) => card !== shown),
            );
            const closed: ClosedCard = {
              // The conversation can have gone on in another thread while it waited.
              threadGeneration: shown.threadGeneration,
              state: result,
              since: Date.now(),
              upAt: since,
            };
            this.#closed.set(session, [...(this.#closed.get(session) ?? []), closed]);
          }
          resolve(result);
          if (this.#shutdown.signal.aborted) return;
          refresh();
          report(result);
          if (result !== "approved") return;
          this.#reviewWaiting();
          this.#followOwn(shown, ownOutcome);
          this.#follow(shown, callOutcome, report);
        };
        const withdraw = () => {
          const isStopping =
            this.#shutdown.signal.aborted ||
            signal.reason === RESTARTING ||
            this.asides.isStopping?.() === true;
          finish(open?.call && isStopping ? "aside" : "withdrawn");
        };
        const timer = setInterval(() => {
          const reason = lost();
          if (reason) finish(reason);
        }, 100);
        timer.unref?.();
        const pending: Pending = {
          owner: scope,
          fromOwnerLine: options.fromOwnerLine,
          ...version(),
          files,
          shown,
          waiting: () => standing("waiting"),
          review: () => {
            const next = version();
            if (next.card === pending.card) return;
            Object.assign(pending, next);
            refresh();
          },
          current: () => lost() === undefined,
          finish,
        };
        if (isSaid) {
          this.#addCard(shown);
          shown.isSaid = true;
          try {
            return finish("approved");
          } catch (error) {
            note("approval.unsaved", { error });
            return finish("withdrawn");
          }
        }
        this.#pending.set(session, pending);
        this.#addCard(shown);
        onCard?.(toAnswer());
        signal.addEventListener("abort", withdraw, { once: true });
        refresh();
        report("waiting");
      });
      const isApproved = settle(outcome, candidate);
      if (outcome !== "aside") request?.ends();
      answer.resolve(outcome);
      return isApproved;
    };
    return Object.assign(authorize, {
      takesAsked: options.ownerAsks !== undefined,
      askedByOwner: () => asked,
      showsNext,
      forThisRun: (stated: JobAsked = {}, toldTo?: string) => {
        const ofRun = acted.forThisRun();
        const check = options.ownerAsks?.(stated);
        // That they want to see it first holds as well where nothing can go without a card for its words.
        const doubt =
          check?.doubt ?? (stated.see_first ? async () => DOUBTS.nobodyCompared : undefined);
        const own =
          doubt &&
          new AskedByOwner(stated, doubt, this.ledger.plugins.knownRecipients, this.timeZone?.());
        return Object.assign(
          this.bind(scope, current, screen, refresh, options, ofRun, own, toldTo),
          {
            jobBegan(plugins: readonly string[]) {
              check?.begin?.(plugins);
            },
          },
        );
      },
      handOver: ({
        approvalId,
        from,
        to,
        isClear,
      }: Parameters<NonNullable<PortableMcpCallAuthorization["handOver"]>>[0]) => {
        const held = approvedPurchase(approvalId);
        if (!held) return NO_SUCH_PURCHASE;
        if (held.hasOwnerAdded)
          return "The owner has said something since that approval, so it cannot be handed over. Ask them again.";
        const click = held.what.purchase!;
        const ended =
          "That approval no longer holds for any job, so there is nothing to hand over. That click needs a new card.";
        const standing = standingOf(held.what);
        if (standing === "ended") return ended;
        const used = standing === "used" && USED_UP;
        if (click.handed)
          return `That approval was handed over before, which can be done only once. ${used || "Its click is for the job that got it then, and for no other."}`;
        if (used) return used;
        if (click.worker !== from)
          return "That approval is another job's. Only that job can hand it over.";
        if (isClear === false && mayBeMade(click)) return CLICK_LEFT_OPEN;
        return () => {
          click.worker = to;
          click.handed = "waits";
          // Who had it said that they had not made the click.
          click.mayBeClick = [];
          delete click.outcome;
          // Until they take it up, nothing can have been it.
          this.#noteClick(click, "settled");
        };
      },
      turnEnded: ({ worker, isClear }: { worker: string; isClear: boolean }) => {
        for (const { state, purchase } of callsSoFar()) {
          if (state !== "approved" || purchase?.worker !== worker || purchase.outcome) continue;
          const isMade = mayBeMade(purchase);
          if (isMade) purchase.outcome = isClear ? "clear" : "unclear";
          this.#noteClick(purchase, isMade && !isClear ? "unclear" : "settled");
        }
      },
      lookAfter: (approvalId: string, plugins: readonly string[]) => {
        const purchase = approvedPurchase(approvalId)?.what;
        const target = purchase?.purchase;
        if (!target) return NO_SUCH_PURCHASE;
        if (target.handed === "waits" && !target.outcome)
          return "Whoever was handed the click of that purchase has not taken it up yet, so there is nothing to look after.";
        // What a worker does is on record. What the operator does on the screen itself is not.
        if (target.worker && !target.hadPlugins && !mayHavePaid(callsSoFar(), purchase))
          return NOT_USED;
        const mayOpen = () =>
          reopenable(callsSoFar()).filter(({ plugin }) => plugins.includes(plugin));
        const look: PortableMcpCallAuthorization = (call) => {
          const { plugin, server, tool, decision, refuse } = call;
          const isStopped = [this.#shutdown.signal, options.signal, call.signal].some(
            (signal) => signal?.aborted,
          );
          if (isStopped || !(current() || options.ownerStays?.())) {
            refuse?.(refusals.over);
            return false;
          }
          const isAllowed =
            tool.annotations?.readOnlyHint === true ||
            mayOpen().some(
              (known) =>
                isOf(call)(known) && isDeepStrictEqual(known.opens.arguments, call.arguments),
            );
          if (isAllowed && decision === "allow") return true;
          refuse?.(
            isAllowed
              ? `The owner is asked before each call of "${tool.name}" of "${plugin}/${server}", and a look puts up no card.`
              : lookLimits(mayOpen()),
          );
          return false;
        };
        const begin = () => {
          const { isLookedAfter: before } = target;
          const open = callsSoFar().flatMap(({ purchase: one }) =>
            one && !one.isLookedAfter ? one : [],
          );
          for (const one of open) one.isLookedAfter = "another";
          target.isLookedAfter = "this";
          return () => {
            if (before) target.isLookedAfter = before;
            for (const one of open) delete one.isLookedAfter;
          };
        };
        const joins = () => void (target.isLookedAfter = "this");
        return Object.assign(look, { mayOpen, begin, joins, taskId: scope.taskId });
      },
      followUpLimit(call: LimitedCall) {
        const limit = limitOf(call);
        if (limit === "repeats" || limit === "unclear") return "ask" as const;
        if (limit === "may_pay_twice" || limit === "silent") return "harmless" as const;
        return limit && ("low_risk" as const);
      },
    });
  }

  /**
   * Notes that a message is about to go out, or that the owner declined it, so that neither it nor
   * another one for the same words of the owner goes without a card after that. That is durable
   * before the call, so a repeated call or a restart finds it. It stays open for as long as nobody
   * knows what came of the message.
   *
   * With `isOnlyIfNew`, it claims nothing and says why if one of them went before, or if an earlier
   * message of the request to the same person may not have come through: that one, worded anew, could
   * arrive twice.
   */
  #claim(
    { sessionId, connectionEpoch, taskId }: DaemonToolScope,
    message: OutgoingMessage,
    { key, fromDraft }: AskedAs,
    isOnlyIfNew: boolean,
    outcome: Promise<AllowedCallOutcome> | undefined,
  ): Reason | undefined {
    const ofRequest = `request-message:${sessionId}:${taskId}:`;
    const sentTo = recipientKeys(message).map(
      (address) => `${ofRequest}to:${fingerprint(address)}:`,
    );
    // A worker cannot mint another permission by paraphrasing the draft. The marker
    // also blocks a later handoff that supplies a statement for the same recipient.
    const single = sentTo.map((prefix) => prefix + "single");
    const ids = [
      ...(fromDraft ? single : []),
      ...sentTo.map((prefix) => prefix + fingerprint(contentKey(message))),
      ...(key ? [`${ofRequest}asked:${key}`] : []),
    ];
    const createdAt = new Date().toISOString();
    const commandOf = (id: string, provider: VoiceProvider): DaemonApprovalCommand => ({
      protocolVersion: 1,
      sessionId,
      connectionEpoch,
      provider,
      taskId,
      source: "system",
      ingestionPolicy: "eligible",
      createdAt,
      eventId: id,
      commandId: id,
      type: "ApprovalRespond",
      // Not that of a card, whose receipt says what the owner answered on it.
      payload: { approvalId: pluginApprovalPrefix + id, decision: "approve" },
    });
    const { database } = this.ledger;
    const isTaken = (id: string) =>
      database.query("SELECT 1 FROM command_receipts WHERE command_id = ?").get(id) !== null;
    // An ID sorts between its prefix and that with the character after the colon.
    const blocksRecipient = (prefix: string) =>
      database
        .query(
          "SELECT 1 FROM command_receipts WHERE command_id > ? AND command_id < ? AND (? OR state = 'indeterminate')",
        )
        .get(prefix, `${prefix.slice(0, -1)};`, Number(fromDraft ?? false)) !== null;
    let claimed: DaemonApprovalCommand[] = [];
    let refusal: Reason | undefined;
    try {
      database
        .transaction(() => {
          const session = this.ledger.actionSession(sessionId);
          if (!session) refusal = DOUBTS.conversationGone;
          else if (isOnlyIfNew && (ids.some(isTaken) || (!fromDraft && single.some(isTaken))))
            refusal = DOUBTS.sentOrRefused;
          else if (isOnlyIfNew && sentTo.some(blocksRecipient))
            refusal = fromDraft ? DOUBTS.triedToWrite : DOUBTS.earlierUnclear;
          else {
            claimed = ids.filter((id) => !isTaken(id)).map((id) => commandOf(id, session.provider));
            for (const command of claimed) this.ledger.reserveDaemonApprovalReceipt(command);
          }
        })
        .immediate();
    } catch {
      return DOUBTS.unrecorded;
    }
    if (refusal) return refusal;
    void outcome
      ?.then((cameTo) => {
        // An answer with an error does not always say that nothing was sent.
        if ((cameTo !== "done" && cameTo !== "not_run") || this.#shutdown.signal.aborted) return;
        const status = cameTo === "done" ? "succeeded" : "failed";
        database
          .transaction(() => {
            for (const command of claimed)
              this.ledger.completeDaemonApprovalReceipt(command, { status, eventRefs: [] });
          })
          .immediate();
      })
      .catch(() => undefined); // The session was deleted meanwhile, and the receipts with it.
  }

  respond(
    command: DaemonApprovalCommand,
    owner: DaemonToolOwner | undefined,
    lookup: boolean,
    showsMessageReasons = false,
  ) {
    const { approvalId, decision, response } = command.payload;
    if (response !== undefined) {
      throw new Error("Plugin approval requires Approve or Deny.");
    }
    const receipt = this.ledger.commandResult(command);
    if (receipt) return receipt;
    const pending = owner && this.#current(owner, approvalId);
    if (
      lookup ||
      !pending ||
      command.sessionId !== owner.sessionId ||
      command.connectionEpoch !== owner.connectionEpoch ||
      command.taskId !== pending.card.taskId ||
      approvalId !== pending.card.approvalId
    ) {
      const closed = lookup ? undefined : this.closedBecause(approvalId);
      throw new Error(
        closed?.[cardLanguage(this.ledger, command.sessionId)] ??
          cardRefusals.approval[cardLanguage(this.ledger, command.sessionId)],
      );
    }
    const outcome = { status: "succeeded" as const, eventRefs: [] };
    const keepAnswer = this.ledger.database.transaction(() => {
      this.ledger.reserveDaemonApprovalReceipt(command);
      this.ledger.completeDaemonApprovalReceipt(command, outcome);
    }).immediate;
    pending.finish(
      decision === "approve" ? "approved" : "declined",
      showsMessageReasons,
      keepAnswer,
    );
    return { duplicate: false, outcome };
  }
}
