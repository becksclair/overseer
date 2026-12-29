/**
 * Tries what typed chat runs on (docs/kate-in-text.md) against a stand-in for Anthropic. It reads no
 * key and costs nothing.
 *
 *   bun scripts/chat-model-lab.ts "Hello" "And again"
 *   bun scripts/chat-model-lab.ts --refuse 429:enforced_spend_limit_reached "Hello"
 *   bun scripts/chat-model-lab.ts --no-key "Hello"
 *
 * `OVERSEER_CHAT_MODEL` and `OVERSEER_CHAT_EFFORT` choose as they do for the daemon, among the Claude
 * models. `--refuse`
 * makes the stand-in answer every request with that status, and error code if one follows it.
 */
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  FIXTURE_ANTHROPIC_KEY,
  startAnthropicFixture,
} from "../packages/brain-operator/src/testing/anthropic-fixture.ts";
import { chatModelFromEnvironment } from "../apps/control/src/operator-drivers.ts";

const { values, positionals } = parseArgs({
  options: { refuse: { type: "string" }, "no-key": { type: "boolean" } },
  allowPositionals: true,
});
const model = chatModelFromEnvironment(process.env);
if (model.instanceId !== "anthropic")
  throw new Error("The stand-in answers for Claude models only");
const standIn = startAnthropicFixture();
if (values.refuse) {
  const [status, code] = values.refuse.split(":");
  const error = { details: { error_code: code } };
  standIn.fail(Number(status), JSON.stringify({ type: "error", error }));
}
const directory = await mkdtemp(join(tmpdir(), "chat-model-lab-"));
const keyFile = join(directory, "anthropic.json");
if (!values["no-key"]) {
  const key = { anthropic: { type: "api_key", key: FIXTURE_ANTHROPIC_KEY } };
  await writeFile(keyFile, JSON.stringify(key), { mode: 0o600 });
}
const manager = new OwnersManager({
  systemPrompt: "Chat model lab",
  anthropicKeyFile: keyFile,
  anthropicTestBaseUrl: standIn.baseUrl,
});

try {
  const operator = await manager.create("chat-model-lab", 1, model);
  console.log(`${model.model} at ${model.options[0]!.value} effort, against a stand-in`);
  for (const [index, text] of positionals.entries()) {
    const events = (await operator.events())[Symbol.asyncIterator]();
    console.log(`> ${text}`);
    const sent = await operator.dispatch({ kind: "prompt", text, commandId: `c${index}` });
    if (sent.kind !== "accepted") {
      console.log(`Not sent: ${sent.reason}`);
      continue;
    }
    for (;;) {
      const { value, done } = await events.next();
      if (done) break;
      if (value.kind === "assistant-text") console.log(value.text);
      if (value.kind === "failed") console.log(`Failed: ${value.message}`);
      if (value.kind === "completed" || value.kind === "failed") break;
    }
  }
  const last = standIn.requests.at(-1);
  if (last)
    console.log(
      `\n${standIn.requests.length} request(s); the last asked ${last.model} at ${String(last.effort)} effort`,
    );
} finally {
  await manager.close();
  await standIn.stop();
  await rm(directory, { recursive: true, force: true });
}
