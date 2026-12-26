import {
  pluginMcpApprovalSchema,
  SHORT_APPROVAL_SUMMARY,
  type OutgoingMessage,
  type PluginMcpApproval,
} from "@overseer/protocol";
import {
  cardHolder,
  RETURN_APPROVAL_LIFETIME_MS,
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
} from "./daemon-tool-approvals.ts";
import { keepsDelivery } from "@overseer/brain-operator";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { forCard, HIDDEN_CONTROL_CHARS, LINE_BREAK_CHARS } from "./approval-display.ts";
import { brainThreadId } from "./brain-transcript-store.ts";
import type { ActionDetails } from "./action-review.ts";
import type { Ledger } from "./ledger.ts";
import { onLegReadsWithdrawn } from "./leg-reads.ts";
import { quotedLabel } from "./prompts/en.ts";
import type { ReviewedFiles } from "./message-review.ts";
import {
  AskedMessages,
  contentKey,
  recipientKeys,
  statementKey,
  type AskedDoubt,
  type OwnerAsked,
  type StatedMessage,
} from "./owner-asked.ts";
import type { CachedMcpTool } from "./plugin-state-store.ts";
import type { AllowedCallOutcome, PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";
import { type RequestProgress, RequestRecord } from "./request-progress.ts";

export const pluginApprovalPrefix = "daemon:plugin:";

const APPROVAL_TTL_MS = 2 * 60_000;
/** A message, or a long action, takes longer to read. */
const LONG_APPROVAL_TTL_MS = 10 * 60_000;
/** A phone closes its connection on a frame over 256 KiB, and a card is most of one. */
const MAX_CARD_BYTES = 200_000;

/** What became of a request for approval. The model is told which, so it never has to guess. */
export type PluginApprovalOutcome =
  | "approved"
  | "declined"
  | "unanswered"
  | "away"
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

/** A card appearing or going and what the call it allowed came to, without what the message says. */
export type PluginApprovalChange = {
  sessionId: string;
  /** The conversation it belongs to. A call can end after a Reset has left that behind. */
  threadGeneration: number;
  taskId: string;
  approvalId: string;
  plugin: string;
  tool: string;
  sendsMessage: boolean;
  /** Whom the message is for, in the plugin's words. */
  to?: string;
  /** No card was shown, because the owner had asked for exactly this message. */
  isAsked?: true;
  state: "waiting" | PluginApprovalOutcome | AllowedCallOutcome;
  /** The owner approved a card for the same thing before this one, and this became of it. */
  earlier?: Exclude<AllowedCallOutcome, "done">;
};

/**
 * A card that is up now, or one the owner approved and what has become of the call so far. A message
 * that they had asked for themselves counts as approved, without having been shown.
 */
export type OwnerCard = Omit<PluginApprovalChange, "state" | "earlier"> & {
  /** When it went up or, once approved, when the owner tapped it. */
  at: number;
  state: "waiting" | "approved" | AllowedCallOutcome;
  /** Since when it stands like this. */
  since: number;
  /** What a later card shares one of if it asks for the same again. No model reads it. */
  matches: readonly unknown[];
  /**
   * The state in which the operator last heard of it, and when. `by` is the prompt's command or the
   * tool call that carried it there, and `isInDoubt` says that the thread may not have it: it is
   * not known to be recorded yet, or the thread was cut since.
   */
  told?: { state: OwnerCard["state"]; at: number; by?: string; isInDoubt?: true };
  /** The operator makes the call itself, with a tool of Overseer's own. */
  isOwnTool?: true;
  /** Nothing says here how that ended. */
  isUntracked?: true;
};

/** Whether the owner approved something that did not come about, or may not have. */
export const cameToNothing = (
  state: PluginApprovalChange["state"],
): state is Exclude<AllowedCallOutcome, "done"> =>
  state === "not_run" || state === "refused" || state === "unreadable" || state === "unknown";

/** What became of a call that the owner approved, or that needed no approval. */
const BECAME: Record<Acted["state"], string> = {
  declined: refusals.declined,
  approved: "The call is under way.",
  done: "The plugin answered it, and the worker reports with what.",
  not_run: "It came to nothing before it reached the plugin, and that approval is used up.",
  refused: "The plugin answered it with an error.",
  unreadable:
    "The plugin answered, but Overseer could not read the answer, so nobody knows whether it went through.",
  unknown: "No answer came back, so nobody knows whether it went through.",
};

/** After the run was cut off, nobody reports what the plugin answered. */
const ANSWERED = "The plugin answered it without an error.";
const UNTRACKED = "Overseer has no record of how it ended.";

/** The same for a tool of Overseer's own, which no plugin or worker answers for. */
const OWN_BECAME: Partial<typeof BECAME> = {
  approved: "It is under way.",
  done: "It ended without an error.",
  refused: "It ended with an error. Whether it had done part of it is not known.",
  unknown: "How it ended is not known, so it may or may not have been done.",
};

const askedOn = ({
  plugin,
  tool,
  sendsMessage,
  to,
}: Pick<OwnerCard, "plugin" | "tool" | "sendsMessage" | "to">) =>
  sendsMessage
    ? `the message ${to ? `to ${quotedLabel(to)} ` : ""}through ${quotedLabel(plugin)}`
    : `the ${quotedLabel(plugin)} action ${quotedLabel(tool)}`;

/** What the card for a call asks, in the words the operator hears it in. */
export const callAsks = (
  { plugin, tool, message }: Parameters<PortableMcpCallAuthorization>[0],
  isNamed: boolean,
) =>
  askedOn({
    plugin,
    tool: tool.name,
    sendsMessage: Boolean(message),
    to: isNamed && message ? recipients(message) : undefined,
  });

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** For the operator, which cannot see the cards and hears of a tap only from the owner. */
export function ownerCardBrief(card: OwnerCard, isCutOff: boolean): string {
  const { at, state, isAsked } = card;
  const what = askedOn(card);
  const time = new Date(at).toISOString();
  if (state === "waiting")
    return `Since ${time} a card with ${what} has waited for the owner on their devices. They have not answered it: Overseer knows at once when they do, so a tap they speak of was on another card.`;
  if (isAsked) {
    const became =
      state === "not_run"
        ? "It came to nothing before it reached the plugin. Another try needs their answer on a card."
        : state === "done" && isCutOff
          ? ANSWERED
          : BECAME[state];
    return `At ${time} ${what} was sent off without a card, as the owner had asked for exactly it. ${became}${cameToNothing(state) ? " They have not been shown that." : ""}`;
  }
  const unseen = cameToNothing(state)
    ? " The card closed and did not show them that. If they say that they tapped it, it is this same tap and not another try."
    : "";
  const became =
    card.isUntracked && state === "approved"
      ? UNTRACKED
      : ((card.isOwnTool && OWN_BECAME[state]) ??
        (state === "done" && isCutOff ? ANSWERED : BECAME[state]));
  return `At ${time} the owner approved ${what}. ${became}${unseen}`;
}

/** `accepted` takes the command of the prompt, or the tool call, that carries the text. */
export type OwnerCardNews = { text: string; taskIds: string[]; accepted: (by: string) => void };

/** Whether two cards of a conversation ask for the same. */
const isSame = (one: OwnerCard, other: OwnerCard) =>
  one.threadGeneration === other.threadGeneration &&
  one.plugin === other.plugin &&
  one.tool === other.tool &&
  shareOne(one.matches, other.matches);

const shareOne = (some: readonly unknown[], others: readonly unknown[]) =>
  some.some((one) => others.some((other) => isDeepStrictEqual(one, other)));

type ToolOfServer = { plugin: string; server: string; tool: CachedMcpTool };

/** A call that was allowed, or that the owner declined, and what has become of it so far. */
type Acted = {
  plugin: string;
  server: string;
  tool: string;
  matches: readonly unknown[];
  state: "approved" | "declined" | AllowedCallOutcome;
};

/**
 * The saved draft, or whatever else the plugin's review reads, stays itself when it is changed and
 * tried again. A message can also be saved anew, and then it says the same to the same people. A
 * call without either is its arguments.
 */
function matchesOf(
  subject: readonly unknown[] | undefined,
  message: OutgoingMessage | undefined,
  args: Record<string, unknown>,
): unknown[] {
  const saved = subject ? [{ subject }] : [];
  if (!message) return subject ? saved : [{ args }];
  // These two tell of the draft's past and of its cleaning, not what the message is.
  const content = { ...message, hiddenCharacters: undefined, mayAlreadyBeSent: undefined };
  return [...saved, { content }];
}

function recipients(message: OutgoingMessage): string | undefined {
  const names =
    "kind" in message
      ? [message.recipient.name ?? message.recipient.number]
      : [message.to, message.cc, message.bcc]
          .find((addresses) => addresses.length)
          ?.map(({ name, email }) => name ?? email);
  return names?.filter(Boolean).join(", ") || undefined;
}

type Pending = {
  owner: DaemonToolOwner;
  card: PluginMcpApproval;
  files: ReviewedFiles | undefined;
  shown: OwnerCard;
  /** Says again that this card waits, with what has become of an earlier one by now. */
  retell(): void;
  current(): boolean;
  finish(outcome: PluginApprovalOutcome): void;
};

/** Writes out what a reader cannot see, so that nothing of it goes unnoticed. */
const visible = (text: string, unseen = HIDDEN_CONTROL_CHARS) =>
  text.replace(unseen, (hidden) =>
    hidden.replace(/[^]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );

const shownLine = (text: string, fallback: string) =>
  visible(text).replace(LINE_BREAK_CHARS, " ").replace(/\s+/g, " ").trim() || fallback;

/**
 * The arguments as JSON and a line for each that is hidden, or nothing if a part of them would be
 * missing from it.
 */
function shownArguments(args: Record<string, unknown>, isOwnTool?: boolean): string | undefined {
  if (Object.keys(args).length === 0) return "(no arguments)";
  const card = forCard(args, isOwnTool);
  if (!card) return;
  const text = visible(visible(JSON.stringify(card.shown)), /[\p{Zl}\p{Zp}]/gu);
  const hidden = card.hidden.map(({ label, value }) => `${shownLine(label, "A name")}: ${value}`);
  return [text, ...hidden].join("\n");
}

/**
 * All details, each on lines of its own, and then the arguments that they leave out. The further
 * lines of a value are set in, so that none of them can pass for another detail.
 */
function describeAction(
  { details, covers }: ActionDetails,
  args: Record<string, unknown>,
  isOwnTool?: boolean,
): string | undefined {
  const others = Object.entries(args).filter(([name]) => !covers.includes(name));
  const rest = others.length ? shownArguments(Object.fromEntries(others), isOwnTool) : "";
  if (rest === undefined) return;
  const shown = details.map(({ label, value }) => {
    const lines = visible(value.trim() || "(none)").split(/\r\n|[\r\n\p{Zl}\p{Zp}]/u);
    const text = lines.length > 1 ? ["", ...lines].join("\n  ") : ` ${lines[0]}`;
    return `${shownLine(label, "Detail")}:${text}`;
  });
  return [...shown, ...(rest ? [`Also: ${rest}`] : [])].join("\n");
}

/**
 * Bubbles approval-gated plugin MCP calls (every write under `ask`, or destructive and outside-world
 * calls under `allow_low_risk`) from a plugin subagent up to the owning session's native ActionApproval card.
 */
export class PluginApprovals {
  readonly #pending = new Map<string, Pending>();
  readonly #cards = new Map<string, OwnerCard[]>();
  /** Tasks whose work was cut off, and from when on what they did may not have been read. */
  readonly #cutOff = new Map<string, number>();
  readonly #shutdown = new AbortController();
  readonly #unsubscribe: () => void;

  constructor(
    private readonly ledger: Ledger,
    private readonly onChange?: (change: PluginApprovalChange) => void,
  ) {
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

  #current(owner: DaemonToolOwner): Pending | undefined {
    const pending = this.#pending.get(owner.sessionId);
    if (
      // The card itself knows whether its request survived a reconnect.
      pending &&
      cardHolder(pending.owner) === cardHolder(owner) &&
      pending.current()
    )
      return pending;
  }

  currentCard(owner: DaemonToolOwner): PluginMcpApproval | undefined {
    return this.#current(owner)?.card;
  }

  /**
   * What the owner approved since the daemon started and the card that is up now, oldest first. A
   * Reset leaves nothing of it.
   */
  cards(sessionId: string, threadGeneration: number): readonly OwnerCard[] {
    const cards = this.#cards.get(sessionId) ?? [];
    return cards.filter((card) => card.threadGeneration === threadGeneration);
  }

  /** The card that waits for the owner now, if it is for a worker of this task. */
  waitingFor(sessionId: string, taskId: string): readonly OwnerCard[] {
    return (this.#cards.get(sessionId) ?? []).filter(
      (card) => card.taskId === taskId && card.state === "waiting",
    );
  }

  /**
   * The cards, after forgetting what a cut took from the thread. A delivery that the thread has not
   * recorded yet stays in doubt: a waiting prompt keeps what it says of a card.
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
      if (isKept === false) delete card.told;
      else if (isKept) delete card.told.isInDoubt;
    }
    return cards;
  }

  /**
   * The work of a task was cut off, and what the owner had approved for it since then is told with
   * its outcome. The operator may not have read any of it.
   */
  cutOff(sessionId: string, taskId: string, since: number) {
    const cards = (this.#cards.get(sessionId) ?? []).filter((card) => card.taskId === taskId);
    // Without a card there is nothing to tell later either.
    if (cards.length) this.#cutOff.set(taskId, since);
    for (const card of cards) if (this.#isCutOff(card)) delete card.told;
  }

  readonly #isCutOff = ({ taskId, at }: OwnerCard) => at >= (this.#cutOff.get(taskId) ?? Infinity);

  /**
   * What the operator has not heard about these cards. One that was done is left to the worker's
   * result, which says with what, unless the work was cut off. What became of the cards that the
   * owner approved for workers of the tasks in `toldOf` is told beside this.
   */
  news(
    sessionId: string,
    threadGeneration: number,
    toldOf?: ReadonlySet<string>,
  ): OwnerCardNews | undefined {
    const cards = this.#checked(sessionId, threadGeneration).filter(
      (card) => (card.state !== "done" || this.#isCutOff(card)) && card.state !== card.told?.state,
    );
    if (!cards.length) return;
    const states = cards.map(({ state }) => state);
    return {
      text: cards
        .filter(
          ({ state, taskId, isOwnTool }) =>
            state === "waiting" || isOwnTool || !toldOf?.has(taskId),
        )
        .map((card) => ownerCardBrief(card, this.#isCutOff(card)))
        .join("\n"),
      taskIds: cards.map(({ taskId }) => taskId),
      accepted: (by) => {
        const at = Date.now();
        // In doubt until the thread has it: a cut may already have passed while it was on its way.
        cards.forEach(
          (card, index) => (card.told = { state: states[index]!, at, by, isInDoubt: true }),
        );
      },
    };
  }

  /**
   * By card, what the owner approved for a task since then and what has become of it. With `ownOnly`
   * without the cards of its workers.
   */
  approvedSince(
    sessionId: string,
    threadGeneration: number,
    taskId: string,
    since: number,
    ownOnly = false,
  ): ReadonlyMap<string, string> {
    return new Map(
      this.cards(sessionId, threadGeneration)
        .filter((card) => card.taskId === taskId && card.at >= since && card.state !== "waiting")
        .filter(({ isOwnTool }) => isOwnTool || !ownOnly)
        .map((card) => [card.approvalId, ownerCardBrief(card, this.#isCutOff(card))]),
    );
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

  /** The latest card for the same thing after this one, unless the owner did not approve it. */
  cardSince({ sessionId, approvalId }: Pick<OwnerCard, "sessionId" | "approvalId">) {
    const cards = this.#cards.get(sessionId) ?? [];
    const first = cards.find((card) => card.approvalId === approvalId);
    const last = first && cards.findLast((card) => isSame(card, first));
    return last === first ? undefined : last;
  }

  /** An attached file of the card this owner has on screen now. */
  file(owner: DaemonToolOwner, approvalId: string, index: number): Uint8Array | undefined {
    const pending = this.#current(owner);
    return pending?.card.approvalId === approvalId ? pending.files?.get(index) : undefined;
  }

  bind(
    scope: DaemonToolScope,
    current: () => boolean,
    screen: (shown: ShownCall) => PluginApprovalScreen,
    refresh: () => void,
    options: {
      signal?: AbortSignal;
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
      /** Whether what needs no card goes on although the turn is over. */
      goesOn?: () => boolean;
      /** How far the request has come. A follow-up of Overseer's own does nothing twice. */
      progress?: () => RequestProgress;
      /**
       * Given if a message can go without a card because the owner asked for it. It is called as the
       * job is handed over, and says later what the request itself leaves in doubt.
       */
      ownerAsks?: (asked: OwnerAsked) => AskedDoubt;
      onDecision?: (entry: {
        plugin: string;
        server: string;
        mcpTool: string;
        /** Whether it is a plugin's own tool that does not say that it only reads. */
        mayChange: boolean;
        destructive: boolean;
        decision: "allow" | "require_approval";
        approved: boolean;
      }) => void;
    } = {},
    /** The calls of this request that may have done something, or that the owner declined. */
    acted = new RequestRecord<Acted>(options.progress),
    /** What the owner asked for in the job of the worker that this is for. */
    asked?: AskedMessages,
  ): PortableMcpCallAuthorization {
    const madeEarlier = ({ plugin, server, tool }: ToolOfServer) =>
      tool.annotations?.readOnlyHint === true
        ? []
        : acted
            .earlier()
            .filter(
              ({ what }) =>
                what.plugin === plugin &&
                what.server === server &&
                what.tool === tool.name &&
                what.state !== "not_run" &&
                what.state !== "refused",
            );
    const authorize: PortableMcpCallAuthorization = async ({
      plugin,
      server,
      tool,
      arguments: toolArgs,
      permissionTier,
      decision,
      tainted,
      message,
      files,
      details,
      isOwnTool,
      subject,
      refuse,
      answered,
      goesAsAsked,
      outcome: callOutcome,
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
      const withMessage = message !== undefined;
      const outlivesTurn =
        withMessage || decision !== "allow" || tool.annotations?.readOnlyHint === true;
      const valid = () =>
        !signal.aborted && (current() || (outlivesTurn && options.ownerStays?.() === true));
      const to = message && recipients(message);
      const matches = matchesOf(subject, message, toolArgs);
      const own = [...matches, { args: toolArgs }];
      const record = (state: "approved" | "declined") => {
        if (tool.annotations?.readOnlyHint === true) return;
        const call: Acted = { plugin, server, tool: tool.name, matches: own, state };
        acted.add(call);
        if (state === "approved") void callOutcome?.then((cameTo) => (call.state = cameTo));
      };
      let doubt: string | undefined;
      const stated = message && asked?.match(message, plugin);
      /** The card tells the owner for whom this person was taken, and nothing else is in doubt. */
      let settlesRecipient = false;
      const settle = (outcome: PluginApprovalOutcome, isAsked?: true) => {
        const approved = outcome === "approved";
        if (outcome === "approved" || outcome === "declined") record(outcome);
        // Their no holds for the request, whatever a later try could show about the recipient.
        if (outcome === "declined" && message)
          this.#claim(scope, message, stated?.asked, false, Promise.resolve("not_run"));
        if (outcome !== "approved") refuse?.(refusals[outcome], outcome === "declined");
        if (decision === "require_approval")
          answered?.({
            outcome,
            ...(to && { to }),
            ...(isAsked && { isAsked }),
            ...(doubt && { doubt }),
            says: isAsked
              ? `The owner had asked for exactly this message${to ? ` to ${quotedLabel(to)}` : ""} themselves, so they were shown no card.`
              : outcome !== "approved"
                ? refusals[outcome]
                : withMessage
                  ? `The owner was shown a card with this exact message${to ? ` to ${quotedLabel(to)}` : ""} and approved it there.`
                  : "The owner was shown a card for this call and approved it there.",
          });
        options.onDecision?.({
          plugin,
          server,
          mcpTool: tool.name,
          mayChange: !isOwnTool && tool.annotations?.readOnlyHint !== true,
          destructive,
          decision,
          approved,
        });
        return approved;
      };
      const same = madeEarlier({ plugin, server, tool }).findLast(({ what }) =>
        shareOne(what.matches, own),
      );
      if (same?.repeat === "unasked" && valid()) {
        const { state } = same.what;
        refuse?.(
          state === "declined"
            ? `This request already asked the owner for exactly this, so they were not asked again. ${BECAME.declined}`
            : `This request already made exactly this call, so it was not made again. ${BECAME[state]}`,
        );
        return false;
      }
      if (decision === "allow")
        return settle(valid() || (!signal.aborted && options.goesOn?.()) ? "approved" : "over");

      const { threadGeneration } = scope;
      const safePlugin = shownLine(plugin, "plugin");
      const safeServer = shownLine(server, "server");
      const safeTool = shownLine(tool.name, "tool");
      const approvalId = pluginApprovalPrefix + crypto.randomUUID();
      const about = {
        sessionId: session,
        threadGeneration,
        taskId: scope.taskId,
        approvalId,
        plugin: safePlugin,
        tool: safeTool,
        sendsMessage: withMessage,
        ...(to && { to }),
      };
      // What it did before, or after they had their answer, the card says.
      if (message && asked && stated && !same && !acted.isOwnerSilent) {
        doubt = stated.differs;
        if (stated.asked && (!doubt || stated.unproven)) {
          const other = await asked.doubt(stated.asked, signal);
          settlesRecipient = !!stated.unproven && !other;
          doubt = other ?? doubt;
        }
        // The owner's words do not outlast the request that they started.
        if (!doubt && !current() && !options.goesOn?.()) doubt = "That request is over.";
        if (!doubt && this.#isUnsettled(session, threadGeneration, matches))
          doubt = "Nobody knows whether an earlier try sent it.";
        if (!doubt) doubt = this.#claim(scope, message, stated.asked, true, callOutcome);
        if (!doubt) {
          const at = Date.now();
          const change = { ...about, isAsked: true } as const;
          const sent: OwnerCard = { ...change, matches, at, since: at, state: "approved" };
          this.#cards.set(session, [...this.cards(session, threadGeneration), sent]);
          void callOutcome?.then((state) => {
            Object.assign(sent, { state, since: Date.now() });
            if (!this.#shutdown.signal.aborted) this.onChange?.({ ...change, state });
          });
          goesAsAsked?.();
          return settle("approved", true);
        }
      }
      const summary = message
        ? "(shown as a message)"
        : details
          ? describeAction(details, toolArgs, isOwnTool)
          : shownArguments(toolArgs, isOwnTool);
      const display: ShownCall = { summary: summary ?? "", ...(message && { message }) };
      const look = (): PluginApprovalScreen => {
        const now = screen(display);
        return now === "no_screen" && options.ownerReturns?.() ? "ready" : now;
      };
      const ready = this.#pending.has(session) ? "busy" : look();
      // A job that goes on after a hang-up learns that the owner has no screen, not that it is over.
      if (!signal.aborted && ready !== "ready") return settle(ready);
      if (!valid()) return settle("over");

      const candidate: PluginMcpApproval = {
        state: "pending",
        taskId: scope.taskId,
        approvalId,
        expiresAt:
          Date.now() +
          (options.ownerReturns?.()
            ? RETURN_APPROVAL_LIFETIME_MS
            : message || display.summary.length > SHORT_APPROVAL_SUMMARY
              ? LONG_APPROVAL_TTL_MS
              : APPROVAL_TTL_MS),
        tool: "plugin_mcp_call",
        args: {
          plugin: safePlugin,
          server: safeServer,
          mcpTool: safeTool,
          destructive,
          ...display,
        },
        reason: tainted
          ? destructive
            ? `Plugin "${safePlugin}" wants to run destructive action "${safeTool}" after untrusted content was read in this turn (permission tier: ${permissionTier}).`
            : `Plugin "${safePlugin}" wants to run "${safeTool}" after untrusted content was read in this turn (permission tier: ${permissionTier}).`
          : destructive
            ? `Plugin "${safePlugin}" wants to run destructive action "${safeTool}" (permission tier: ${permissionTier}).`
            : `Plugin "${safePlugin}" wants to run "${safeTool}" (permission tier: ${permissionTier}).`,
      };
      if (same)
        candidate.reason +=
          same.what.state === "declined"
            ? " You declined exactly this before, in the same request."
            : " The same request already did exactly this once.";
      if (acted.isOwnerSilent)
        candidate.reason +=
          " This comes from a check after the last reply. You have not said anything since.";
      if (doubt)
        candidate.reason += ` You asked for this message, but it needs your look: ${doubt}`;
      const card = pluginMcpApprovalSchema.safeParse(candidate).data;
      if (!card || Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES)
        return settle("unshowable");

      const others = this.cards(session, threadGeneration);
      const since = Date.now();
      const shown: OwnerCard = { ...about, matches, at: since, since, state: "waiting" };
      const report = (state: PluginApprovalChange["state"]) => {
        if (this.#shutdown.signal.aborted) return;
        // One that is still under way says nothing yet, and may end while this card is up.
        const before = others.findLast(
          (other) => other.state !== "approved" && isSame(other, shown),
        )?.state;
        const earlier = before && cameToNothing(before) && { earlier: before };
        this.onChange?.({ ...about, state, ...earlier });
      };
      // It asks because they had said nothing. Once they do, on a call, the request has to read that
      // instead of waiting here. A worker reads nothing of it, so its card stays.
      const wasSilent = acted.isOwnerSilent;
      const outcome = await new Promise<PluginApprovalOutcome>((resolve) => {
        let settled = false;
        const lost = (): PluginApprovalOutcome | undefined => {
          if (!valid() || (wasSilent && !acted.isOwnerSilent)) return "withdrawn";
          if (Date.now() >= card.expiresAt)
            return screen(display) === "no_screen" && options.ownerReturns?.()
              ? "away"
              : "unanswered";
          const now = look();
          if (now === "ready") return undefined;
          if (now === "outdated_app" && options.ownerReturns?.()) return now;
          return now === "busy" ? "withdrawn" : "screen_lost";
        };
        const finish = (result: PluginApprovalOutcome) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          signal.removeEventListener("abort", withdraw);
          if (this.#pending.get(session)?.card.approvalId === card.approvalId) {
            this.#pending.delete(session);
          }
          if (result === "approved") {
            const at = Date.now();
            if (message) this.#claim(scope, message, stated?.asked, false, callOutcome);
            if (stated && settlesRecipient) asked?.approved(stated, plugin);
            // Without an outcome to wait for, the operator makes the call itself and sees it.
            const isOwn = !callOutcome;
            Object.assign(shown, { state: result, at, since: at });
            if (isOwn) shown.isOwnTool = true;
            if (isOwn && !ownOutcome) shown.isUntracked = true;
            if (isOwn && !this.#isCutOff(shown)) shown.told = { state: result, at };
          } else this.#cards.set(session, [...others]);
          resolve(result);
          if (this.#shutdown.signal.aborted) return;
          refresh();
          report(result);
          if (result !== "approved") return;
          void ownOutcome?.then((state) => {
            shown.state = state;
            shown.since = Date.now();
            if (shown.told) shown.told = { state, at: shown.since };
          });
          void callOutcome?.then((cameTo) => {
            Object.assign(shown, { state: cameTo, since: Date.now() });
            report(cameTo);
            const up = this.#pending.get(session);
            if (cameToNothing(cameTo) && up && isSame(up.shown, shown)) up.retell();
          });
        };
        const withdraw = () => finish("withdrawn");
        const timer = setInterval(() => {
          const reason = lost();
          if (reason) finish(reason);
        }, 100);
        timer.unref?.();
        this.#pending.set(session, {
          owner: scope,
          card,
          files,
          shown,
          retell: () => report("waiting"),
          current: () => lost() === undefined,
          finish,
        });
        this.#cards.set(session, [...others, shown]);
        signal.addEventListener("abort", withdraw, { once: true });
        refresh();
        report("waiting");
      });
      return settle(outcome);
    };
    return Object.assign(authorize, {
      takesAsked: options.ownerAsks !== undefined,
      askedMessages: () => asked,
      forThisRun: (stated?: OwnerAsked) =>
        this.bind(
          scope,
          current,
          screen,
          refresh,
          options,
          acted.forThisRun(),
          stated &&
            options.ownerAsks &&
            new AskedMessages(
              stated.messages,
              options.ownerAsks(stated),
              this.ledger.plugins.knownRecipients,
            ),
        ),
      followUpLimit(call: ToolOfServer & { arguments: Record<string, unknown> }) {
        const calls = madeEarlier(call);
        const same = calls.findLast(({ what }) =>
          shareOne(what.matches, [{ args: call.arguments }]),
        );
        if (same?.repeat === "unclear") return "ask" as const;
        if (acted.isOwnerSilent) return "harmless" as const;
        if (calls.some(({ what }) => what.state !== "declined")) return "low_risk" as const;
      },
    });
  }

  /** Whether this message may have gone out already, in this request or an earlier one. */
  #isUnsettled(sessionId: string, threadGeneration: number, matches: readonly unknown[]) {
    return this.cards(sessionId, threadGeneration).some(
      ({ state, matches: earlier }) =>
        (state === "approved" || state === "unknown" || state === "unreadable") &&
        shareOne(matches, earlier),
    );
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
    asked: StatedMessage | undefined,
    isOnlyIfNew: boolean,
    outcome: Promise<AllowedCallOutcome> | undefined,
  ): string | undefined {
    const session = this.ledger.actionSession(sessionId);
    if (!session) return "That conversation is gone.";
    const ofRequest = `request-message:${sessionId}:${taskId}:`;
    const sentTo = recipientKeys(message).map((key) => `${ofRequest}to:${digest(key)}:`);
    const ids = [
      ...sentTo.map((prefix) => prefix + digest(contentKey(message))),
      ...(asked ? [`${ofRequest}asked:${digest(statementKey(asked))}`] : []),
    ];
    const createdAt = new Date().toISOString();
    const commandOf = (id: string): DaemonApprovalCommand => ({
      protocolVersion: 1,
      sessionId,
      connectionEpoch,
      provider: session.provider,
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
    const isOpen = (prefix: string) =>
      database
        .query(
          "SELECT 1 FROM command_receipts WHERE command_id > ? AND command_id < ? AND state = 'indeterminate'",
        )
        .get(prefix, `${prefix.slice(0, -1)};`) !== null;
    let claimed: DaemonApprovalCommand[] = [];
    let refusal: string | undefined;
    try {
      database
        .transaction(() => {
          if (isOnlyIfNew && ids.some(isTaken))
            refusal = "This request has already sent it, tried to, or had your no.";
          else if (isOnlyIfNew && sentTo.some(isOpen))
            refusal = "It is not certain that an earlier message to them came through.";
          else {
            claimed = ids.filter((id) => !isTaken(id)).map(commandOf);
            for (const command of claimed) this.ledger.reserveDaemonApprovalReceipt(command);
          }
        })
        .immediate();
    } catch {
      return "Overseer could not note down that it goes out.";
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

  respond(command: DaemonApprovalCommand, owner: DaemonToolOwner | undefined, lookup: boolean) {
    const { approvalId, decision, response } = command.payload;
    if (response !== undefined) {
      throw new Error("Plugin approval requires Approve or Deny.");
    }
    const receipt = this.ledger.commandResult(command);
    if (receipt) return receipt;
    const pending = owner && this.#current(owner);
    if (
      lookup ||
      !pending ||
      command.sessionId !== owner.sessionId ||
      command.connectionEpoch !== owner.connectionEpoch ||
      command.taskId !== pending.card.taskId ||
      approvalId !== pending.card.approvalId
    ) {
      throw new Error("Plugin approval is stale or unavailable");
    }
    const outcome = { status: "succeeded" as const, eventRefs: [] };
    this.ledger.database
      .transaction(() => {
        this.ledger.reserveDaemonApprovalReceipt(command);
        this.ledger.completeDaemonApprovalReceipt(command, outcome);
      })
      .immediate();
    pending.finish(decision === "approve" ? "approved" : "declined");
    return { duplicate: false, outcome };
  }
}
