import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  NODE_REPL_JS_TOOL_NAME,
  NodeReplWorkerPool,
  type NodeReplEmittedImage,
  type NodeReplSessions,
} from "./node-repl-worker.ts";

/** The real definitions of the session's tools. Nothing is started. */
const definitions = new NodeReplWorkerPool({
  binaryPath: "node_repl",
  spawnProcess: () => {
    throw new Error("Nothing runs here");
  },
}).bind({ sessionId: "definitions" })!.tools;

export const PICTURE = {
  mimeType: "image/png",
  data: "UElDVFVSRQ==",
  width: 8,
  height: 6,
} satisfies NodeReplEmittedImage;

/** Sessions that say which one ran, show a picture, and note when each one was freed. */
export function fakeSessions() {
  const ran: string[] = [];
  const closed: string[] = [];
  const sessions: NodeReplSessions = {
    bind: ({ sessionId, isCurrent }): OperatorToolBinding => ({
      tools: definitions,
      async invoke(name) {
        if (isCurrent?.() === false) return { kind: "denied", reason: "Over" };
        ran.push(sessionId);
        const images = name === NODE_REPL_JS_TOOL_NAME ? [PICTURE] : [];
        const data = { text: `42 from ${sessionId}`, images, isError: false };
        return { kind: "untrusted", source: "node-repl", data };
      },
    }),
    endTurn: async () => true,
    closeSession: async (sessionId) => void closed.push(sessionId),
  };
  return { sessions, ran, closed };
}
