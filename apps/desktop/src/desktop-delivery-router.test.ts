import { describe, expect, test } from "bun:test";
import type { ClientDelivery } from "@overseer/protocol";
import { desktopDeliveryRoute } from "./desktop-delivery-router.ts";

function delivery(kind: ClientDelivery["payload"]["kind"]): ClientDelivery {
  return { payload: { kind } } as ClientDelivery;
}

describe("desktop owning-client delivery router", () => {
  test("keeps renderer-owned status and late results out of the context consumer", () => {
    expect(desktopDeliveryRoute(delivery("voice_update_batch"))).toBe("renderer");
    expect(desktopDeliveryRoute(delivery("late_outcome"))).toBe("renderer");
    expect(desktopDeliveryRoute(delivery("context_snapshot"))).toBe("context");
  });
});
