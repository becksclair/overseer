import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";

/** One call to a tool, as a script has the model make it. */
export const toolCall = (name: string, args: object) => ({ name, args: JSON.stringify(args) });
export const mailTool = (tool: string) => "fastmail-mcp/fastmail-mcp/" + tool;
export const mailCall = (tool: string, args: object) =>
  toolCall("read_connected_app", {
    plugin: "fastmail-mcp",
    server: "fastmail-mcp",
    tool,
    argumentsJson: JSON.stringify(args),
  });

/** A script in place of every model of a lab, so that a rehearsal needs no key and costs nothing. */
export async function startModelStandIn(scratch: string, { lookUp = false } = {}) {
  const model = startCodexSseFixture({ lookUp });
  const credentials = join(scratch, "sign-in.json");
  const signIn = fakeCodexCredentials();
  signIn["openai-codex"].expires = Date.now() + 24 * 3_600_000;
  // The wall looks for the token in what the daemon leaves, and the usual one stands in the source.
  signIn["openai-codex"].access += crypto.randomUUID();
  await writeFile(credentials, JSON.stringify(signIn), { mode: 0o600 });
  Object.assign(process.env, {
    OVERSEER_BRAIN_MODEL: "gpt-6.1-terra",
    OVERSEER_BRAIN_CREDENTIALS: credentials,
    OVERSEER_BRAIN_BASE_URL: model.baseUrl,
    OVERSEER_CHAT_MODEL: "gpt-6.2-sol",
  });
  delete process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
  return Object.assign(model, { port: Number(new URL(model.baseUrl).port) });
}
