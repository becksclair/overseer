import {
  assertOwningClientDeliveryFence,
  applyVoiceWorkStatusDelivery,
  clientDeliverySchema,
  parseClientDeliveryControlServerMessage,
  type ClientDelivery,
  type ClientDeliveryControlClientMessage,
  type ClientDeliveryReceipt,
  type OwningClientSession,
  type VoiceWorkStatus,
  consumedVoiceProgressUpdates,
  type VoiceUpdate,
} from "./index.ts";

export type ClientDeliveryContextDecision = "acknowledge" | "defer";

export type ClientDeliveryContextResult = {
  decision: ClientDeliveryContextDecision;
  afterAcknowledgement?: () => void | Promise<void>;
};

export type ClientDeliveryLateOutcomeResult = {
  requestId?: string;
  afterAcknowledgement?: () => void | Promise<void>;
};

type ContextSnapshotDelivery = ClientDelivery & {
  payload: Extract<ClientDelivery["payload"], { kind: "context_snapshot" }>;
};
type LateOutcomeDelivery = ClientDelivery & {
  payload: Extract<ClientDelivery["payload"], { kind: "late_outcome" }>;
};

export type OwningClientDeliveryControllerOptions = {
  identity: () => OwningClientSession | undefined;
  send: (message: ClientDeliveryControlClientMessage) => Promise<void>;
  onStatus: (status: VoiceWorkStatus | undefined) => void;
  onProgress?: (update: VoiceUpdate) => void;
  onContextSnapshot?: (
    delivery: ContextSnapshotDelivery,
  ) =>
    | ClientDeliveryContextDecision
    | ClientDeliveryContextResult
    | Promise<ClientDeliveryContextDecision | ClientDeliveryContextResult>;
  onLateOutcome?: (
    delivery: LateOutcomeDelivery,
  ) => ClientDeliveryLateOutcomeResult | Promise<ClientDeliveryLateOutcomeResult>;
  onReceipt?: (receipt: ClientDeliveryReceipt) => void | Promise<void>;
  onPresentationError?: (error: Error) => void;
  createRequestId?: () => string;
};

export type OwningClientDeliveryController = {
  handle(input: unknown): Promise<void>;
  read(): Promise<void>;
  requestLateOutcome(): Promise<boolean>;
  rejectPending(error: Error): void;
  reset(): void;
  cursor(): number;
};

type PendingRequest = {
  resolve: (value: boolean) => void;
  reject: (error: Error) => void;
};

function deliveryFence(identity: OwningClientSession) {
  return {
    voiceSessionId: identity.sessionId,
    recipientId: identity.recipientId,
    owner: identity.owner,
    connectionEpoch: identity.connectionEpoch,
    expectedThreadGeneration: identity.threadGeneration,
    expectedContextEpoch: identity.contextEpoch,
  } as const;
}

