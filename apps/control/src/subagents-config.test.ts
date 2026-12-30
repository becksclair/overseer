import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicCatalog, ollamaCloudCatalog } from "@overseer/brain-operator";
import type { OperatorCatalog } from "@overseer/operator-contract";
import {
  parseSubagentsConfig,
  adaptiveCandidates,
  subagentsConfigFromEnvironment,
} from "./subagents-config.ts";

const catalog: OperatorCatalog = {
  providers: [
    {
      instanceId: "openai-codex",
      displayName: "ChatGPT (Overseer brain)",
      driverKind: "brain",
      models: [
        {
          id: "fixture-reasoner",
          label: "Fixture reasoner",
          options: [
            { id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" },
          ],
        },
        { id: "fixture-plain", label: "Fixture plain", options: [] },
      ],
    },
  ],
};

const valid = `
version = 1

[tandems.quick-read]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "low"
description = "Read a connector"

[subagents.plugin]
tandem = "quick-read"
`;

describe("scheduled learning tandem", () => {
  const learning = valid.replace("subagents.plugin", "routines.learning");
  test("selects only the Codex tuple and can share it with another lane", () => {
    const selection = {
      provider: "openai-codex",
      model: "fixture-reasoner",
      effort: "low",
    } as const;
    expect(parseSubagentsConfig(learning, catalog)).toEqual({ learning: selection });
    expect(parseSubagentsConfig(valid, catalog).learning).toBeUndefined();
    const shared = parseSubagentsConfig(
      learning + '\n[subagents.plugin]\ntandem = "quick-read"',
      catalog,
    );
    expect(shared.learning).toEqual(selection);
    expect(shared.plugin?.tandem).toBe("quick-read");
  });

  test("rejects unsupported routes, credentials, models and efforts even for learning alone", () => {
    const all = {
      providers: [
        ...catalog.providers,
        ...anthropicCatalog().providers,
        ...ollamaCloudCatalog().providers,
      ],
    };
    for (const invalid of [
      learning.replace("openai-codex", "anthropic").replace("fixture-reasoner", "claude-haiku-5-5"),
      learning.replace("openai-codex", "ollama-cloud").replace("fixture-reasoner", "glm-5.3"),
      learning.replace("fixture-reasoner", "unknown"),
      learning.replace("fixture-reasoner", "fixture-plain"),
      learning.replace("low", "max"),
      learning.replace("routines.learning", "routines.other"),
      learning.replace('tandem = "quick-read"', 'tandem = "missing"'),
      learning + 'fallbackTandem = "quick-read"',
      learning + '[routines.learning.adaptive]\npicker = "decisions"\ncandidates = ["quick-read"]',
    ])
      expect(() => parseSubagentsConfig(invalid, all)).toThrow("OVERSEER_SUBAGENTS_CONFIG");
  });
});

describe("adaptive effort for typed Brain tasks", () => {
  const foreground = `
version = 1

[tandems.quick]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "low"
description = "Short lookups"

[tandems.careful]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "high"
description = "Multi-step analysis"

[foreground]
tandem = "quick"

[foreground.adaptive]
picker = "decisions"
candidates = ["careful", "quick"]
`;

  test("the foreground route keeps the named default", () => {
    const config = parseSubagentsConfig(foreground, catalog);
    expect(config.foreground?.static.name).toBe("quick");
    expect(config.foreground?.candidates.map(({ name, model }) => [name, model.options])).toEqual([
      ["careful", [{ id: "reasoningEffort", value: "high" }]],
      ["quick", [{ id: "reasoningEffort", value: "low" }]],
    ]);
    expect(parseSubagentsConfig(valid, catalog).foreground).toBeUndefined();
  });

  test("foreground still requires Codex even when every candidate uses the same API-key model", () => {
    const text = foreground
      .replaceAll("openai-codex", "ollama-cloud")
      .replaceAll("fixture-reasoner", "gpt-oss:120b");
    expect(() => parseSubagentsConfig(text, ollamaCloudCatalog())).toThrow("foreground");
  });

  test("rejects a second supported model even on the same provider", () => {
    const provider = catalog.providers[0]!;
    const second = { ...provider.models[0]!, id: "another-reasoner" };
    const withSecond = { providers: [{ ...provider, models: [...provider.models, second] }] };
    expect(() =>
      parseSubagentsConfig(foreground.replace("fixture-reasoner", second.id), withSecond),
    ).toThrow("same model");
  });

  test.each([
    ["no route", foreground.split("[foreground]")[0]!],
    ["missing explicit picker", foreground.replace('picker = "decisions"', "")],
    [
      "an unknown key",
      foreground.replace('picker = "decisions"', 'picker = "decisions"\nvoice = true'),
    ],
    ["a fallback", foreground.replace("[foreground]", '[foreground]\nfallbackTandem = "careful"')],
    ["no static candidate", foreground.replace('tandem = "quick"', 'tandem = "missing"')],
    ["a missing candidate", foreground.replace('["careful",', '["missing",')],
    ["the same effort twice", foreground.replace('effort = "high"', 'effort = "low"')],
    [
      "unused candidates",
      foreground + valid.slice(valid.indexOf("[tandems."), valid.indexOf("[subagents.")),
    ],
  ])("rejects %s", (_reason, config) => {
    expect(() => parseSubagentsConfig(config, catalog)).toThrow();
  });
});

describe("subagents config", () => {
  test.each([
    ["an unknown top-level key", `${valid}\nadaptive = true\n`, "invalid"],
    [
      "a fallback tandem",
      valid.replace('effort = "low"', 'effort = "low"\nfallbackTandem = "other"'),
      "invalid",
    ],
    ["an unknown provider", valid.replace('"openai-codex"', '"openrouter"'), "invalid"],
    [
      "Anthropic when the route is not offered",
      valid.replace('"openai-codex"', '"anthropic"'),
      "plugin subagents require",
    ],
    [
      "Ollama Cloud when the route is not offered",
      valid.replace('"openai-codex"', '"ollama-cloud"'),
      "plugin subagents require",
    ],
    ["another subagent type", `${valid}\n[subagents.executor]\ntandem = "quick-read"\n`, "invalid"],
    [
      "a second tandem, even one never selected",
      `${valid}\n[tandems.spare]\nprovider = "openai-codex"\nmodel = "gpt-nope"\neffort = "low"\ndescription = "Unused"\n`,
      "Define exactly the tandems used",
    ],
    ["a version it does not know", valid.replace("version = 1", "version = 2"), "invalid"],
    ["an effort outside the tandem set", valid.replace('"low"', '"max"'), "invalid"],
    [
      "a tandem that does not resolve",
      valid.replace('tandem = "quick-read"', 'tandem = "gone"'),
      "unknown plugin tandem gone",
    ],
    [
      "a model the brain lacks",
      valid.replace("fixture-reasoner", "fixture-missing"),
      "unknown model",
    ],
    [
      "an effort the model lacks",
      valid.replace("fixture-reasoner", "fixture-plain"),
      "does not take effort",
    ],
    ["text that is not TOML", "version = = 1", "not valid TOML"],
  ])("refuses %s", (_case, text, message) => {
    expect(() => parseSubagentsConfig(text, catalog)).toThrow(message);
  });

  test("unset configures nothing, and an unreadable path stops startup", async () => {
    let asked = 0;
    const read = async () => {
      asked++;
      return catalog;
    };
    expect(await subagentsConfigFromEnvironment({}, read)).toBeUndefined();
    expect(
      await subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: "" }, read),
    ).toBeUndefined();
    expect(asked).toBe(0);

    const root = mkdtempSync(join(tmpdir(), "overseer-subagents-"));
    try {
      const path = join(root, "subagents.toml");
      await expect(
        subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read),
      ).rejects.toThrow("cannot be read");
      await Bun.write(path, valid);
      expect(
        (await subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read))?.plugin
          ?.tandem,
      ).toBe("quick-read");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const tandem = (model: string, effort: string) => ({
  provider: "openai-codex",
  model,
  effort,
  description: `${model} at ${effort}`,
});

describe("adaptive foreground candidates", () => {
  const input = {
    tandems: {
      fast: tandem("fixture-reasoner", "low"),
      deep: tandem("fixture-reasoner", "high"),
    },
    static: "fast",
    candidates: ["fast", "deep"],
  };

  test("two catalog-checked candidates, one of them the static tandem", () => {
    const set = adaptiveCandidates(input, catalog);
    expect(set.static.name).toBe("fast");
    expect(set.candidates.map((c) => [c.name, c.model])).toEqual([
      [
        "fast",
        {
          instanceId: "openai-codex",
          model: "fixture-reasoner",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      ],
      [
        "deep",
        {
          instanceId: "openai-codex",
          model: "fixture-reasoner",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      ],
    ]);
  });

  test.each<[string, unknown, string]>([
    [
      "one candidate",
      { ...input, tandems: { fast: input.tandems.fast }, candidates: ["fast"] },
      "invalid",
    ],
    [
      "five candidates",
      {
        tandems: Object.fromEntries(
          ["a", "b", "c", "d", "e"].map((n) => [n, tandem("fixture-reasoner", "low")]),
        ),
        static: "a",
        candidates: ["a", "b", "c", "d", "e"],
      },
      "invalid",
    ],
    ["a repeated candidate", { ...input, candidates: ["fast", "fast"] }, "distinct"],
    [
      "a static tandem that is not a candidate",
      { ...input, static: "slow" },
      "static tandem must be a candidate",
    ],
    [
      "a tandem that is not a candidate",
      { ...input, tandems: { ...input.tandems, spare: tandem("gpt-nope", "low") } },
      "exactly the candidate tandems",
    ],
    [
      "another provider",
      {
        ...input,
        tandems: { ...input.tandems, deep: { ...input.tandems.deep, provider: "ollama-cloud" } },
      },
      "invalid",
    ],
    ["an unknown key", { ...input, fallbackTandem: "fast" }, "invalid"],
    [
      "two names for one tandem",
      {
        ...input,
        tandems: { fast: input.tandems.fast, deep: { ...input.tandems.fast, description: "Same" } },
      },
      "different tandem",
    ],
    [
      "a model the brain does not offer",
      { ...input, tandems: { ...input.tandems, deep: tandem("gpt-nope", "high") } },
      "unknown model gpt-nope",
    ],
    [
      "a model without that effort",
      { ...input, tandems: { ...input.tandems, deep: tandem("fixture-plain", "high") } },
      "does not take effort high",
    ],
  ])("refuses %s", (_case, value, message) => {
    expect(() => adaptiveCandidates(value, catalog)).toThrow(message);
  });
});

describe("plugin routes", () => {
  test("accepts subagents.plugin configured on the Fireworks foreground router with high effort", () => {
    const parsed = parseSubagentsConfig(
      `
version = 1

[tandems.plugin-fast]
provider = "fireworks"
model = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"
effort = "high"
description = "Fast connector worker"

[subagents.plugin]
tandem = "plugin-fast"
`,
      catalog,
    );
    expect(parsed.plugin).toEqual({
      tandem: "plugin-fast",
      model: {
        instanceId: "fireworks",
        model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    });
    expect(() =>
      parseSubagentsConfig(
        `
version = 1

[tandems.plugin-bad]
provider = "anthropic"
model = "claude-haiku-5-5"
effort = "low"
description = "Unsupported plugin provider"

[subagents.plugin]
tandem = "plugin-bad"
`,
        { providers: [...catalog.providers, ...anthropicCatalog().providers] },
      ),
    ).toThrow("openai-codex or fireworks");
  });
});
