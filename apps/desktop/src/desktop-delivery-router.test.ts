import { describe, expect, test } from "bun:test";
import { geminiEnabled, type ClientDelivery } from "@overseer/protocol";
import { desktopDeliveryRoute, forwardStagedDesktopDelivery } from "./desktop-delivery-router.ts";

/** Gemini tests run only with OVERSEER_ENABLE_GEMINI=1, the daemon's own switch. */
const geminiTest = test.skipIf(!geminiEnabled(process.env));

function delivery(kind: ClientDelivery["payload"]["kind"]): ClientDelivery {
  return { payload: { kind } } as ClientDelivery;
}

describe("desktop owning-client delivery router", () => {
  test("keeps renderer-owned status and late results out of the context consumer", () => {
    expect(desktopDeliveryRoute(delivery("voice_update_batch"))).toBe("renderer");
    expect(desktopDeliveryRoute(delivery("late_outcome"))).toBe("renderer");
    expect(desktopDeliveryRoute(delivery("context_snapshot"))).toBe("context");
  });

  geminiTest("releases a staged Gemini session before its context delivery exactly once", () => {
    const sent: string[] = [];
    let pendingGeminiSessionRaw: string | undefined = "session";
    forwardStagedDesktopDelivery({
      deliveryRaw: "context",
      contextStaged: true,
      pendingGeminiSessionRaw,
      send: (raw) => sent.push(raw),
      clearPendingGeminiSession: () => {
        pendingGeminiSessionRaw = undefined;
      },
    });
    expect(sent).toEqual(["session", "context"]);
    expect(pendingGeminiSessionRaw).toBeUndefined();

    forwardStagedDesktopDelivery({
      deliveryRaw: "receipt",
      contextStaged: false,
      pendingGeminiSessionRaw,
      send: (raw) => sent.push(raw),
      clearPendingGeminiSession: () => {
        pendingGeminiSessionRaw = undefined;
      },
    });
    expect(sent).toEqual(["session", "context", "receipt"]);
  });

  geminiTest("does not release a pending Gemini session without staged context", () => {
    const sent: string[] = [];
    let cleared = false;
    forwardStagedDesktopDelivery({
      deliveryRaw: "status",
      contextStaged: false,
      pendingGeminiSessionRaw: "session",
      send: (raw) => sent.push(raw),
      clearPendingGeminiSession: () => {
        cleared = true;
      },
    });
    expect(sent).toEqual(["status"]);
    expect(cleared).toBeFalse();
  });

  geminiTest(
    "preserves the pending session and withholds delivery when session forwarding fails",
    () => {
      const sent: string[] = [];
      let cleared = false;
      expect(() =>
        forwardStagedDesktopDelivery({
          deliveryRaw: "context",
          contextStaged: true,
          pendingGeminiSessionRaw: "session",
          send: (raw) => {
            sent.push(raw);
            if (raw === "session") throw new Error("renderer unavailable");
          },
          clearPendingGeminiSession: () => {
            cleared = true;
          },
        }),
      ).toThrow("renderer unavailable");
      expect(sent).toEqual(["session"]);
      expect(cleared).toBeFalse();
    },
  );
});