export function createOwningClientDeliveryController(
  options: OwningClientDeliveryControllerOptions,
): OwningClientDeliveryController {
  let status: VoiceWorkStatus | undefined;
  let acknowledgedCursor = 0;
  const pending = new Map<string, PendingRequest>();

  const currentIdentity = (): OwningClientSession => {
    const identity = options.identity();
    if (!identity) throw new Error("Control session is not ready");
    return identity;
  };

  const acknowledge = async (identity: OwningClientSession, throughCursor: number) => {
    await options.send({
      type: "client.delivery.ack",
      ack: { ...deliveryFence(identity), throughCursor, receipt: "local_client" },
    });
  };

  const settle = (requestIds: readonly string[], error?: Error) => {
    for (const requestId of requestIds) {
      const request = pending.get(requestId);
      if (!request) continue;
      if (error) request.reject(error);
      else request.resolve(true);
      pending.delete(requestId);
    }
  };

  const handle = async (input: unknown): Promise<void> => {
    const identity = currentIdentity();
    const message = parseClientDeliveryControlServerMessage(input);
    if (message.type === "client.delivery.receipt") {
      assertOwningClientDeliveryFence(identity, message.receipt);
      await options.onReceipt?.(message.receipt);
      acknowledgedCursor = Math.max(acknowledgedCursor, message.receipt.throughCursor);
      return;
    }
    if (message.type === "client.late_outcome.empty") {
      assertOwningClientDeliveryFence(identity, message.result);
      const request = pending.get(message.result.requestId);
      if (request) {
        request.resolve(false);
        pending.delete(message.result.requestId);
      }
      return;
    }

    const deliveries =
      message.type === "client.delivery" ? [message.delivery] : message.batch.deliveries;
    if (message.type === "client.delivery.batch")
      assertOwningClientDeliveryFence(identity, message.batch);
    const beforeCursor = acknowledgedCursor;
    const beforeStatus = status;
    const requestIds: string[] = [];
    const afterAcknowledgement: Array<() => void | Promise<void>> = [];
    let blocked = false;
    for (const raw of deliveries) {
      const delivery = clientDeliverySchema.parse(raw);
      assertOwningClientDeliveryFence(identity, delivery);
      if (delivery.cursor <= acknowledgedCursor) continue;
      if (delivery.cursor !== acknowledgedCursor + 1) {
        blocked = true;
        break;
      }
      if (delivery.payload.kind === "context_snapshot") {
        const contextResult = await options.onContextSnapshot?.(
          delivery as ContextSnapshotDelivery,
        );
        const decision =
          typeof contextResult === "string" ? contextResult : contextResult?.decision;
        if (decision === "defer") {
          blocked = true;
          break;
        }
        if (typeof contextResult === "object" && contextResult.afterAcknowledgement)
          afterAcknowledgement.push(contextResult.afterAcknowledgement);
      } else if (delivery.payload.kind === "late_outcome") {
        const result = await options.onLateOutcome?.(delivery as LateOutcomeDelivery);
        const requestId =
          result?.requestId ?? delivery.deliveryId.replace(/^late-outcome-recovery:/, "");
        requestIds.push(requestId);
        if (result?.afterAcknowledgement) afterAcknowledgement.push(result.afterAcknowledgement);
      } else {
        const next = applyVoiceWorkStatusDelivery(status, identity, delivery);
        if (!next.applied) {
          blocked = true;
          break;
        }
        status = next.status;
      }
      acknowledgedCursor = delivery.cursor;
    }

    options.onStatus(status);
    if (acknowledgedCursor > beforeCursor) {
      try {
        await acknowledge(identity, acknowledgedCursor);
      } catch (error) {
        acknowledgedCursor = beforeCursor;
        status = beforeStatus;
        options.onStatus(status);
        const failure =
          error instanceof Error ? error : new Error("Delivery acknowledgement failed");
        settle(requestIds, failure);
        throw error;
      }
      for (const callback of afterAcknowledgement)
        try {
          await callback();
        } catch (error) {
          options.onPresentationError?.(
            error instanceof Error ? error : new Error("Delivery presentation failed"),
          );
        }
      settle(requestIds);
      for (const update of consumedVoiceProgressUpdates(
        identity,
        beforeCursor,
        acknowledgedCursor,
        deliveries,
      ))
        options.onProgress?.(update);
    }
    if (blocked && message.type === "client.delivery") await controller.read();
  };

  const controller: OwningClientDeliveryController = {
    handle,
    async read() {
      const identity = currentIdentity();
      await options.send({
        type: "client.delivery.read",
        request: { ...deliveryFence(identity), afterCursor: acknowledgedCursor },
      });
    },
    async requestLateOutcome() {
      const identity = currentIdentity();
      const requestId = options.createRequestId?.() ?? crypto.randomUUID();
      const response = new Promise<boolean>((resolve, reject) =>
        pending.set(requestId, { resolve, reject }),
      );
      try {
        await options.send({
          type: "client.late_outcome.retrieve",
          request: { ...deliveryFence(identity), requestId },
        });
      } catch (error) {
        pending.delete(requestId);
        throw error;
      }
      return response;
    },
    rejectPending(error) {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    },
    reset() {
      const error = new Error("Owning-client delivery session reset");
      for (const request of pending.values()) request.reject(error);
      pending.clear();
      status = undefined;
      acknowledgedCursor = 0;
    },
    cursor: () => acknowledgedCursor,
  };
  return controller;
}
