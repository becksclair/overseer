import { afterEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";
import { BRAIN_PROVIDER, OllamaCloudChildManager, ollamaCloudCatalog } from "./index.ts";
import { OLLAMA_CLOUD_PROVIDER, PrivateApiKeyFile } from "./ollama-cloud.ts";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "./testing/completions-fixture.ts";

const model = (effort: string, id = "gpt-oss:120b") => ({
  instanceId: OLLAMA_CLOUD_PROVIDER,
  model: id,
  options: [{ id: "reasoningEffort", value: effort }],
});
const PROMPT = "You pick quotes.";

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

async function setup(options: { credentialsFile?: string | false } = {}) {
  const fixture = startCompletionsFixture();
  const credentialsFile =
    options.credentialsFile === false
      ? undefined
      : (options.credentialsFile ?? (await fixtureOllamaCredentials()));
  const manager = new OllamaCloudChildManager({
    ...(credentialsFile && { credentialsFile }),
    baseUrl: fixture.baseUrl,
  });
  cleanup.push(
    () => fixture.stop(),
    () => manager.close(),
  );
  return { fixture, manager, credentialsFile };
}

async function run(child: OperatorContract, text: string): Promise<OperatorEvent[]> {
  const controller = new AbortController();
  const events = (await child.events(controller.signal))[Symbol.asyncIterator]();
  const result = await child.dispatch({ kind: "prompt", text, commandId: "p1" });
  if (result.kind !== "accepted") return [];
  const seen: OperatorEvent[] = [];
  const deadline = AbortSignal.timeout(5_000);
  while (!deadline.aborted) {
    const next = await events.next();
    if (next.done) break;
    seen.push(next.value);
    if (["completed", "failed", "cancelled"].includes(next.value.kind)) break;
  }
  controller.abort();
  return seen;
}

/** A prompt the credential check refuses before admission, so nothing is sent. */
async function refused(child: OperatorContract) {
  return child.dispatch({ kind: "prompt", text: "hi", commandId: "p1" });
}

const texts = (events: OperatorEvent[]) =>
  events.flatMap((e) => (e.kind === "assistant-text" ? [e.text] : []));

describe("Ollama Cloud children", () => {
  test("a child sends the chosen model, mapped effort and stored key, with no tools", async () => {
    const { fixture, manager } = await setup();
    const child = await manager.createEphemeral("c-1", model("low"), PROMPT);
    const events = await run(child, "quote this");
    expect(texts(events)).toEqual(["Echo: quote this"]);
    expect(events.at(-1)?.kind).toBe("completed");
    expect(fixture.requests).toHaveLength(1);
    const [request] = fixture.requests;
    expect(request).toMatchObject({
      model: "gpt-oss:120b",
      reasoningEffort: "low",
      authorization: "Bearer fixture-ollama-key",
      tools: 0,
      roles: ["system", "user"],
    });
    expect(request!.systemText).toStartWith(PROMPT);
    // Not the Codex Responses wire, and no `store` or developer role on a third-party host.
    expect(request!.fields).not.toContain("store");
    expect(request!.fields).not.toContain("input");

    for (const effort of ["medium", "high"]) {
      const next = await manager.createEphemeral(`c-${effort}`, model(effort), PROMPT);
      await run(next, effort);
      expect(fixture.requests.at(-1)?.reasoningEffort).toBe(effort);
    }
  });

  test("refuses other providers, unknown models, unsupported efforts and any bind path", async () => {
    const { fixture, manager } = await setup();
    await expect(
      manager.createEphemeral("c", { ...model("low"), instanceId: BRAIN_PROVIDER }, PROMPT),
    ).rejects.toThrow("cannot run openai-codex");
    await expect(manager.createEphemeral("c", model("low", "glm-5.3"), PROMPT)).rejects.toThrow(
      "unknown Ollama Cloud model",
    );
    for (const effort of ["off", "minimal", "xhigh", "max", "bogus"]) {
      await expect(manager.createEphemeral("c", model(effort), PROMPT)).rejects.toThrow(
        "supported effort",
      );
    }
    await expect(
      manager.createEphemeral("c", { ...model("low"), options: [] }, PROMPT),
    ).rejects.toThrow("supported effort");
    await expect(manager.createEphemeral("a/b", model("low"), PROMPT)).rejects.toThrow("Invalid");
    // Ephemeral only: no foreground, routine or bind entry exists.
    for (const name of ["create", "createRoutine", "bind", "catalog"]) {
      expect(name in manager).toBe(false);
    }
    // Tools are refused before admission.
    const child = await manager.createEphemeral("c-tools", model("low"), PROMPT);
    const withTools = await child.dispatch(
      { kind: "prompt", text: "hi", commandId: "t1" },
      { tools: { tools: [], invoke: async () => null } },
    );
    expect(withTools.kind).toBe("rejected");
    expect(fixture.requests).toHaveLength(0);
  });

  test("the catalog offers each model's supported efforts only", () => {
    expect(ollamaCloudCatalog().providers).toEqual([
      expect.objectContaining({
        instanceId: OLLAMA_CLOUD_PROVIDER,
        models: [
          {
            id: "gpt-oss:120b",
            label: expect.any(String),
            options: [{ id: "reasoningEffort", values: ["low", "medium", "high"] }],
          },
        ],
      }),
    ]);
  });

  test("without its own key nothing is sent, whatever the environment holds", async () => {
    const saved = { OLLAMA_API_KEY: process.env.OLLAMA_API_KEY };
    process.env.OLLAMA_API_KEY = "ambient-key";
    cleanup.push(() => {
      if (saved.OLLAMA_API_KEY === undefined) delete process.env.OLLAMA_API_KEY;
      else process.env.OLLAMA_API_KEY = saved.OLLAMA_API_KEY;
    });
    const unset = await setup({ credentialsFile: false });
    await expect(unset.manager.probe()).rejects.toMatchObject({ reason: "credential-missing" });
    const child = await unset.manager.createEphemeral("c", model("low"), PROMPT);
    expect(await refused(child)).toMatchObject({
      kind: "rejected",
      unavailable: "credential-missing",
    });
    expect(unset.fixture.requests).toHaveLength(0);

    // A missing file, an entry for another provider, or an empty key are all missing.
    const dir = await tempDir();
    const absent = await setup({ credentialsFile: join(dir, "absent.json") });
    await expect(absent.manager.probe()).rejects.toMatchObject({ reason: "credential-missing" });
    const other = join(dir, "other.json");
    await writeFile(other, JSON.stringify({ "openai-codex": { type: "api_key", key: "k" } }), {
      mode: 0o600,
    });
    await expect((await setup({ credentialsFile: other })).manager.probe()).rejects.toMatchObject({
      reason: "credential-missing",
    });
    const empty = await fixtureOllamaCredentials("");
    await expect((await setup({ credentialsFile: empty })).manager.probe()).rejects.toMatchObject({
      reason: "credential-missing",
    });
  });

  test("removing the key file revokes it before the next child", async () => {
    const { fixture, manager, credentialsFile } = await setup();
    await manager.probe();
    await rm(credentialsFile!);
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-missing" });
    expect(await refused(await manager.createEphemeral("c", model("low"), PROMPT))).toMatchObject({
      kind: "rejected",
      unavailable: "credential-missing",
    });
    expect(fixture.requests).toHaveLength(0);
  });

  test("a redirect is not followed and nothing leaves the pinned endpoint", async () => {
    const { fixture, manager } = await setup();
    const elsewhere = startCompletionsFixture();
    cleanup.push(() => elsewhere.stop());
    fixture.redirect(`${elsewhere.baseUrl}/chat/completions`);
    const events = await run(await manager.createEphemeral("c", model("low"), PROMPT), "hi");
    expect(events.at(-1)?.kind).toBe("failed");
    expect(elsewhere.requests).toHaveLength(0);
  });

  test("a non-loopback endpoint override is refused", () => {
    expect(() => new OllamaCloudChildManager({ baseUrl: "https://example.com/v1" })).toThrow(
      "loopback",
    );
  });
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "overseer-ollama-test-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const keyFile = (path: string) => new PrivateApiKeyFile(path, OLLAMA_CLOUD_PROVIDER);

describe("PrivateApiKeyFile", () => {
  const entry = JSON.stringify({ "ollama-cloud": { type: "api_key", key: "k", env: { X: "y" } } });

  test("returns only the provider's key, and refuses to write", async () => {
    const dir = await tempDir();
    const path = join(dir, "key.json");
    await writeFile(path, entry, { mode: 0o600 });
    const store = new PrivateApiKeyFile(path, OLLAMA_CLOUD_PROVIDER);
    expect(await store.read(OLLAMA_CLOUD_PROVIDER)).toEqual({ type: "api_key", key: "k" });
    expect(await store.read("openai-codex")).toBeUndefined();
    await expect(store.modify()).rejects.toThrow("read-only");
    await expect(store.delete()).rejects.toThrow("read-only");
  });

  test("refuses a shared, linked, aliased or malformed file without changing it", async () => {
    const dir = await tempDir();

    const open = join(dir, "open.json");
    await writeFile(open, entry, { mode: 0o600 });
    await chmod(open, 0o640);
    await expect(keyFile(open).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("private");
    // Never repaired: the daemon does not rewrite a credential it does not own.
    expect((await stat(open)).mode & 0o777).toBe(0o640);

    const target = join(dir, "target.json");
    await writeFile(target, entry, { mode: 0o600 });
    const linked = join(dir, "linked.json");
    await symlink(target, linked);
    await expect(keyFile(linked).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("regular file");

    const alias = join(dir, "alias.json");
    await link(target, alias);
    await expect(keyFile(alias).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("one name");
    await expect(keyFile(target).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("one name");

    await expect(keyFile(dir).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("regular file");

    const oauth = join(dir, "oauth.json");
    await writeFile(
      oauth,
      JSON.stringify({ "ollama-cloud": { type: "oauth", access: "a", refresh: "r", expires: 1 } }),
      { mode: 0o600 },
    );
    await expect(keyFile(oauth).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("not an API key");

    const big = join(dir, "big.json");
    await writeFile(big, " ".repeat(17 * 1024), { mode: 0o600 });
    await expect(keyFile(big).read(OLLAMA_CLOUD_PROVIDER)).rejects.toThrow("too large");

    // A refused file makes the route unavailable, never a fallback.
    const fixture = startCompletionsFixture();
    cleanup.push(() => fixture.stop());
    const manager = new OllamaCloudChildManager({
      credentialsFile: open,
      baseUrl: fixture.baseUrl,
    });
    cleanup.push(() => manager.close());
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-invalid" });
    expect(await refused(await manager.createEphemeral("c", model("low"), PROMPT))).toMatchObject({
      kind: "rejected",
      unavailable: "credential-invalid",
    });
    expect(fixture.requests).toHaveLength(0);
  });
});
