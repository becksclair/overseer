import { describe, expect, test } from "bun:test";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import {
  applySkillModelOverride,
  parseSkillModelEffort,
  SKILL_EFFORT_LEVELS,
  skillEffortToOperatorEffort,
  SkillModelOverrideScope,
  withSkillModelOverride,
} from "./skill-model-effort.ts";

const base: OperatorModelSelection = {
  instanceId: "codex",
  model: "gpt-6.1-terra",
  options: [
    { id: "reasoningEffort", value: "low" },
    { id: "serviceTier", value: "priority" },
  ],
};

describe("parseSkillModelEffort", () => {
  test("parses model, effort, max alias, thinking, and inherit", () => {
    expect(parseSkillModelEffort({ model: "gpt-6.2-sol", effort: "high" })).toEqual({
      override: { model: "gpt-6.2-sol", effort: "high" },
      model: "gpt-6.2-sol",
      effort: "high",
      warnings: [],
    });
    expect(parseSkillModelEffort({ effort: "max" })).toEqual({
      override: { effort: "xhigh" },
      effort: "xhigh",
      warnings: [],
    });
    expect(parseSkillModelEffort({ effort: " HIGH " })).toMatchObject({
      effort: "high",
      warnings: [],
    });
    expect(parseSkillModelEffort({ model: "inherit" })).toEqual({ warnings: [] });
    expect(parseSkillModelEffort({ model: " InHeRiT " })).toEqual({ warnings: [] });
    expect(parseSkillModelEffort({ thinking: "low" })).toEqual({
      override: { effort: "low" },
      effort: "low",
      warnings: [],
    });
    expect(parseSkillModelEffort({ thinking: false })).toMatchObject({ effort: "off" });
    expect(parseSkillModelEffort({ thinking: true })).toMatchObject({ effort: "medium" });
    for (const level of SKILL_EFFORT_LEVELS)
      expect(parseSkillModelEffort({ effort: level }).effort).toBe(level);
    expect(parseSkillModelEffort(undefined)).toEqual({ warnings: [] });
    expect(parseSkillModelEffort("not-a-record")).toEqual({ warnings: [] });
  });

  test("ignores both effort and thinking when both are present, keeping model", () => {
    const parsed = parseSkillModelEffort({
      model: "gpt-6.2-sol",
      effort: "high",
      thinking: true,
    });
    expect(parsed).toEqual({
      override: { model: "gpt-6.2-sol" },
      model: "gpt-6.2-sol",
      warnings: ['Skill frontmatter sets both "effort" and "thinking"; ignored both overrides.'],
    });
  });

  test("ignores invalid model and effort values with clear warnings", () => {
    for (const model of ["", "   ", "bad model", "model\nline", 42, null, "x".repeat(300)])
      expect(parseSkillModelEffort({ model, effort: "high" })).toEqual({
        override: { effort: "high" },
        effort: "high",
        warnings: ['Ignored invalid "model" frontmatter override.'],
      });
    for (const effort of ["extreme", "", 3, null]) {
      const parsed = parseSkillModelEffort({ model: "gpt-6.2-sol", effort });
      expect(parsed).toEqual({
        override: { model: "gpt-6.2-sol" },
        model: "gpt-6.2-sol",
        warnings: ['Ignored invalid "effort" frontmatter override.'],
      });
    }
    expect(parseSkillModelEffort({ thinking: "ish" }).warnings).toEqual([
      'Ignored invalid "thinking" frontmatter override.',
    ]);
  });
});

describe("operator effort conversion", () => {
  test("converts normalized effort levels for the operator contract", () => {
    expect(skillEffortToOperatorEffort("off")).toBe("none");
    expect(skillEffortToOperatorEffort("minimal")).toBe("minimal");
    expect(skillEffortToOperatorEffort("low")).toBe("low");
    expect(skillEffortToOperatorEffort("medium")).toBe("medium");
    expect(skillEffortToOperatorEffort("high")).toBe("high");
    expect(skillEffortToOperatorEffort("xhigh")).toBe("xhigh");
  });

  test("applies model and effort overrides without mutating the base selection", () => {
    const snapshot = structuredClone(base);
    expect(applySkillModelOverride(base, { model: "gpt-6.2-sol", effort: "off" })).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-sol",
      options: [
        { id: "reasoningEffort", value: "none" },
        { id: "serviceTier", value: "priority" },
      ],
    });
    expect(base).toEqual(snapshot);
    expect(applySkillModelOverride(base, undefined)).toEqual(base);
  });

  test("updates whichever reasoning option id the selection already uses", () => {
    const claude: OperatorModelSelection = {
      instanceId: "claude",
      model: "claude-sonnet-5",
      options: [{ id: "effort", value: "low" }],
    };
    expect(applySkillModelOverride(claude, { effort: "high" })).toEqual({
      instanceId: "claude",
      model: "claude-sonnet-5",
      options: [{ id: "effort", value: "high" }],
    });
    const bare: OperatorModelSelection = {
      instanceId: "codex",
      model: "gpt-6.1-terra",
      options: [],
    };
    expect(applySkillModelOverride(bare, { effort: "xhigh" })).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
  });
});

describe("turn-scoped override restoration", () => {
  test("restores the base selection after success, thrown errors, and aborts", async () => {
    const scope = new SkillModelOverrideScope(base);
    expect(scope.base).toBe(base);
    expect(scope.current).toBe(base);

    const during = await scope.run({ model: "gpt-6.2-sol", effort: "high" }, async (selection) => {
      expect(scope.current).toBe(selection);
      expect(selection.model).toBe("gpt-6.2-sol");
      return selection.model;
    });
    expect(during).toBe("gpt-6.2-sol");
    expect(scope.current).toBe(base);

    await expect(
      scope.run({ effort: "high" }, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(scope.current).toBe(base);

    const controller = new AbortController();
    const aborted = scope.run({ effort: "high" }, () => {
      return new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
        controller.abort();
      });
    });
    await expect(aborted).rejects.toThrow("aborted");
    expect(scope.current).toBe(base);

    scope.activate({ effort: "high" });
    expect(scope.current.options[0]?.value).toBe("high");
    expect(scope.restore()).toBe(base);
  });

  test("nested turns restore the outer override and direct activation works", async () => {
    const scope = new SkillModelOverrideScope(base);
    await scope.run({ model: "outer-model" }, async () => {
      await scope.run({ effort: "high" }, () => {
        expect(scope.current.model).toBe("outer-model");
        expect(scope.current.options[0]?.value).toBe("high");
      });
      expect(scope.current.model).toBe("outer-model");
      expect(scope.current.options[0]?.value).toBe("low");
    });
    expect(scope.current).toBe(base);

    const result = await withSkillModelOverride(base, { effort: "minimal" }, (selection) => {
      expect(selection.options[0]?.value).toBe("minimal");
      return "done";
    });
    expect(result).toBe("done");
    expect(base.options[0]?.value).toBe("low");
  });
});
