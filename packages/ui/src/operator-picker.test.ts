import { expect, test } from "bun:test";
import type { SessionModel, SessionModelUpdate } from "@overseer/protocol";
import { mountBrainModel } from "./operator-picker.ts";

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
