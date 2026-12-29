/**
 * Shows on this computer that her JavaScript session is there and works, for a message typed in the
 * phone app and for calls. Run it from the checkout of the installed release:
 *
 *   bun --no-env-file scripts/check-javascript-session.ts
 *
 * The control service and the tools are the real ones, over a ledger in memory, with the `node_repl`
 * that a daemon on this computer finds. Nothing of the owner's is opened, no model is asked, and the
 * daemon that runs here is left alone. So this proves the release and the computer, not that process.
 * Set `OVERSEER_NODE_REPL_BIN` or `SKY_CUA_ROOT` for it if the daemon's service sets them.
 */
import { toolService } from "../apps/control/src/control-service-fixture.ts";
import {
  NODE_REPL_JS_TOOL_NAME,
  NodeReplWorkerPool,
  resolveNodeReplBinary,
  type NodeReplCallData,
} from "../apps/control/src/node-repl-worker.ts";
import { png } from "../apps/control/src/png-fixture.ts";

const surfaces = {
  "a message typed in the phone app": { owner: "android" },
  "a call in the app": { owner: "android", isSpoken: true },
  "a call on the phone line": { owner: "android", isSpoken: true, trust: { trustTier: "owner" } },
} as const;

const code = `
nodeRepl.write(String(6 * 7));
await nodeRepl.emitImage("data:image/png;base64,${png(16, 16).toString("base64")}");
`;

const binary = resolveNodeReplBinary();
console.log(binary ? `node_repl: ${binary}` : "No node_repl on this computer");
const pool = new NodeReplWorkerPool();
let failed = !binary;
try {
  await using at = toolService({ nodeRepl: { work: pool, chat: pool } }, "Check");
  for (const [surface, { owner, ...from }] of Object.entries(surfaces)) {
    const sessionId = crypto.randomUUID();
    await at.connect(sessionId, owner);
    const isSpoken = "isSpoken" in from;
    const tools = at.service.bindOperatorTools(
      at.scope(sessionId),
      isSpoken ? "read-only" : "user",
      Promise.resolve(true),
      () => true,
      { isCurrent: () => true, read: () => ({}) as never },
      undefined,
      false,
      isSpoken,
      "trust" in from ? from.trust : undefined,
    );
    const isBound = tools?.tools.some(({ name }) => name === NODE_REPL_JS_TOOL_NAME);
    const call = { toolCallId: crypto.randomUUID() };
    const result = isBound && (await tools?.invoke(NODE_REPL_JS_TOOL_NAME, { code }, call));
    const said = (result as { data?: NodeReplCallData } | undefined)?.data;
    const image = said?.images?.find((one) => "data" in one);
    const works = said?.text?.trim() === "42" && image !== undefined;
    failed ||= !works;
    at.finish(sessionId);
    const shown = image && "data" in image && `${image.mimeType}, ${image.data.length} characters`;
    console.log(
      `${works ? "ok  " : "FAIL"} ${surface}: ${
        isBound
          ? `answer ${said?.text?.trim() ?? JSON.stringify(result)}, picture ${shown || "none"}`
          : "not bound"
      }`,
    );
  }
} finally {
  await pool.close();
}
process.exitCode = failed ? 1 : 0;
