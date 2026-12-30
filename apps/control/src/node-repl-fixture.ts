import { inspect } from "node:util";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  NODE_REPL_JS_TOOL_NAME,
  NodeReplWorkerPool,
  type NodeReplEmittedImage,
  type NodeReplSessions,
} from "./node-repl-worker.ts";
import { accessOf, type AtEnd, scriptWith, SESSION_TOOLS_SETUP } from "./session-script.ts";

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

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
/** Her session where there is no node_repl: scripts run here, and nothing stays for the next one. */
export const sessionHere = (): OperatorToolBinding => ({
  tools: definitions,
  async invoke(name, args, call) {
    if (name !== NODE_REPL_JS_TOOL_NAME) return { kind: "denied", reason: "Not here" };
    const written: string[] = [];
    let atEnd: AtEnd | undefined;
    const nodeRepl = {
      setResponseMeta: (meta: { atEnd: AtEnd }) => void ({ atEnd } = meta),
      write: (value: unknown) =>
        void written.push(typeof value === "string" ? value : inspect(value)),
    };
    const access = accessOf.get(call)!;
    const own = { nodeRepl };
    const script = new AsyncFunction(
      "globalThis",
      `with (globalThis) { ${SESSION_TOOLS_SETUP} ${scriptWith(access, (args as { code: string }).code)} }`,
    );
    let isError = false;
    try {
      await script(own);
    } catch (error) {
      isError = true;
      written.push(String(error));
    }
    const ask = async () => Reflect.get(own, "__overseer")?.left(access.key) ?? null;
    await access.settled(ask, atEnd);
    const data = { text: written.join("\n"), images: [], isError };
    return { kind: "untrusted", source: "node-repl", data };
  },
});
