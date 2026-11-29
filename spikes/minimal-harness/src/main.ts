/**
 * Entry point for the Gate 0.1 compiled binary. Each command exercises a code path that a
 * standalone `bun build --compile` binary has to load lazily: the faux loop, the
 * openai-completions SDK chunk (Ollama), the lazy codex OAuth module, and the codex Responses API.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModels } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { gate02 } from "./gate-02-loop.ts";
import { codexCommands } from "./gate-03-codex.ts";
import { ollamaTurn } from "./gate-04-ollama.ts";
import { FileCredentialStore } from "./harness.ts";

/** Loads the lazy codex OAuth module and runs a refresh against a credential that must fail. */
async function codexLazy() {
  const store = new FileCredentialStore(join(tmpdir(), `spike-lazy-${crypto.randomUUID()}.json`));
  await store.modify("openai-codex", async () => ({
    type: "oauth",
    access: "not-a-jwt",
    refresh: "not-a-refresh-token",
    expires: 0,
  }));
  const models = createModels({ credentials: store });
  models.setProvider(openaiCodexProvider());
  try {
    await models.getAuth("openai-codex");
    throw new Error("garbage credential unexpectedly resolved");
  } catch (error) {
    const message = String((error as Error).message);
    // Only a real 401 from auth.openai.com proves the lazy OAuth module loaded and ran.
    if (!message.includes("token refresh failed (401)")) throw error;
    console.log(
      JSON.stringify({
        codexLazy: "ok",
        models: models.getModels("openai-codex").length,
        errorName: (error as Error).name,
        errorCode: (error as { code?: unknown }).code,
        message: message.slice(0, 80),
      }),
    );
  } finally {
    await store.destroy();
  }
}

// pi-ai loads OAuth flows through a variable import() that a compiled binary cannot resolve
// ("Cannot find module '/$bunfs/root/openai-codex.js'"). Embedding them statically fixes that.
if (process.env.SPIKE_SKIP_BUN_OAUTH !== "1") registerBunOAuthFlows();

const commands: Record<string, () => Promise<void>> = {
  faux: async () =>
    console.log(JSON.stringify({ faux: "ok", evidence: Object.keys(await gate02()) })),
  ollama: async () => {
    const result = await ollamaTurn(process.argv[3] ?? "gpt-oss:120b-cloud");
    console.log(JSON.stringify(result));
    if (!result.ok) process.exit(1);
  },
  "codex-lazy": codexLazy,
  "codex-turn": codexCommands["turn-a"]!,
};

const name = process.argv[2] ?? "";
const run = Object.hasOwn(commands, name) ? commands[name] : undefined;
if (!run) {
  console.error(`usage: overseer-brain-spike ${Object.keys(commands).join("|")}`);
  process.exit(2);
}
await run();
