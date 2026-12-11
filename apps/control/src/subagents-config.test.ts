import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorCatalog } from "@overseer/operator-contract";
import { parseSubagentsConfig, subagentsConfigFromEnvironment } from "./subagents-config.ts";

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
    ["another provider", valid.replace('"openai-codex"', '"ollama-cloud"'), "invalid"],
    ["another subagent type", `${valid}\n[subagents.executor]\ntandem = "quiet-fast"\n`, "invalid"],
    [
      "a second tandem, even one never selected",
      `${valid}\n[tandems.spare]\nprovider = "openai-codex"\nmodel = "gpt-nope"\neffort = "low"\ndescription = "Unused"\n`,
      "Define exactly one tandem",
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
      expect(
        subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read),
      ).rejects.toThrow("cannot be read");
      await Bun.write(path, valid);
      expect(
        (await subagentsConfigFromEnvironment({ OVERSEER_SUBAGENTS_CONFIG: path }, read))?.quietPrep
          .tandem,
      ).toBe("quiet-fast");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
