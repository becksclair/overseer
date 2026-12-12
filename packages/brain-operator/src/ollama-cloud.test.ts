import { afterEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";
import { BRAIN_PROVIDER, OllamaCloudChildManager, ollamaCloudCatalog } from "./index.ts";
import {
  OLLAMA_CLOUD_PROVIDER,
  ollamaCloudAmbientSettings,
  pinnedCompletionsFetch,
  PrivateApiKeyFile,
} from "./ollama-cloud.ts";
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

/** Sets process environment variables until the test ends. */
function withEnvironment(values: Record<string, string>) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  cleanup.push(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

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

  for (const [reason, ending] of [
    ["truncated answer", { finishReason: "length" }],
    ["tool stop without a call", { finishReason: "tool_calls" }],
    ["tool call with a normal stop", { toolCall: "lookup", finishReason: "stop" }],
  ] as const) {
    test(`a ${reason} fails without publishing text or sending the excerpt again`, async () => {
      const { fixture, manager } = await setup();
      fixture.answer(() => {
        // Give any unintended second request a normal answer so a regression terminates.
        fixture.end(fixture.requests.length === 1 ? ending : {});
        return '"Tomorrow morning"';
      });
      const events = await run(
        await manager.createEphemeral("child", model("low"), PROMPT),
        "Tomorrow morning",
      );
      expect(fixture.requests).toHaveLength(1);
      expect(events.map((event) => event.kind)).toEqual(["failed"]);
    });
  }

  for (const id of ["glm-5.3", "deepseek-v4.1-flash"]) {
    test(`${id} sends its bare ID and exactly low or high, and nothing for any other level`, async () => {
      const { fixture, manager } = await setup();
      for (const effort of ["low", "high"]) {
        const child = await manager.createEphemeral(`c-${effort}`, model(effort, id), PROMPT);
        const events = await run(child, effort);
        expect(events.at(-1)?.kind).toBe("completed");
        expect(fixture.requests.at(-1)).toMatchObject({
          model: id,
          reasoningEffort: effort,
          tools: 0,
          roles: ["system", "user"],
        });
        // Only forwarded fields, so no thinking switch or other provider extension leaves.
        expect(fixture.requests.at(-1)!.fields).toContain("reasoning_effort");
        for (const field of fixture.requests.at(-1)!.fields)
          expect([
            "model",
            "messages",
            "stream",
            "stream_options",
            "max_tokens",
            "reasoning_effort",
          ]).toContain(field);
      }
      expect(fixture.requests).toHaveLength(2);
      // The endpoint would resolve any other name to the model's default, so none is ever sent.
      for (const effort of ["off", "minimal", "medium", "xhigh", "max", "none", "bogus"]) {
        await expect(manager.createEphemeral("c", model(effort, id), PROMPT)).rejects.toThrow(
          "supported effort",
        );
      }
      await expect(
        manager.createEphemeral("c", { ...model("low", id), options: [] }, PROMPT),
      ).rejects.toThrow("supported effort");
      expect(fixture.requests).toHaveLength(2);
    });
  }

  test("refuses other providers, unknown models, unsupported efforts and any bind path", async () => {
    const { fixture, manager } = await setup();
    await expect(
      manager.createEphemeral("c", { ...model("low"), instanceId: BRAIN_PROVIDER }, PROMPT),
    ).rejects.toThrow("cannot run openai-codex");
    // The local daemon's tags are not direct IDs, and an unlisted model is refused.
    for (const id of ["kimi-k2.6", "glm-5.3:cloud", "deepseek-v4.1-flash:cloud"]) {
      await expect(manager.createEphemeral("c", model("low", id), PROMPT)).rejects.toThrow(
        "unknown Ollama Cloud model",
      );
    }
    for (const effort of ["off", "minimal", "xhigh", "max", "bogus"]) {
      await expect(manager.createEphemeral("c", model(effort), PROMPT)).rejects.toThrow(
        "supported effort",
      );
    }
    await expect(
      manager.createEphemeral("c", { ...model("low"), options: [] }, PROMPT),
    ).rejects.toThrow("supported effort");
    await expect(manager.createEphemeral("a/b", model("low"), PROMPT)).rejects.toThrow("Invalid");
    // No foreground or bind entry exists, and without a routine transcript no routine run opens.
    for (const name of ["create", "bind", "catalog"]) {
      expect(name in manager).toBe(false);
    }
    await expect(manager.createRoutine("r", model("low"), PROMPT, () => true)).rejects.toThrow(
      "need a routine transcript",
    );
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
          {
            id: "glm-5.3",
            label: expect.any(String),
            options: [{ id: "reasoningEffort", values: ["low", "high"] }],
          },
          {
            id: "deepseek-v4.1-flash",
            label: expect.any(String),
            options: [{ id: "reasoningEffort", values: ["low", "high"] }],
          },
        ],
      }),
    ]);
  });

  test("without its own key nothing is sent, whatever the environment holds", async () => {
    withEnvironment({ OLLAMA_API_KEY: "ambient-key" });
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

  test("a key replaced or removed after a turn applies from the next child, with nothing extra sent", async () => {
    const { fixture, manager, credentialsFile } = await setup();
    await run(await manager.createEphemeral("c-1", model("low"), PROMPT), "first");
    expect(fixture.requests.map((r) => r.authorization)).toEqual(["Bearer fixture-ollama-key"]);

    // Replaced by a new private file: the next child carries the new key, not a cached one.
    await rm(credentialsFile!);
    await writeFile(
      credentialsFile!,
      JSON.stringify({ "ollama-cloud": { type: "api_key", key: "rotated-key" } }),
      { mode: 0o600 },
    );
    await run(await manager.createEphemeral("c-2", model("low"), PROMPT), "second");
    expect(fixture.requests.at(-1)?.authorization).toBe("Bearer rotated-key");

    // Replaced by a file others can read: refused before anything is sent.
    await chmod(credentialsFile!, 0o644);
    expect(await refused(await manager.createEphemeral("c-3", model("low"), PROMPT))).toMatchObject(
      { kind: "rejected", unavailable: "credential-invalid" },
    );

    // Removed: refused, and the provider saw only the two earlier turns.
    await rm(credentialsFile!);
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-missing" });
    expect(await refused(await manager.createEphemeral("c-4", model("low"), PROMPT))).toMatchObject(
      { kind: "rejected", unavailable: "credential-missing" },
    );
    expect(fixture.requests).toHaveLength(2);
  });

  test("the fetch reaches only the pinned completions endpoint", async () => {
    const fixture = startCompletionsFixture();
    cleanup.push(() => fixture.stop());
    const pinned = pinnedCompletionsFetch(fixture.baseUrl, async () => "fixture-ollama-key");
    const post = { method: "POST", body: "{}" };
    for (const url of [
      `${fixture.baseUrl}/models`,
      `${fixture.baseUrl}/chat/completions?x=1`,
      `${fixture.baseUrl.replace("127.0.0.1", "localhost")}/chat/completions`,
      "https://ollama.com/v1/chat/completions",
    ]) {
      await expect(pinned(url, post)).rejects.toThrow("pinned Ollama Cloud endpoint");
    }
    expect(fixture.requests).toHaveLength(0);
    await expect(
      pinnedCompletionsFetch(
        "https://ollama.com/v1",
        async () => "k",
      )("https://ollama.com/v1/models"),
    ).rejects.toThrow("pinned Ollama Cloud endpoint");
  });

  test("a redirect is not followed, to another path or another host", async () => {
    const { fixture, manager } = await setup();
    const elsewhere = startCompletionsFixture();
    cleanup.push(() => elsewhere.stop());
    for (const target of [
      `${fixture.baseUrl}/elsewhere`,
      `${elsewhere.baseUrl}/chat/completions`,
    ]) {
      fixture.redirect(target);
      const before = fixture.requests.length;
      const events = await run(
        await manager.createEphemeral(`c-${before}`, model("low"), PROMPT),
        "hi",
      );
      expect(events.at(-1)?.kind).toBe("failed");
      // The pinned request was made, and nothing followed its redirect.
      expect(fixture.requests).toHaveLength(before + 1);
    }
    expect(fixture.stray).toBe(0);
    expect(elsewhere.requests).toHaveLength(0);
  });

  test.each([
    ["OPENAI_CUSTOM_HEADERS", "Authorization: Bearer ambient-key"],
    ["OPENAI_CUSTOM_HEADERS", "Authorization:"],
    ["OPENAI_ORG_ID", "org-ambient"],
    ["OPENAI_PROJECT_ID", "proj-ambient"],
    ["OPENAI_LOG", "debug"],
    ["PI_CACHE_RETENTION", "long"],
    ["BUN_CONFIG_VERBOSE_FETCH", "curl"],
  ])("while %s is set the route refuses before anything is sent", async (name, value) => {
    withEnvironment({ [name]: value });
    expect(ollamaCloudAmbientSettings()).toEqual([name]);
    const { fixture, manager } = await setup();
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-invalid" });
    expect(await refused(await manager.createEphemeral("c", model("low"), PROMPT))).toMatchObject({
      kind: "rejected",
      unavailable: "credential-invalid",
    });
    expect(fixture.requests).toHaveLength(0);
  });

  test("an ambient proxy or other provider's key never carries the request", async () => {
    let proxied = 0;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => (proxied++, new Response("proxy", { status: 502 })),
    });
    cleanup.push(() => proxy.stop(true));
    const ambient = {
      HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
      ALL_PROXY: `http://127.0.0.1:${proxy.port}`,
      NO_PROXY: "",
      OPENAI_API_KEY: "ambient-openai-key",
      OLLAMA_API_KEY: "ambient-ollama-key",
    };
    withEnvironment(ambient);
    const { fixture, manager } = await setup();
    const events = await run(await manager.createEphemeral("c", model("medium"), PROMPT), "hi");
    expect(texts(events)).toEqual(["Echo: hi"]);
    expect(proxied).toBe(0);
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]).toMatchObject({
      authorization: "Bearer fixture-ollama-key",
      reasoningEffort: "medium",
      fields: ["max_tokens", "messages", "model", "reasoning_effort", "stream", "stream_options"],
    });
  });

  test("the send boundary keeps only allowed headers and fields, sends once and hides error bodies", async () => {
    const fixture = startCompletionsFixture();
    cleanup.push(() => fixture.stop());
    const pinned = pinnedCompletionsFetch(fixture.baseUrl, async () => "fixture-ollama-key");
    const url = `${fixture.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: "gpt-oss:120b",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      prompt_cache_key: "session",
      prompt_cache_retention: "24h",
      store: false,
      user: "someone",
    });
    const headers = {
      authorization: "Bearer ambient-key",
      "openai-organization": "org-ambient",
      "openai-project": "proj-ambient",
      "x-ambient": "1",
      accept: "application/xml",
      "content-type": "text/plain",
      "x-stainless-retry-count": "0",
    };
    await (await pinned(url, { method: "POST", headers, body })).text();
    expect(fixture.requests[0]).toMatchObject({
      authorization: "Bearer fixture-ollama-key",
      accept: "text/event-stream",
      contentType: "application/json",
      fields: ["messages", "model", "stream"],
    });
    expect(fixture.requests[0]!.headers).not.toContain("openai-organization");
    expect(fixture.requests[0]!.headers).not.toContain("x-ambient");

    // A setting made after the turn's check still stops the send.
    withEnvironment({ OPENAI_CUSTOM_HEADERS: "Accept: application/xml" });
    await expect(pinned(url, { method: "POST", headers, body })).rejects.toThrow("ambient setting");
    expect(fixture.requests).toHaveLength(1);
    delete process.env.OPENAI_CUSTOM_HEADERS;

    // The SDK's own retry of the same excerpt is refused before it is sent.
    await expect(
      pinned(url, {
        method: "POST",
        headers: { ...headers, "x-stainless-retry-count": "1" },
        body,
      }),
    ).rejects.toThrow("not retried");
    expect(fixture.requests).toHaveLength(1);

    fixture.fail(500, '{"error":{"message":"echo: secret excerpt"}}');
    const failed = await pinned(url, { method: "POST", headers, body });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("secret excerpt");
  });

  test.each([
    ["only spaces", "   "],
    ["a space inside", "abc def"],
    ["a newline", "abc\ndef"],
    ["a non-ASCII character", "abcé"],
    ["a comma", "abc,def"],
    ["padding inside", "ab=cd"],
    ["a quote", 'abc"def'],
  ])("a key with %s is refused and nothing is sent", async (_case, key) => {
    const { fixture, manager } = await setup({
      credentialsFile: await fixtureOllamaCredentials(key),
    });
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-invalid" });
    expect(await refused(await manager.createEphemeral("c", model("low"), PROMPT))).toMatchObject({
      kind: "rejected",
    });
    expect(fixture.requests).toHaveLength(0);
  });

  test("closing the manager aborts a streaming child and waits for it", async () => {
    const { fixture, manager } = await setup();
    fixture.pace(200);
    const child = await manager.createEphemeral("c", model("low"), PROMPT);
    const controller = new AbortController();
    const events = (await child.events(controller.signal))[Symbol.asyncIterator]();
    const started = fixture.nextRequest();
    expect((await child.dispatch({ kind: "prompt", text: "slow", commandId: "p1" })).kind).toBe(
      "accepted",
    );
    await started;
    await manager.close();
    let last: OperatorEvent | undefined;
    for (let next = await events.next(); !next.done; next = await events.next()) last = next.value;
    expect(last?.kind).toBe("cancelled");
    for (const deadline = Date.now() + 2_000; fixture.cancelled === 0 && Date.now() < deadline;)
      await Bun.sleep(10);
    expect(fixture.cancelled).toBe(1);
    expect(fixture.completed).toBe(0);
    await expect(manager.createEphemeral("c-2", model("low"), PROMPT)).rejects.toThrow("closed");
  });

  test("the key file is refused once another credential file becomes it, by any name", async () => {
    const dir = await tempDir();
    const credentialsFile = await fixtureOllamaCredentials();
    const brain = join(dir, "brain.json");
    await writeFile(brain, "{}", { mode: 0o600 });
    const fixture = startCompletionsFixture();
    cleanup.push(() => fixture.stop());
    const manager = new OllamaCloudChildManager({
      credentialsFile,
      baseUrl: fixture.baseUrl,
      excludedCredentialFiles: [brain],
    });
    cleanup.push(() => manager.close());
    await manager.probe();
    // The brain's path is retargeted at the Ollama key file after startup.
    await rm(brain);
    await symlink(credentialsFile, brain);
    await expect(manager.probe()).rejects.toMatchObject({ reason: "credential-invalid" });
    expect(await refused(await manager.createEphemeral("c", model("low"), PROMPT))).toMatchObject({
      kind: "rejected",
      unavailable: "credential-invalid",
    });
    expect(fixture.requests).toHaveLength(0);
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

    const garbled = join(dir, "garbled.json");
    await writeFile(garbled, '{"ollama-cloud": {"key": secret-key-value', { mode: 0o600 });
    const error = await keyFile(garbled)
      .read(OLLAMA_CLOUD_PROVIDER)
      .catch((caught: Error) => caught);
    expect(String(error)).toContain("not valid JSON");
    expect(String(error)).not.toContain("secret-key-value");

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
