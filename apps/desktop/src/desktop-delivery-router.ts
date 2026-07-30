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
