import type { Reach } from "@overseer/ui/conversation";

/**
 * What the header says about the connection. The chat knows better than a look at the service
 * whether anything arrives, so the two never say different things.
 */
export function connectionLabel({
  session,
  reach,
  isReady,
  isServiceUp,
}: {
  /** What a call or a connection that is being made says about itself. */
  session?: string;
  /** What the chat says. */
  reach: Reach;
  isReady: boolean;
  /** Undefined until somebody looked. */
  isServiceUp?: boolean;
}) {
  if (session !== undefined) return session;
  if (reach === "outdated") return "Needs update";
  if (reach === "offline") return "Offline";
  if (isReady || isServiceUp) return "Online";
  return isServiceUp === undefined ? "Checking…" : "Offline";
}
