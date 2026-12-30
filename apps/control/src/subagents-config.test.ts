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

[tandems.quiet-fast]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "low"
description = "Quick quotes from the conversation"

[subagents.quietPrep]
tandem = "quiet-fast"
`;

describe("scheduled learning tandem", () => {
  const learning = valid.replace("subagents.quietPrep", "routines.learning");
  test("selects only the Codex tuple and can share it with another lane", () => {
    const selection = {
      provider: "openai-codex",
      model: "fixture-reasoner",
      effort: "low",
    } as const;
    expect(parseSubagentsConfig(learning, catalog)).toEqual({ learning: selection });
    expect(parseSubagentsConfig(valid, catalog).learning).toBeUndefined();
    const shared = parseSubagentsConfig(
      learning + '\n[subagents.quietPrep]\ntandem = "quiet-fast"',
      catalog,
    );
    expect(shared.learning).toEqual(selection);
    expect(shared.quietPrep?.tandem).toBe("quiet-fast");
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
      learning.replace('tandem = "quiet-fast"', 'tandem = "missing"'),
      learning + 'fallbackTandem = "quiet-fast"',
      learning + '[routines.learning.adaptive]\npicker = "decisions"\ncandidates = ["quiet-fast"]',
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

  test("the foreground route keeps the named default without enabling quietPrep", () => {
    const config = parseSubagentsConfig(foreground, catalog);
    expect(config.quietPrep).toBeUndefined();
    expect(config.foreground?.static.name).toBe("quick");
    expect(config.foreground?.candidates.map(({ name, model }) => [name, model.options])).toEqual([
      ["careful", [{ id: "reasoningEffort", value: "high" }]],
      ["quick", [{ id: "reasoningEffort", value: "low" }]],
    ]);
    expect(parseSubagentsConfig(valid, catalog).foreground).toBeUndefined();
  });

  test("each picker sees only its candidates, even when the routes share one", () => {
    const both = parseSubagentsConfig(
      `${foreground}
[tandems.quotes]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "medium"
description = "Extract exact quotes"

[subagents.quietPrep]
tandem = "quotes"

[subagents.quietPrep.adaptive]
picker = "decisions"
candidates = ["quick", "quotes"]
`,
      catalog,
    );
    expect(both.quietPrep?.adaptive?.candidates.map((t) => t.name)).toEqual(["quick", "quotes"]);
    expect(both.foreground?.candidates.map((t) => t.name)).toEqual(["careful", "quick"]);
  });

  test("a static child on a different provider is never a foreground candidate", () => {
    const withAnthropic = { providers: [...catalog.providers, ...anthropicCatalog().providers] };
    const both = `${foreground}
[tandems.quotes]
provider = "anthropic"
model = "claude-haiku-5-5"
effort = "low"
description = "Extract exact quotes"

