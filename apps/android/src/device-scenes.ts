import type { DeviceSceneRequest, EventEnvelope } from "@overseer/protocol";
import type { ChatTimelineOptions } from "@overseer/ui/chat";
import type { AndroidThreadConnection } from "./thread-connection.ts";

type Activity = NonNullable<ChatTimelineOptions["sceneActivity"]>;

export function deviceSceneActivity(
  read: Activity["read"],
  here?: (watch: string) => Promise<boolean>,
) {
  const layouts = new Map<string, { changed(): void; seen(): void }>();
  const listeners = new Set<() => void>();
  const conversation = new Set<() => void>();
  let state = read();
  return {
    read: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    onConversationChange(notify: () => void) {
      conversation.add(notify);
      return () => conversation.delete(notify);
    },
    changed(watch: string) {
      layouts.get(watch)?.changed();
    },
    seen(watch: string) {
      layouts.get(watch)?.seen();
    },
    watchLayout:
      here &&
      ((watch: string, changed: () => void, seen: () => void) => {
        const owner = state.connection;
        layouts.set(watch, { changed, seen });
        return {
          renew: async () =>
            owner && state.connection === owner && state.onCall && !state.covered
              ? here(watch)
              : false,
          stop: () => {
            layouts.delete(watch);
          },
        };
      }),
    received(type: EventEnvelope["type"]) {
      switch (type) {
        case "UserTurnFinal":
        case "AssistantTurnFinal":
        case "TaskDisplay":
        case "TaskAccepted":
        case "TaskCompleted":
        case "TaskFailed":
        case "TaskCancelled":
          for (const notify of conversation) notify();
      }
    },
    update() {
      const next = read();
      if (
        next.connection === state.connection &&
        next.covered === state.covered &&
        next.onCall === state.onCall
      )
        return;
      state = next;
      for (const notify of listeners) notify();
    },
    refused(error: unknown) {
      const code = (error as { code?: unknown } | null)?.code;
      return code === "HTTP_401" || code === "HTTP_403";
    },
  };
}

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
