import { expect, test } from "bun:test";
import {
  DEFAULT_OPERATOR_SETTINGS,
  type OperatorSettings,
  type SettingsCapabilities,
} from "@overseer/protocol";
import { bindBrainDefaults, withBrainSelection } from "./operator-picker.ts";

class SelectStub extends EventTarget {
  options: { value: string; textContent: string; dataset: Record<string, string> }[] = [];
  ownerDocument = { createElement: () => ({ value: "", textContent: "", dataset: {} }) };
  disabled = false;
  value = "";
  replaceChildren(...options: SelectStub["options"]) {
    this.options = options;
    this.value = options[0]?.value ?? "";
  }
  pick(value: string) {
    this.value = value;
    this.dispatchEvent(new Event("change"));
  }
}

const effort = (...values: string[]) => ({ id: "reasoningEffort", values, default: values[0]! });

test("Settings lists each speed of a model as its own entry and saves the one picked", () => {
  const brains: NonNullable<SettingsCapabilities["brains"]> = [
    {
      provider: "fireworks",
      provider_label: "Fireworks",
      model: "deepseek",
      model_label: "DeepSeek",
      effort: effort("none", "low"),
      speeds: [
        { id: "ultrafast", note: "Fastest." },
        { id: "priority", note: "Half price." },
        { id: "standard" },
      ],
    },
    {
      provider: "anthropic",
      provider_label: "Anthropic",
      model: "claude",
      model_label: "Claude",
      effort: effort("medium", "max"),
      speeds: [],
    },
  ];
  let saved: OperatorSettings = DEFAULT_OPERATOR_SETTINGS;
  const model = new SelectStub();
  const efforts = new SelectStub();
  const note = { textContent: "" };
  const catalog = { brains, operator: { providers: [] } } as never;
  const bind = () =>
    bindBrainDefaults(
      { model, effort: efforts, modelField: {}, note } as never,
      () => saved,
      catalog,
    );
  const picked = bind();
  const save = () => withBrainSelection(saved, picked(), catalog);
  const options = () => Object.fromEntries(save().options.map(({ id, value }) => [id, value]));

  expect(model.options.map((option) => [option.textContent, option.dataset.speed])).toEqual([
    ["DeepSeek", "ultrafast"],
    ["DeepSeek", "priority"],
    ["DeepSeek", "standard"],
    ["Claude", undefined],
  ]);
  expect(model.value).toBe("deepseek ultrafast");

  efforts.pick("none");
  saved = save();
  model.pick("deepseek priority");
  expect(options().reasoningEffort).toBe("none");
  expect(note.textContent).toContain("Half price.");
  expect(note.textContent).toContain(
    "The Brain model and effort are for calls and other work. Typed chat can have its own. Another model applies the next time you talk. A new effort applies from the next request.",
  );
  expect(options()).toMatchObject({ brainModel: "deepseek", "brainSpeed:deepseek": "priority" });

  saved = save();
  model.pick("claude");
  expect(efforts.options.map((option) => option.value)).toEqual(["medium", "max"]);
  expect(options()).toMatchObject({ brainModel: "claude", "brainSpeed:deepseek": "priority" });

  // Reloaded settings show the saved speed again.
  bind();
  expect(model.value).toBe("deepseek priority");
});

test("each model keeps its own effort, starting from its default", () => {
  const speeds = [{ id: "ultrafast" as const }];
  const brains = ["deepseek", "glm"].map((id) => ({
    provider: "fireworks",
    provider_label: "Fireworks",
    model: id,
    model_label: id,
    effort: { id: "reasoningEffort", values: ["low", "high", "max"], default: "high" },
    speeds,
  }));
  let saved: OperatorSettings = {
    ...DEFAULT_OPERATOR_SETTINGS,
    options: [{ id: "reasoningEffort", value: "low" }],
  };
  const model = new SelectStub();
  const efforts = new SelectStub();
  const catalog = { brains, operator: { providers: [] } } as never;
  const bind = () =>
    bindBrainDefaults(
      { model, effort: efforts, modelField: {}, note: {} } as never,
      () => saved,
      catalog,
    );
  let picked = bind();
  const save = () => withBrainSelection(saved, picked(), catalog);
  expect(efforts.value).toBe("low");

  model.pick("glm ultrafast");
  expect(efforts.value).toBe("high");
  saved = save();
  expect(saved.options).toContainEqual({ id: "reasoningEffort", value: "high" });

  // After a reload, the earlier model comes back at the effort it had.
  picked = bind();
  model.pick("deepseek ultrafast");
  expect(efforts.value).toBe("low");
  saved = save();
  efforts.pick("max");
  saved = save();
  model.pick("glm ultrafast");
  expect(efforts.value).toBe("high");
  saved = save();
  model.pick("deepseek ultrafast");
  expect(efforts.value).toBe("max");
  saved = save();
  expect(saved.options).toContainEqual({ id: "reasoningEffort", value: "max" });
});
