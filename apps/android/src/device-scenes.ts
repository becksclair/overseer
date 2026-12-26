import type { DeviceSceneRequest } from "@overseer/protocol";
import type { ChatTimelineOptions } from "@overseer/ui/chat";
import type { AndroidThreadConnection } from "./thread-connection.ts";

/** Reads can poll again after reconnect. A tap belongs only to the connection that sent it. */
export function deviceScenes(
  thread: Pick<AndroidThreadConnection, "identity" | "ready">,
  post: (body: DeviceSceneRequest) => Promise<unknown>,
  onCall: () => boolean,
): NonNullable<ChatTimelineOptions["apparition"]> {
  return async (input, signal, source) => {
    signal?.throwIfAborted();
    const connection = thread.identity;
    if (!thread.ready || !connection || !source) throw new Error("Scene unavailable");
    // Only the voice needs to know where the items are on screen.
    if ("type" in input && input.type === "layout" && !onCall()) return;
    const { sessionId, connectionEpoch } = connection;
    const result = await post({ sessionId, connectionEpoch, source, input });
    signal?.throwIfAborted();
    if (!thread.ready || thread.identity !== connection) throw new Error("Scene session changed");
    return result;
  };
}
