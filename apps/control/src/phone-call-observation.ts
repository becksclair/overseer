import type { PhoneCallDirection } from "@overseer/protocol";
import type { PhoneCallLearningStore } from "./phone-call-learning.ts";

export const keypadDocRef = "phone keypad";

/** One per external call, shared across replacement media legs. Deliberately accepts no
 * transcript, caller identifier, command arguments, error strings or model-generated text. */
export class PhoneCallObservation {
  readonly #id = crypto.randomUUID();
  #finished = false;
  keypadFailed = false;
  transferFailed = false;

  constructor(readonly direction: PhoneCallDirection) {}

  finish(store: PhoneCallLearningStore, ending: "completed" | "transferred" | "disconnected") {
    if (this.#finished) return;
    const transferFailed = this.transferFailed && ending !== "transferred";
    store.recordEpisodeOutcome({
      callSessionId: this.#id,
      direction: this.direction,
      outcome: transferFailed ? "transfer_failed" : ending,
      ...(this.transferFailed && {
        transferFailures: [
          {
            target: "owner",
            reason: "handoff_not_confirmed",
            summary: "The phone bridge did not confirm an owner takeover attempt.",
            suggestedProcedure:
              "Wait for confirmation of a handoff before telling the caller the transfer succeeded.",
          },
        ],
      }),
      ...(this.keypadFailed && {
        docGaps: [
          {
            docRef: keypadDocRef,
            summary: "The phone bridge reported a failed keypad operation.",
            suggestedProcedure:
              "After a failed keypad operation, check the current menu before retrying. Do not assume the previous input was accepted.",
          },
        ],
      }),
    });
    this.#finished = true;
  }
}
