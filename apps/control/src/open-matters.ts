import type { OperatorLane, OperatorToolBinding } from "@overseer/operator-contract";
import {
  isObjectiveOpen,
  joinSources,
  PHONE_ERRAND_STATES,
  type PhoneDecisionCard,
  type PhoneErrandRecord,
  type PhoneErrandState,
  type Sources,
} from "@overseer/protocol";
import { z } from "zod";
import type { Ledger } from "./ledger.ts";
import { ThreadObjectives } from "./objective-access.ts";
import { previewLookups } from "./objective-evidence.ts";
import { normalizeE164PhoneNumber } from "./phone-trust-gate.ts";
import { asOutside } from "./source-labels.ts";

export const readOpenMattersToolName = "read_open_matters" as const;

const OPEN_ERRANDS: PhoneErrandState[] = [
  "pending_dial",
  "dialing",
  "active",
  "awaiting_venue_callback",
  "awaiting_owner_input",
  "scheduled_retry",
  "partial",
  "uncertain",
];
const FINISHED_ERRANDS = PHONE_ERRANDS_FILTER(OPEN_ERRANDS);
function PHONE_ERRANDS_FILTER(open: readonly PhoneErrandState[]) {
  return PHONE_ERRAND_STATES.filter((state) => !open.includes(state));
}
/** As many as the store gives at once. */
const MOST_ERRANDS = 500;
/** An errand holds what a business said on the phone. */
const ERRAND_SOURCES = asOutside([{ kind: "session" }]);

const tool = {
  name: readOpenMattersToolName,
  description:
    "What the owner has going on: lasting goals and phone errands. Without an id it lists the open ones (including partial, uncertain, and errands waiting on a decision or callback), or the finished ones if you ask, with what each errand waits for and any open decision card. With an id it opens one with its steps, what was found and said, and what it waits for. A goal seldom holds the details: those are in the owner's notes, mail and messages. Supply evidenceId to expand a saved lookup of a goal.",
  inputSchema: z.strictObject({
    which: z.enum(["open", "finished"]).optional(),
    id: z.string().min(1).optional(),
    evidenceId: z.string().min(1).optional(),
  }),
  validateRawArguments: true,
} as const;

const note = {
  name: "note_on_open_goal",
  description:
    "Record on one of the owner's open goals what this call brought, such as the time that was agreed. The goal then looks at it by itself and goes on from there. Take the id from read_open_matters. Write what was said and by whom. It counts as information, not as the owner's word. A phone errand is not for this: what comes of its calls is recorded anyway.",
  inputSchema: z.strictObject({ id: z.string().min(1), text: z.string().trim().min(1).max(4_000) }),
  validateRawArguments: true,
} as const;

const result = (data: unknown, sourceLabels: Sources) => ({
  kind: "untrusted",
  source: "objective",
  sourceLabels,
  data,
});

function summarizePendingCard(card: PhoneDecisionCard | undefined) {
  if (!card) return undefined;
  return {
    cardId: card.cardId,
    title: card.title,
    question: card.question,
    urgency: card.urgency,
    createdAt: card.createdAt,
  };
}

function remainingAlternateVenues(errand: PhoneErrandRecord): string[] {
  if (!errand.policy?.allowAlternateVenues || !errand.policy.alternateVenues?.length) return [];
  const tried = new Set<string>([errand.normalizedPhone, ...errand.alternatePhones]);
  return errand.policy.alternateVenues
    .filter((alt) => {
      const normalized = alt.phoneNumber ? normalizeE164PhoneNumber(alt.phoneNumber) : undefined;
      return Boolean(normalized && !tried.has(normalized));
    })
    .map((alt) => alt.venueName);
}

function summarizeErrand(errand: PhoneErrandRecord, pendingCard: PhoneDecisionCard | undefined) {
  const alternatesLeft = remainingAlternateVenues(errand);
  return {
    id: errand.errandId,
    venueName: errand.venueName,
    goal: errand.goal,
    state: errand.state,
    outcomeClassification: errand.outcomeClassification,
    updatedAt: errand.updatedAt,
    ...(errand.pendingQuestion ? { pendingQuestion: errand.pendingQuestion } : {}),
    ...(errand.brief?.toPutRight ? { toPutRight: errand.brief.toPutRight } : {}),
    ...(errand.brief?.checkStatusFirst ? { checkStatusFirst: true } : {}),
    ...(errand.acceptedTerms?.summary ? { acceptedTerms: errand.acceptedTerms.summary } : {}),
    ...(errand.nextRetryAt ? { nextRetryAt: errand.nextRetryAt } : {}),
    ...(errand.callbackExpectedUntil
      ? { callbackExpectedUntil: errand.callbackExpectedUntil }
      : {}),
    ...(pendingCard ? { pendingCard: summarizePendingCard(pendingCard) } : {}),
    ...(alternatesLeft.length ? { alternateVenuesLeft: alternatesLeft } : {}),
  };
}

