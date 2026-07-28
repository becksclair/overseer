export interface GeminiSessionResumptionUpdate {
  resumable?: boolean;
  newHandle?: string;
}

export type GeminiReconnectTrigger = "go-away" | "transport-closed";

export type GeminiReconnectPlan =
  | {
      kind: "resume";
      trigger: GeminiReconnectTrigger;
      handle: string;
      sessionResumption: { handle: string };
    }
  | {
      kind: "fail-closed";
      trigger: GeminiReconnectTrigger;
      reason: "no-resumption-update" | "provider-non-resumable" | "invalid-resumption-update";
    };

type ResumptionState =
  | { kind: "unknown" }
  | { kind: "resumable"; handle: string }
  | { kind: "non-resumable" }
  | { kind: "invalid-update" };

/**
 * Tracks only provider-advertised checkpoint resumability.
 *
 * This deliberately does not claim transparent audio continuity. That requires
 * indexed client-message buffering and replay in the transport integration.
 */
export class GeminiSessionResumption {
  #state: ResumptionState = { kind: "unknown" };

  accept(update: GeminiSessionResumptionUpdate): void {
    if (
      update.resumable === true &&
      typeof update.newHandle === "string" &&
      update.newHandle.length > 0
    ) {
      this.#state = { kind: "resumable", handle: update.newHandle };
      return;
    }
    if (update.resumable === false) {
      this.#state = { kind: "non-resumable" };
      return;
    }
    this.#state = { kind: "invalid-update" };
  }

  plan(trigger: GeminiReconnectTrigger): GeminiReconnectPlan {
    if (this.#state.kind === "resumable") {
      return {
        kind: "resume",
        trigger,
        handle: this.#state.handle,
        sessionResumption: { handle: this.#state.handle },
      };
    }
    return {
      kind: "fail-closed",
      trigger,
      reason:
        this.#state.kind === "unknown"
          ? "no-resumption-update"
          : this.#state.kind === "non-resumable"
            ? "provider-non-resumable"
            : "invalid-resumption-update",
    };
  }
}