[subagents.quietPrep]
tandem = "quotes"
`;
    expect(parseSubagentsConfig(both, withAnthropic).quietPrep?.model.instanceId).toBe("anthropic");
    expect(() =>
      parseSubagentsConfig(both.replace('["careful",', '["quotes", "careful",'), withAnthropic),
    ).toThrow("invalid");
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
  test("one static quietPrep tandem becomes the brain model selection", () => {
    expect(parseSubagentsConfig(valid, catalog)).toEqual({
      quietPrep: {
        tandem: "quiet-fast",
        model: {
          instanceId: "openai-codex",
          model: "fixture-reasoner",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      },
    });
  });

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
      "unknown model",
    ],
    [
      "Ollama Cloud when the route is not offered",
      valid.replace('"openai-codex"', '"ollama-cloud"'),
      "unknown model",
    ],
    ["another subagent type", `${valid}\n[subagents.executor]\ntandem = "quiet-fast"\n`, "invalid"],
    [
      "a fallback that is not defined",
      valid.replace('tandem = "quiet-fast"', 'tandem = "quiet-fast"\nfallbackTandem = "gone"'),
      "unknown fallback gone",
    ],
    [
      "a second tandem, even one never selected",
      `${valid}\n[tandems.spare]\nprovider = "openai-codex"\nmodel = "gpt-nope"\neffort = "low"\ndescription = "Unused"\n`,
      "Define exactly the tandems used",
    ],
    ["a version it does not know", valid.replace("version = 1", "version = 2"), "invalid"],
    ["an effort outside the tandem set", valid.replace('"low"', '"max"'), "invalid"],
    [
      "a tandem that does not resolve",
      valid.replace('tandem = "quiet-fast"', 'tandem = "gone"'),
      "unknown tandem gone",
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

  test("the static tandem may run on Ollama Cloud, on a model and effort it offers", () => {
    const withOllama = { providers: [...catalog.providers, ...ollamaCloudCatalog().providers] };
    const ollama = valid
      .replace('"openai-codex"', '"ollama-cloud"')
      .replace("fixture-reasoner", "gpt-oss:120b");
    expect(parseSubagentsConfig(ollama, withOllama).quietPrep?.model).toEqual({
      instanceId: "ollama-cloud",
      model: "gpt-oss:120b",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    // Only the models this route runs; a brain model or local tag does not carry over to it.
    for (const id of ["kimi-k2.6", "glm-5.3:cloud"])
      expect(() => parseSubagentsConfig(ollama.replace("gpt-oss:120b", id), withOllama)).toThrow(
        `unknown model ${id}`,
      );
    expect(() =>
      parseSubagentsConfig(ollama.replace("gpt-oss:120b", "fixture-reasoner"), withOllama),
    ).toThrow("unknown model fixture-reasoner");
  });

  test.each(["glm-5.3", "deepseek-v4.1-flash"])(
    "the static Ollama tandem may run %s at low or high only",
    async (id) => {
      const withOllama = { providers: [...catalog.providers, ...ollamaCloudCatalog().providers] };
      const ollama = valid
        .replace('"openai-codex"', '"ollama-cloud"')
        .replace("fixture-reasoner", id);
      for (const effort of ["low", "high"])
        expect(
          parseSubagentsConfig(ollama.replace('effort = "low"', `effort = "${effort}"`), withOllama)
            .quietPrep?.model,
        ).toEqual({
          instanceId: "ollama-cloud",
          model: id,
          options: [{ id: "reasoningEffort", value: effort }],
        });
      expect(() =>
        parseSubagentsConfig(ollama.replace('effort = "low"', 'effort = "medium"'), withOllama),
      ).toThrow("does not take effort");

      // Startup reads the same file through the environment and stops on the refused effort.
      const root = mkdtempSync(join(tmpdir(), "overseer-subagents-"));
      try {
        const path = join(root, "subagents.toml");
        await Bun.write(path, ollama);
        const read = async () => withOllama;
        expect(
          (await subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read))
            ?.quietPrep?.model.model,
        ).toBe(id);
        await Bun.write(path, ollama.replace('effort = "low"', 'effort = "medium"'));
        await expect(
          subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read),
        ).rejects.toThrow("does not take effort");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("a static tandem may fall back to one tandem on another provider", () => {
    const withAnthropic = { providers: [...catalog.providers, ...anthropicCatalog().providers] };
    const backup = `[tandems.quiet-backup]
provider = "anthropic"
model = "claude-haiku-5-5"
effort = "low"
description = "Backup quotes"
`;
    const config = `${valid.replace('tandem = "quiet-fast"', 'tandem = "quiet-fast"\nfallbackTandem = "quiet-backup"')}\n${backup}`;
    expect(parseSubagentsConfig(config, withAnthropic).quietPrep).toEqual({
      tandem: "quiet-fast",
      model: {
        instanceId: "openai-codex",
        model: "fixture-reasoner",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      fallback: {
        tandem: "quiet-backup",
        model: {
          instanceId: "anthropic",
          model: "claude-haiku-5-5",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      },
    });

    const refused: Array<[string, string]> = [
      // The same provider, so a refusal would be retried on the credential that refused it.
      [
        config
          .replace('provider = "anthropic"', 'provider = "openai-codex"')
          .replace("claude-haiku-5-5", "fixture-plain"),
        "another provider",
      ],
      [
        config.replace('fallbackTandem = "quiet-backup"', 'fallbackTandem = "quiet-fast"'),
        "unknown fallback",
      ],
      [
        `${config}\n[tandems.spare]\nprovider = "anthropic"\nmodel = "claude-haiku-5-5"\neffort = "low"\ndescription = "Unused"\n`,
        "Define exactly",
      ],
      [config.replace("claude-haiku-5-5", "claude-opus-5-5"), "unknown model claude-opus-5-5"],
      [
        config.replace(
          'fallbackTandem = "quiet-backup"',
          'fallbackTandem = "quiet-backup"\n[subagents.quietPrep.adaptive]\npicker = "decisions"\ncandidates = ["quiet-fast", "quiet-backup"]',
        ),
        "static route only",
      ],
    ];
    for (const [text, message] of refused)
      expect(() => parseSubagentsConfig(text, withAnthropic)).toThrow(message);
  });

  test("the static tandem may run on Anthropic, on a model and effort it offers", () => {
    const withAnthropic = { providers: [...catalog.providers, ...anthropicCatalog().providers] };
    const anthropic = valid
      .replace('"openai-codex"', '"anthropic"')
      .replace("fixture-reasoner", "claude-haiku-5-5");
    expect(parseSubagentsConfig(anthropic, withAnthropic).quietPrep?.model).toEqual({
      instanceId: "anthropic",
      model: "claude-haiku-5-5",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    for (const model of ["claude-opus-5-5", "fixture-reasoner"]) {
      expect(() =>
        parseSubagentsConfig(anthropic.replace("claude-haiku-5-5", model), withAnthropic),
      ).toThrow(`unknown model ${model}`);
    }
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
        (await subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read))?.quietPrep
          ?.tandem,
      ).toBe("quiet-fast");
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

describe("adaptive quietPrep candidates", () => {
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

describe("adaptive quietPrep in the config file", () => {
  const adaptive = `
