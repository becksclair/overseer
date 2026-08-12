import type { ClientDelivery } from "@overseer/protocol";

export type DesktopDeliveryRoute = "renderer" | "context";

export function desktopDeliveryRoute(delivery: ClientDelivery): DesktopDeliveryRoute {
  switch (delivery.payload.kind) {
    case "voice_update_batch":
    case "late_outcome":
      return "renderer";
    case "context_snapshot":
      return "context";
  }
}

export function forwardStagedDesktopDelivery(options: {
  deliveryRaw: string;
  contextStaged: boolean;
  pendingGeminiSessionRaw?: string;
  send(raw: string): void;
  clearPendingGeminiSession(): void;
}): void {
  if (options.contextStaged && options.pendingGeminiSessionRaw) {
    options.send(options.pendingGeminiSessionRaw);
    options.clearPendingGeminiSession();
  }
  options.send(options.deliveryRaw);
}
