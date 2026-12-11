/**
 * Entry point compiled by `compiled.test.ts` with overseerd's `bun build --compile` flags. Probes
 * the Ollama Cloud child route and runs one child turn against the loopback completions fixture,
 * then prints `RESULT {json}` and returns. Without `OLLAMA_CREDENTIALS` the child must be refused.
 */
import type { OperatorEvent } from "@overseer/operator-contract";
import { OLLAMA_CLOUD_PROVIDER, OllamaCloudChildManager } from "../index.ts";

const credentialsFile = process.env.OLLAMA_CREDENTIALS || undefined;
const manager = new OllamaCloudChildManager({
  ...(credentialsFile && { credentialsFile }),
  baseUrl: process.env.OLLAMA_BASE_URL!,
});
const probe = await manager.probe().then(
  () => "available",
  (error: { reason?: string }) => error.reason ?? "error",
);
const child = await manager.createEphemeral(
  "compiled",
  {
    instanceId: OLLAMA_CLOUD_PROVIDER,
    model: "gpt-oss:120b",
    options: [{ id: "reasoningEffort", value: process.env.OLLAMA_EFFORT! }],
  },
  "You are a compiled test child.",
);
const controller = new AbortController();
const events = (await child.events(controller.signal))[Symbol.asyncIterator]();
const dispatched = await child.dispatch({
  kind: "prompt",
  text: "compiled hello",
  commandId: "c1",
});
const seen: OperatorEvent[] = [];
while (dispatched.kind === "accepted") {
  const next = await events.next();
  if (next.done) break;
  seen.push(next.value);
  if (["completed", "failed", "cancelled"].includes(next.value.kind)) break;
}
controller.abort();
await manager.close();
console.log(
  `RESULT ${JSON.stringify({
    probe,
    dispatched: dispatched.kind,
    texts: seen.flatMap((e) => (e.kind === "assistant-text" ? [e.text] : [])),
    terminal: seen.at(-1)?.kind,
  })}`,
);