version = 1

[tandems.fast]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "low"
description = "Quick quotes from a short exchange"

[tandems.deep]
provider = "openai-codex"
model = "fixture-reasoner"
effort = "high"
description = "Careful quotes from a long, tangled exchange"

[subagents.quietPrep]
tandem = "fast"

[subagents.quietPrep.adaptive]
picker = "decisions"
candidates = ["fast", "deep"]
`;

  test("the named Decisions picker chooses between the candidates, defaulting to the static tandem", () => {
    const { quietPrep } = parseSubagentsConfig(adaptive, catalog);
    if (!quietPrep) throw new Error("Missing quietPrep route");
    expect(quietPrep.tandem).toBe("fast");
    expect(quietPrep.model).toEqual({
      instanceId: "openai-codex",
      model: "fixture-reasoner",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
    expect(quietPrep.adaptive?.static.name).toBe("fast");
    expect(
      quietPrep.adaptive?.candidates.map(({ name, description }) => [name, description]),
    ).toEqual([
      ["fast", "Quick quotes from a short exchange"],
      ["deep", "Careful quotes from a long, tangled exchange"],
    ]);
  });

  test("a static route stays static: no picker without the adaptive table", () => {
    expect(parseSubagentsConfig(valid, catalog).quietPrep?.adaptive).toBeUndefined();
  });

  test.each([
    ["no picker named", adaptive.replace('picker = "decisions"\n', ""), "invalid"],
    ["another picker", adaptive.replace('"decisions"', '"random"'), "invalid"],
    [
      "an unknown adaptive key",
      adaptive.replace('picker = "decisions"', 'picker = "decisions"\ntimeoutMs = 9000'),
      "invalid",
    ],
    ["one candidate", adaptive.replace('["fast", "deep"]', '["fast"]'), "invalid"],
    [
      "a static tandem outside the candidates",
      adaptive.replace('["fast", "deep"]', '["deep", "fast2"]'),
      "candidate",
    ],
    [
      "a defined tandem that is not a candidate",
      `${adaptive}\n[tandems.spare]\nprovider = "openai-codex"\nmodel = "fixture-reasoner"\neffort = "medium"\ndescription = "Spare"\n`,
      "Define exactly the tandems used",
    ],
    [
      "an Ollama Cloud candidate alongside Codex",
      adaptive.replace(
        'provider = "openai-codex"\nmodel = "fixture-reasoner"\neffort = "high"',
        'provider = "ollama-cloud"\nmodel = "gpt-oss:120b"\neffort = "high"',
      ),
      "same provider",
    ],
    [
      "an Anthropic candidate alongside Codex",
      adaptive.replace(
        'provider = "openai-codex"\nmodel = "fixture-reasoner"\neffort = "high"',
        'provider = "anthropic"\nmodel = "claude-haiku-5-5"\neffort = "high"',
      ),
      "same provider",
    ],
    [
      "a candidate effort the model lacks",
      adaptive.replace(
        'model = "fixture-reasoner"\neffort = "high"',
        'model = "fixture-plain"\neffort = "high"',
      ),
      "does not take effort high",
    ],
  ])("refuses %s", (_case, text, message) => {
    const withRoutes = {
      providers: [
        ...catalog.providers,
        ...ollamaCloudCatalog().providers,
        ...anthropicCatalog().providers,
      ],
    };
    expect(() => parseSubagentsConfig(text, withRoutes)).toThrow(message);
  });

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
