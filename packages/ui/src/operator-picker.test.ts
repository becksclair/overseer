import { expect, test } from "bun:test";
import {
  DEFAULT_OPERATOR_SETTINGS,
  type OperatorSettings,
  type SessionModel,
  type SessionModelUpdate,
  type SettingsCapabilities,
} from "@overseer/protocol";
import { bindBrainDefaults, mountBrainModel, withBrainSelection } from "./operator-picker.ts";

class ElementStub extends EventTarget {
  children: ElementStub[] = [];
  ownerDocument = { createElement: (): ElementStub => new ElementStub() };
  attributes = new Map<string, string>();
  title = "";
  textContent = "";
  click() {
    this.dispatchEvent(new Event("click"));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  append(...children: ElementStub[]) {
    this.children.push(...children);
  }
  replaceChildren() {
    this.children = [];
  }
  hidePopover() {}
}

function picker() {
  const root = new ElementStub();
  const requests: {
    change?: SessionModelUpdate;
    result: ReturnType<typeof Promise.withResolvers<SessionModel>>;
  }[] = [];
  const badge = mountBrainModel(root as unknown as HTMLElement, (_id, change) => {
    const result = Promise.withResolvers<SessionModel>();
    requests.push({ change, result });
    return result.promise;
  });
  const button = root.children[0]!;
  const info = root.children[1]!;
  return {
    badge,
    button,
    requests,
    choices: info.children[2]!,
    status: info.children[3]!,
  };
}

const current = {
  instanceId: "fireworks",
  model: "deepseek",
  effort: "high",
  threadGeneration: 2,
  efforts: ["none", "low", "high", "max"],
};

test("Reset refreshes the Brain badge and ignores late replies from the previous generation", async () => {
  const { badge, button, requests } = picker();
  badge.setSession("session", 1);
  badge.setSession("session", 1);
  badge.setSession("session", 2);
  expect(requests).toHaveLength(2);
  requests[1]!.result.resolve(current);
  await requests[1]!.result.promise;
  requests[0]!.result.resolve({ instanceId: "brain", model: "previous" });
  await requests[0]!.result.promise;
  expect(button.title).toBe("deepseek · high");
});

test("the composer displays effective effort and saves only a supported level on the same pin", async () => {
  const { badge, button, choices, requests, status } = picker();
  badge.setSession("session", 2);
  requests[0]!.result.resolve(current);
  await requests[0]!.result.promise;
  expect(button.children[0]!.textContent).toBe("High");
  expect(choices.children.map((option) => option.textContent)).toEqual([
    "None",
    "Low",
    "High",
    "Max",
  ]);
  expect(choices.children[2]!.attributes.get("aria-pressed")).toBe("true");
  choices.children[1]!.click();
  choices.children[3]!.click();
  expect(requests).toHaveLength(2);
  expect(requests[1]!.change).toEqual({
    instanceId: "fireworks",
    model: "deepseek",
    effort: "low",
    expectedThreadGeneration: 2,
  });
  requests[1]!.result.reject(new Error("Busy"));
  await requests[1]!.result.promise.catch(() => {});
  expect(status.textContent).toBe("Busy");
  expect(button.children[0]!.textContent).toBe("High");
  choices.children[1]!.click();
  requests[2]!.result.resolve({ ...current, effort: "low" });
  await requests[2]!.result.promise;
  expect(button.children[0]!.textContent).toBe("Low");
  expect(choices.children[1]!.attributes.get("aria-pressed")).toBe("true");
});

test("a late save cannot change another session's badge", async () => {
  const { badge, button, choices, requests } = picker();
  badge.setSession("session", 2);
  requests[0]!.result.resolve({ ...current, adaptive: true });
  await requests[0]!.result.promise;
  expect(button.children[0]!.textContent).toBe("Auto");
  choices.children[2]!.click();
  badge.setSession("next", 1);
  requests[2]!.result.resolve({ ...current, threadGeneration: 1, effort: "none" });
  await requests[2]!.result.promise;
  requests[1]!.result.resolve(current);
  await requests[1]!.result.promise;
  expect(button.children[0]!.textContent).toBe("None");
});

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

  // Each pick is applied as it is made.
  efforts.pick("none");
  saved = save();
  model.pick("deepseek priority");
  expect(options().reasoningEffort).toBe("none");
  expect(note.textContent).toContain("Half price.");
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
