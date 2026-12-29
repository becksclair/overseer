import { currentModelToolName, type OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

/** What the record says about the task immediately before the request. */
export type PreviousTask = {
  /** The record allows that this request corrects that read. */
  isCorrectable(read: z.infer<typeof correctableReads>): Promise<boolean>;
};

export const markCorrectionToolName = "mark_owner_correction";

/** The reads a correction can name. They match the reads that brain evidence confirms. */
export const correctableReads = z.enum([
  "get_daemon_health",
  currentModelToolName,
  "get_session_voice",
]);

export const correctionInput = z.strictObject({
  previousRead: correctableReads.describe(
    "The read the owner's previous task made, which they are now correcting.",
  ),
});

// Results are bare receipt codes, so the Brain keeps them out of its untrusted context.
export const correctionRecorded = { kind: "result", status: "correction-recorded" } as const;

const tools = [
  {
    name: markCorrectionToolName,
    description:
      "Record that the owner is correcting the previous task because it checked the wrong thing, " +
      "for example they wanted the requested model, not the saved voice. Name the read that " +
      "previous task made, then make the read they wanted. Not for a new, unrelated request. A " +
      "correction counts only if the record shows that read, and no other, in the previous task. " +
      "Recorded means noted. It is learned from only if this request then makes the read they " +
      "wanted and does nothing else.",
    inputSchema: correctionInput,
    validateRawArguments: true as const,
  },
];

const denied = (reason: string) => ({ kind: "denied", reason }) as const;
const stale = denied("Tool binding is no longer active");

/**
 * The correction tool for one eligible owner dispatch. The host passes `previous` only for a typed owner
 * request with no attachments or excluded history, and owns its authority checks.
 */
export function bindBrainLearningTools(
  isCurrent: () => boolean,
  previous: PreviousTask,
): OperatorToolBinding {
  let marked = false;
  return {
    tools,
    async invoke(name, args, call) {
      const current = () => !call.signal?.aborted && isCurrent() === true;
      if (!current()) return stale;
      // Content the owner did not type cannot claim a correction.
      if (call.untrustedSources?.length)
        return denied(
          "Only the owner's own words can do this, and other text came with this request, such as what was said on a call. Nothing was recorded",
        );
      // The whole request is kept out of what is learned from.
      if (call.sources === "kept-out")
        return denied(
          "This request draws on something private, which nothing is learned from. Nothing was recorded",
        );
      if (name === markCorrectionToolName) {
        const input = correctionInput.safeParse(args);
        if (!input.success) return denied("Invalid arguments");
        if (marked) return denied("A correction was already named in this request");
        marked = true;
        const isCorrectable = await previous.isCorrectable(input.data.previousRead);
        // A refusal names nothing, so another read can still be named.
        marked = isCorrectable;
        if (!current()) return stale;
        return isCorrectable
          ? correctionRecorded
          : denied(
              "Nothing can be learned from this correction. The record has to show that the task before did nothing but that read, and nothing may have been added to this request while it ran. Nothing was recorded",
            );
      }
      return denied("Unknown learning tool");
    },
  };
}
