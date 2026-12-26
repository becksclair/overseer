import { describe, expect, test } from "bun:test";
import type { ClientDelivery } from "@overseer/protocol";
import { createLateOutcomeClient } from "./late-outcome-client.ts";

function delivery(): ClientDelivery {
  return {
    deliveryId: "late-outcome-recovery:request-1",
    voiceSessionId: "session-1",
    threadGeneration: 1,
    contextEpoch: 1,
    payload: { kind: "late_outcome", outcome: { information: "The build passed." } },
  } as ClientDelivery;
}

function automaticDelivery(): ClientDelivery {
  return {
    ...delivery(),
    deliveryId: "late-outcome-reentry:session-1:1",
    payload: {
      kind: "late_outcome",
      outcome: { information: "The build passed.", presentation: "automatic_reentry" },
    },
  } as ClientDelivery;
}

describe("desktop late-outcome client", () => {
  test("persists before one local render and resolves the correlated request", async () => {
    const records = new Map<string, string>();
    const events: string[] = [];
    const client = createLateOutcomeClient({
      storage: {
        getItem: (key) => records.get(key) ?? null,
        setItem: (key, value) => void records.set(key, value),
      },
      render: (information) => events.push(information),
      reenter: () => undefined,
    });
    const response = client.begin("request-1");
    const requestId = client.apply(delivery());
    client.apply(delivery());
    client.resolve([requestId]);
    expect(await response).toBe(true);
    expect(events).toEqual(["The build passed."]);
    expect(records.size).toBe(1);
  });

  test("settles empty and disconnected requests", async () => {
    const client = createLateOutcomeClient({
      storage: { getItem: () => null, setItem: () => undefined },
      render: () => undefined,
      reenter: () => undefined,
    });
    const empty = client.begin("empty");
    client.resolveEmpty("empty");
    expect(await empty).toBe(false);
    const disconnected = client.begin("lost");
    client.rejectAll(new Error("disconnected"));
    await expect(disconnected).rejects.toThrow("disconnected");
  });

  test("gives the voice an automatic re-entry exactly once, and leaves the chat as it is", () => {
    const records = new Map<string, string>();
    const rendered: string[] = [];
    const injected: string[] = [];
    const client = createLateOutcomeClient({
      storage: {
        getItem: (key) => records.get(key) ?? null,
        setItem: (key, value) => void records.set(key, value),
      },
      render: (information) => rendered.push(information),
      reenter: (information) => injected.push(information),
    });
    client.apply(automaticDelivery());
    client.apply(automaticDelivery());
    expect(rendered).toEqual([]);
    expect(injected).toEqual(["The build passed."]);
  });
});
