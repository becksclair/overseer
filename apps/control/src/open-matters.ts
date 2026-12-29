import type { OperatorLane, OperatorToolBinding } from "@overseer/operator-contract";
import {
  isObjectiveOpen,
  joinSources,
  PHONE_ERRAND_STATES,
  type PhoneErrandState,
  type Sources,
} from "@overseer/protocol";
import { z } from "zod";
import type { Ledger } from "./ledger.ts";
import { ThreadObjectives } from "./objective-access.ts";
import { previewLookups } from "./objective-evidence.ts";
import { asOutside } from "./source-labels.ts";

const OPEN_ERRANDS: PhoneErrandState[] = [
  "pending_dial",
  "dialing",
  "active",
  "awaiting_venue_callback",
  "awaiting_owner_input",
  "scheduled_retry",
];
const FINISHED_ERRANDS = PHONE_ERRAND_STATES.filter((state) => !OPEN_ERRANDS.includes(state));
/** As many as the store gives at once. */
const MOST_ERRANDS = 500;
/** An errand holds what a business said on the phone. */
const ERRAND_SOURCES = asOutside([{ kind: "session" }]);

const tool = {
  name: "read_open_matters",
  description:
    "What the owner has going on: lasting goals and phone errands. Without an id it lists the open ones, or the finished ones if you ask. With an id it opens one with its steps, what was found and said, and what it waits for. A goal seldom holds the details: those are in the owner's notes, mail and messages. Supply evidenceId to expand a saved lookup of a goal.",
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

/** The owner's goals and phone errands. A call can add to a goal what it brought, and nothing else. */
export function openMatters(
  ledger: Ledger,
  thread: { sessionId: string; lane: OperatorLane },
): OperatorToolBinding {
  const { phoneErrands } = ledger;
  return {
    tools: [tool, note],
    async invoke(name, args, { toolCallId }) {
      if (name === note.name) {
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
        return errand
          ? result({ errand, calls: phoneErrands.listAttempts(id) }, ERRAND_SOURCES)
          : { kind: "denied", reason: "Nothing has that id. List the open matters." };
      }

      const { objectives: goals, sources } = objectives.list({ isOpen: which === "open" });
      const errands = phoneErrands
        .listErrands({
          states: which === "open" ? OPEN_ERRANDS : FINISHED_ERRANDS,
          limit: MOST_ERRANDS,
        })
        .map(({ errandId, venueName, goal, state, outcomeClassification, updatedAt }) => ({
          id: errandId,
          venueName,
          goal,
          state,
          outcomeClassification,
          updatedAt,
        }));
      return result(
        { goals, errands, ...(errands.length === MOST_ERRANDS && { olderErrandsLeftOut: true }) },
        errands.length ? joinSources([sources, ERRAND_SOURCES]) : sources,
      );
    },
  };
}