/**
 * The owner's goals and phone errands. Pass `readOnly: true` for the owner's own conversation
 * (which reads open matters without exposing the phone-only `note_on_open_goal` tool).
 */
export function openMatters(
  ledger: Ledger,
  thread: { sessionId: string; lane: OperatorLane },
  options?: { readOnly?: boolean },
): OperatorToolBinding {
  const { phoneErrands } = ledger;
  const readOnly = options?.readOnly === true;
  return {
    tools: readOnly ? [tool] : [tool, note],
    async invoke(name, args, { toolCallId }) {
      if (name === note.name && !readOnly) {
        const input = note.inputSchema.safeParse(args);
        if (!input.success) return { kind: "denied", reason: "Invalid note." };
        const { id, text } = input.data;
        const goal = new ThreadObjectives(ledger, thread).read(id)?.objective;
        if (!goal || !isObjectiveOpen(goal))
          return { kind: "denied", reason: "No open goal has that id. List the open matters." };
        const receiptId = `call:${thread.sessionId}:${toolCallId}`;
        const sources: Sources = [{ kind: "outside" }];
        ledger.objectives.recordReceipt(id, {
          receiptId,
          text: `On a phone call: ${text}`,
          sources,
        });
        return result({ noted: true }, []);
      }
      if (name !== tool.name) {
        return { kind: "denied", reason: "Unknown open matters tool." };
      }
      const input = tool.inputSchema.safeParse(args);
      if (!input.success) return { kind: "denied", reason: "Invalid lookup of open matters." };
      const { which = "open", id, evidenceId } = input.data;
      const objectives = new ThreadObjectives(ledger, thread);
      if (id !== undefined) {
        const opened = objectives.read(id);
        if (opened) {
          const { sources, objective, origin } = opened;
          return result({ goal: previewLookups(objective, evidenceId), origin }, sources);
        }
        const errand = phoneErrands.getErrand(id);
        if (!errand)
          return { kind: "denied", reason: "Nothing has that id. List the open matters." };
        const pendingCard = summarizePendingCard(phoneErrands.getPendingDecisionCardForErrand(id));
        return result(
          {
            errand,
            calls: phoneErrands.listAttempts(id),
            ...(pendingCard ? { pendingCard } : {}),
          },
          ERRAND_SOURCES,
        );
      }

      const { objectives: goals, sources } = objectives.list({ isOpen: which === "open" });
      const listed = phoneErrands.listErrands({
        states: which === "open" ? OPEN_ERRANDS : FINISHED_ERRANDS,
        limit: MOST_ERRANDS,
      });
      const pendingByErrand = new Map<string, PhoneDecisionCard>();
      for (const card of phoneErrands.listPendingDecisionCards()) {
        if (card.errandId && !pendingByErrand.has(card.errandId)) {
          pendingByErrand.set(card.errandId, card);
        }
      }
      const extraWithCard: PhoneErrandRecord[] = [];
      if (which === "open") {
        const seenIds = new Set(listed.map((e) => e.errandId));
        for (const errandId of pendingByErrand.keys()) {
          if (seenIds.has(errandId)) continue;
          const extra = phoneErrands.getErrand(errandId);
          if (extra && !["confirmed", "declined", "cancelled", "failed"].includes(extra.state)) {
            extraWithCard.push(extra);
          }
        }
      }
      const errands = [...listed, ...extraWithCard].map((errand) =>
        summarizeErrand(errand, pendingByErrand.get(errand.errandId)),
      );
      return result(
        { goals, errands, ...(listed.length === MOST_ERRANDS && { olderErrandsLeftOut: true }) },
        errands.length ? joinSources([sources, ERRAND_SOURCES]) : sources,
      );
    },
  };
}
