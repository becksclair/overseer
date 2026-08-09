import { describe, expect, test } from "bun:test";
import {
  clientDeliverySchema,
  createOwningClientDeliveryController,
  type ClientDelivery,
  type OwningClientSession,
} from "./index.ts";

const identity: OwningClientSession = {
  type: "session",
  sessionId: "session-1",
  recipientId: "desktop-1",
  owner: "desktop",
  connectionEpoch: 1,
  threadGeneration: 1,
  contextEpoch: 1,
  provider: "openai",
  persona: { id: "default", revision: 1, displayName: "Default" },
  livePersona: { provider: "openai", voice: "alloy" },
};

function delivery(cursor: number, payload: ClientDelivery["payload"]): ClientDelivery {
  return clientDeliverySchema.parse({
    schemaVersion: 1,
    deliveryId: `delivery-${cursor}`,
    voiceSessionId: identity.sessionId,
    recipientId: identity.recipientId,
    owner: identity.owner,
    connectionEpoch: identity.connectionEpoch,
    threadGeneration: identity.threadGeneration,
    contextEpoch: identity.contextEpoch,
    cursor,
    payload,
    createdAt: "2026-08-09T00:00:00.000Z",
  });
}

function voice(cursor: number, kind: "accepted" | "progress") {
  return delivery(cursor, {
    kind: "voice_update_batch",
    batch: {
      policyVersion: 1,
      voiceSessionId: identity.sessionId,
      delegationId: "delegation-1",
      taskId: "task-1",
      threadGeneration: 1,
      contextEpoch: 1,
      connectionEpoch: 1,
      afterSourceSequence: kind === "accepted" ? 0 : 1,
      throughSourceSequence: kind === "accepted" ? 1 : 2,
      updates: [
        {
          policyVersion: 1,
          kind,
          terminal: false,
          voiceSessionId: identity.sessionId,
          delegationId: "delegation-1",
          taskId: "task-1",
          threadGeneration: 1,
          contextEpoch: 1,
          connectionEpoch: 1,
          sourceSequence: kind === "accepted" ? 1 : 2,
        },
      ],
      metrics: {
        retainedUpdates: 1,
        returnedUpdates: 1,
        admittedProgress: kind === "progress" ? 1 : 0,
        coalescedProgress: 0,
        admittedWaiting: 0,
        coalescedWaiting: 0,
      },
    },
  });
}

describe("owning-client delivery controller", () => {
  test("consumes context and voice deliveries contiguously, then acknowledges once", async () => {
    const sent: unknown[] = [];
    const statuses: string[] = [];
    const progress: string[] = [];
    const controller = createOwningClientDeliveryController({
      identity: () => identity,
      send: async (message) => void sent.push(message),
      onStatus: (status) => statuses.push(status?.kind ?? "empty"),
      onProgress: (update) => progress.push(update.kind),
      onContextSnapshot: async () => "acknowledge" as const,
    });
    await controller.handle({
      type: "client.delivery.batch",
      batch: {
        schemaVersion: 1,
        voiceSessionId: identity.sessionId,
        recipientId: identity.recipientId,
        owner: identity.owner,
        connectionEpoch: identity.connectionEpoch,
        threadGeneration: identity.threadGeneration,
        contextEpoch: identity.contextEpoch,
        afterCursor: 0,
        acknowledgedThroughCursor: 0,
        throughCursor: 3,
        deliveries: [
          delivery(1, {
            kind: "context_snapshot",
            snapshot: {
              schemaVersion: 1,
              snapshotId: "snapshot-1",
              tag: "overseer_context_snapshot",
              voiceSessionId: identity.sessionId,
              threadGeneration: 1,
              contextEpoch: 1,
              capturedThroughSequence: 0,
              possiblyStale: true,
              dialogue: [],
              tasks: [],
              metrics: {
                dialogue: {
                  maxItems: 12,
                  maxUtf8Bytes: 12000,
                  includedItems: 0,
                  includedUtf8Bytes: 0,
                  truncatedItems: 0,
                },
                tasks: {
                  maxItems: 8,
                  maxUtf8Bytes: 4000,
                  includedItems: 0,
                  includedUtf8Bytes: 0,
                  truncatedItems: 0,
                },
              },
            },
          }),
          voice(2, "accepted"),
          voice(3, "progress"),
        ],
      },
    });
    expect(controller.cursor()).toBe(3);
    expect(statuses.at(-1)).toBe("progress");
    expect(progress).toEqual(["progress"]);
    expect(sent).toEqual([expect.objectContaining({ type: "client.delivery.ack" })]);
  });

  test("keeps late requests pending until acknowledgement and runs presentation after it", async () => {
    const sent: unknown[] = [];
    const order: string[] = [];
    const controller = createOwningClientDeliveryController({
      identity: () => identity,
      send: async (message) => {
        sent.push(message);
        order.push((message as { type: string }).type);
      },
      onStatus: () => undefined,
      onLateOutcome: () => ({
        afterAcknowledgement: () => void order.push("present"),
      }),
      createRequestId: () => "request-1",
    });
    const response = controller.requestLateOutcome();
    await controller.handle({
      type: "client.delivery",
      delivery: {
        ...delivery(1, {
          kind: "late_outcome",
          outcome: { policyVersion: 1, information: "Done" },
        }),
        deliveryId: "late-outcome-recovery:request-1",
      },
    });
    expect(await response).toBe(true);
    expect(order).toEqual(["client.late_outcome.retrieve", "client.delivery.ack", "present"]);
    expect(sent).toHaveLength(2);
  });

  test("does not lose an acknowledged request when post-ack presentation fails", async () => {
    const errors: string[] = [];
    const controller = createOwningClientDeliveryController({
      identity: () => identity,
      send: async () => undefined,
      onStatus: () => undefined,
      onPresentationError: (error) => errors.push(error.message),
      onLateOutcome: () => ({
        afterAcknowledgement: () => {
          throw new Error("speech channel closed");
        },
      }),
      createRequestId: () => "request-2",
    });
    const response = controller.requestLateOutcome();
    await controller.handle({
      type: "client.delivery",
      delivery: {
        ...delivery(1, {
          kind: "late_outcome",
          outcome: { policyVersion: 1, information: "Done" },
        }),
        deliveryId: "late-outcome-recovery:request-2",
      },
    });
    expect(await response).toBe(true);
    expect(controller.cursor()).toBe(1);
    expect(errors).toEqual(["speech channel closed"]);
  });

  test("reads again after a contiguous cursor gap and leaves the cursor unchanged", async () => {
    const sent: unknown[] = [];
    const controller = createOwningClientDeliveryController({
      identity: () => identity,
      send: async (message) => void sent.push(message),
      onStatus: () => undefined,
    });
    await controller.handle({ type: "client.delivery", delivery: voice(2, "accepted") });
    expect(controller.cursor()).toBe(0);
    expect(sent).toEqual([
      expect.objectContaining({
        type: "client.delivery.read",
        request: expect.objectContaining({ afterCursor: 0 }),
      }),
    ]);
  });
});
