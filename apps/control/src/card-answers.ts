import type { CommandEnvelope } from "@overseer/protocol";
import type { DaemonDrafts } from "./daemon-drafts.ts";
import { isReminderCreateId } from "./daemon-reminder-creates.ts";
import {
  type DaemonReminderMoves,
  type DaemonReminderPauses,
  isReminderMoveId,
  isReminderPauseId,
} from "./daemon-reminder-pauses.ts";
import {
  type DaemonApprovalCommand,
  type DaemonToolOwner,
  type DaemonToolScope,
  isDaemonApprovalId,
} from "./daemon-tool-approvals.ts";
import type { CommandOutcome } from "./ledger.ts";
import { pluginApprovalPrefix, type PluginApprovals } from "./plugin-approvals.ts";

type DraftCommand = Extract<CommandEnvelope, { type: "DraftRespond" | "DraftEdit" }>;
type CardKind = "draft" | "pause" | "create" | "move" | "coding" | "plugin" | "watch";
/**
 * Nothing opens these any more: a reminder is created, paused or moved without a card, and a watch
 * rule removed. Coding cards existed only in memory and ended with their request. An app that
 * sends the answer to an earlier one again still gets its receipt.
 */
export type RetiredCardKind = "coding" | "pause" | "create" | "move" | "watch";
/** An answer to a card that the daemon keeps itself. */
export type CardAnswer =
  | { kind: "draft"; command: DraftCommand }
  | { kind: Exclude<CardKind, "draft">; command: DaemonApprovalCommand };

/** What an answer is for, or nothing if the daemon keeps no such card, as with the operator's. */
export function cardAnswer(command: CommandEnvelope): CardAnswer | undefined {
  if (command.type === "DraftRespond" || command.type === "DraftEdit")
    return { kind: "draft", command };
  if (command.type !== "ApprovalRespond" || !isDaemonApprovalId(command.payload.approvalId)) return;
  const { approvalId } = command.payload;
  const kind = isReminderPauseId(approvalId)
    ? "pause"
    : isReminderCreateId(approvalId)
      ? "create"
      : isReminderMoveId(approvalId)
        ? "move"
        : approvalId.startsWith("daemon:coding:")
          ? "coding"
          : approvalId.startsWith(pluginApprovalPrefix)
            ? "plugin"
            : "watch";
  return { kind, command };
}

type Receipt = { duplicate: boolean; outcome: CommandOutcome };

/**
 * Settles the owner's answer to a card of the daemon, whichever of their devices it came from. Who
 * may answer is checked by the caller. The first answer claims the card in the ledger.
 */
export function createCardAnswers(cards: {
  drafts: DaemonDrafts;
  pauses: DaemonReminderPauses;
  createReceipt: (command: DaemonApprovalCommand, owner: DaemonToolOwner) => Receipt;
  moves: DaemonReminderMoves;
  codingReceipt: (command: DaemonApprovalCommand) => Receipt;
  plugins: PluginApprovals;
  watchReceipt: (command: DaemonApprovalCommand, owner: DaemonToolOwner) => Receipt;
  /** A due time may have changed. */
  onReminder: () => void;
}) {
  function answerReminder(
    changes: DaemonReminderPauses | DaemonReminderMoves,
    command: DaemonApprovalCommand,
    scope: () => DaemonToolScope | undefined,
  ): Receipt {
    const result = changes.respond(command, scope);
    // An indeterminate one may have applied, and arming the clock again is harmless.
    if (
      !result.duplicate &&
      command.payload.decision === "approve" &&
      result.outcome.status !== "failed"
    )
      cards.onReminder();
    return result;
  }

  return async (
    { kind, command }: CardAnswer,
    owner: DaemonToolOwner,
    scope: () => DaemonToolScope | undefined,
    /** Asks for the receipt and answers nothing. */
    lookup: boolean,
    showsMessageReasons = false,
  ): Promise<Receipt> => {
    switch (kind) {
      case "draft":
        if (lookup) return cards.drafts.lookup(command, owner);
        return command.type === "DraftEdit"
          ? cards.drafts.edit(command, scope)
          : cards.drafts.respond(command, scope);
      case "create":
        return cards.createReceipt(command, owner);
      case "pause":
      case "move": {
        const changes = cards[`${kind}s`];
        return lookup ? changes.lookup(command, owner) : answerReminder(changes, command, scope);
      }
      case "coding":
        return cards.codingReceipt(command);
      case "plugin":
        return cards.plugins.respond(command, owner, lookup, showsMessageReasons);
      case "watch":
        return cards.watchReceipt(command, owner);
    }
  };
}
