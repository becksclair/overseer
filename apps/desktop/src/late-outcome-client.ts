import type { ClientDelivery } from "@overseer/protocol";

export interface LateOutcomeClient {
  begin(requestId: string): Promise<boolean>;
  cancel(requestId: string): void;
  resolveEmpty(requestId: string): void;
  apply(delivery: ClientDelivery): string;
  resolve(requestIds: readonly string[]): void;
  reject(requestIds: readonly string[], error: Error): void;
  rejectAll(error: Error): void;
}

export function createLateOutcomeClient(options: {
  storage: Pick<Storage, "getItem" | "setItem">;
  render(information: string): void;
  /** Gives the voice the outcome of work from an earlier call. */
  reenter(information: string): void;
}): LateOutcomeClient {
  const rendered = new Set<string>();
  const pending = new Map<string, { resolve(value: boolean): void; reject(error: Error): void }>();

  const settle = (
    requestIds: readonly string[],
    operation: "resolve" | "reject",
    error?: Error,
  ) => {
    for (const requestId of requestIds) {
      const request = pending.get(requestId);
      if (operation === "resolve") request?.resolve(true);
      else if (error) request?.reject(error);
      pending.delete(requestId);
    }
  };

  return {
    begin(requestId) {
      return new Promise<boolean>((resolve, reject) => pending.set(requestId, { resolve, reject }));
    },
    cancel(requestId) {
      pending.delete(requestId);
    },
    resolveEmpty(requestId) {
      pending.get(requestId)?.resolve(false);
      pending.delete(requestId);
    },
    apply(delivery) {
      if (delivery.payload.kind !== "late_outcome")
        throw new Error("late-outcome client received another delivery kind");
      const storageKey = `overseer.lateOutcomeDelivery:${delivery.deliveryId}`;
      const previouslySurfaced = options.storage.getItem(storageKey) !== null;
      options.storage.setItem(
        storageKey,
        JSON.stringify({
          sessionId: delivery.voiceSessionId,
          threadGeneration: delivery.threadGeneration,
          contextEpoch: delivery.contextEpoch,
          information: delivery.payload.outcome.information,
        }),
      );
      if (!previouslySurfaced && !rendered.has(delivery.deliveryId)) {
        rendered.add(delivery.deliveryId);
        const { information, presentation } = delivery.payload.outcome;
        // The chat already shows how the work ended, so only the voice is given it.
        if (presentation === "automatic_reentry") options.reenter(information);
        else options.render(information);
      }
      return delivery.deliveryId.replace(/^late-outcome-recovery:/, "");
    },
    resolve(requestIds) {
      settle(requestIds, "resolve");
    },
    reject(requestIds, error) {
      settle(requestIds, "reject", error);
    },
    rejectAll(error) {
      settle([...pending.keys()], "reject", error);
    },
  };
}
