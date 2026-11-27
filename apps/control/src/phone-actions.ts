import type { ServerWebSocket } from "bun";
import { isCoordinates } from "./phone-places.ts";
import type { PhoneAction, PhoneResult } from "./phone-mcp.ts";

type WireSocket = Pick<ServerWebSocket, "send">;
type Pending = {
  socket: WireSocket;
  sessionId: string;
  epoch: number;
  kind: PhoneAction["kind"];
  finish(result: PhoneResult): void;
};
const uncertain = (): PhoneResult => ({
  status: "unavailable",
  message: "The device did not confirm the result. Check its state before retrying.",
});

function phoneResult(value: unknown, kind: PhoneAction["kind"]): PhoneResult {
  if (value && typeof value === "object" && "status" in value) {
    const result = value as PhoneResult;
    if (
      result.status === "unavailable" ||
      (kind !== "location" && (result.status === "opened" || result.status === "awaiting_tap"))
    ) {
      return {
        status: result.status,
        ...(typeof result.message === "string" ? { message: result.message.slice(0, 320) } : {}),
      };
    }
    if (kind === "location" && result.status === "location" && isCoordinates(result)) {
      return {
        status: "location",
        latitude: result.latitude,
        longitude: result.longitude,
        ...(typeof result.accuracyMeters === "number" &&
        Number.isFinite(result.accuracyMeters) &&
        result.accuracyMeters >= 0
          ? { accuracyMeters: result.accuracyMeters }
          : {}),
      };
    }
  }
  return uncertain();
}

/** Commands are delivered once, only to the current device socket. They never enter replay. */
export class PhoneActions {
  readonly #pending = new Map<string, Pending>();

  send(
    socket: WireSocket,
    sessionId: string,
    epoch: number,
    action: PhoneAction,
  ): Promise<PhoneResult> {
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result: PhoneResult) => {
        clearTimeout(timeout);
        this.#pending.delete(requestId);
        resolve(result);
      };
      const timeout = setTimeout(
        () => finish(uncertain()),
        action.kind === "location" ? 40_000 : 10_000,
      );
      this.#pending.set(requestId, { socket, sessionId, epoch, kind: action.kind, finish });
      try {
        if (
          socket.send(
            JSON.stringify({
              type: "phone.action",
              requestId,
              sessionId,
              connectionEpoch: epoch,
              action,
            }),
          ) === 0
        )
          finish(uncertain());
      } catch {
        finish(uncertain());
      }
    });
  }

  receive(
    socket: WireSocket,
    value: {
      requestId?: unknown;
      sessionId?: unknown;
      connectionEpoch?: unknown;
      result?: unknown;
    },
  ) {
    const pending =
      typeof value.requestId === "string" ? this.#pending.get(value.requestId) : undefined;
    if (
      pending &&
      pending.socket === socket &&
      pending.sessionId === value.sessionId &&
      pending.epoch === value.connectionEpoch
    )
      pending.finish(phoneResult(value.result, pending.kind));
  }

  disconnect(socket: WireSocket) {
    for (const pending of this.#pending.values())
      if (pending.socket === socket) pending.finish(uncertain());
  }
}
