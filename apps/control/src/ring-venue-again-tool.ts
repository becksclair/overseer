import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import type { RingAgain } from "./after-call-turn.ts";

export const ringVenueAgainToolName = "ring_venue_again";

const tool = {
  name: ringVenueAgainToolName,
  description:
    "Has the venue of this errand rung once more, to put right what was agreed on the call that just ended. The voice assistant makes that call and has the owner's request, but knows of this one only what you write here. The owner then reads that the matter is still open, and gets the report of the new call. The answer says when it will ring, or why it cannot.",
  inputSchema: z.strictObject({
    what_is_wrong: z
      .string()
      .trim()
      .min(1)
      .max(600)
      .describe(
        "What stands at the venue now, why it does not suit the owner, and what it can be changed to within their request.",
      ),
  }),
  validateRawArguments: true,
} as const;

/** For the last turn of a call that the assistant placed, in which it can turn out not to be done. */
export const ringVenueAgain = (ringAgain: RingAgain): OperatorToolBinding => ({
  tools: [tool],
  async invoke(_name, args) {
    const parsed = tool.inputSchema.safeParse(args);
    if (!parsed.success) return { kind: "denied", reason: "Say what is wrong in what_is_wrong." };
    return ringAgain(parsed.data.what_is_wrong);
  },
});
