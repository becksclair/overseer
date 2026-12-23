import { expect, test } from "bun:test";
import type { WorkerProfiles, WorkerProfileSettings } from "@overseer/protocol";
import { elementTree, mountComponent } from "./component-fixture.ts";
import { WorkerProfilesPanel } from "./worker-profiles.tsx";

const terra = { provider: "openai-codex", model: "gpt-6.1-terra", effort: "medium", fast: true };
const saved: WorkerProfiles = {
  revision: 3,
  monthlyLimitUsd: null,
  spentUsd: 1.239,
  profiles: [
    { id: "everyday", description: "Bulk reading", ...terra },
    { id: "investigator", description: "Conflicting sources", ...terra },
    {
      id: "optimizer",
      description: "Several limits",
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      effort: "medium",
      fast: false,
    },
    { id: "business-calls", description: "Later", ...terra, effort: "low" },
  ],
  choices: [
    {
      provider: "fireworks",
      model: "deepseek",
      label: "DeepSeek",
      billing: "api",
      efforts: ["low", "high"],
      fast: false,
    },
    {
      provider: "openai-codex",
      model: "gpt-6.1-terra",
      label: "Terra",
      billing: "subscription",
      efforts: ["low", "medium"],
      fast: true,
    },
    {
      provider: "anthropic",
      model: "claude-sonnet-5-6",
      label: "Sonnet",
      billing: "api",
      efforts: ["medium"],
      fast: false,
    },
  ],
};

async function mount(
  save: (settings: WorkerProfileSettings) => Promise<unknown>,
  latest: () => WorkerProfiles = () => saved,
) {
  const sent: WorkerProfileSettings[] = [];
  const panel = mountComponent(
    WorkerProfilesPanel,
    {
      className: "sheet",
      onBack() {},
      api: {
        read: async () => latest(),
        save(settings) {
          sent.push(settings);
          return save(settings);
        },
      },
    },
    { effects: true },
  );
  await panel.settle();
  panel.render();
  const find = (type: string, at = 0) =>
    [...elementTree(panel.element("worker-panel"))].filter((node) => node.type === type)[at]!;
  return {
    panel,
    sent,
    find,
    async submit() {
      panel.fire(find("form"), "onSubmit", { preventDefault() {} });
      await panel.settle();
      panel.render();
    },
  };
}

test("shows every kind of work, what is unavailable and what was spent", async () => {
  const { panel } = await mount(
    async () => saved,
    () => ({ ...saved, choices: saved.choices.slice(0, 2) }),
  );
  const html = panel.markup();
  for (const text of ["Everyday work", "Investigations", "Complex optimization", "Business calls"])
    expect(html).toContain(text);
  expect(html).toContain("claude-sonnet-5-6 (not available)");
  expect(html).toContain("A change applies to the next");
  expect(html).toContain("1.24 used this month");
});

test("changing the model drops an effort and a speed it does not have, then saves the whole set", async () => {
  const { panel, sent, find, submit } = await mount(async (settings) => ({
    ...saved,
    ...settings,
    revision: 4,
  }));
  panel.fire(find("select"), "onChange", { target: { value: "fireworks deepseek" } });
  panel.fire(
    find(
      "input",
      [...elementTree(panel.element("worker-panel"))].filter((n) => n.type === "input").length - 1,
    ),
    "onChange",
    { target: { value: "12.5" } },
  );
  panel.render();
  await submit();
  expect(sent).toEqual([
    {
      revision: 3,
      monthlyLimitUsd: 12.5,
      profiles: [
        {
          ...saved.profiles[0]!,
          provider: "fireworks",
          model: "deepseek",
          effort: "low",
          fast: false,
        },
        ...saved.profiles.slice(1),
      ],
    },
  ]);
  expect(panel.markup()).toContain("Saved. New workers use these models.");
});

test("a save that lost to another device shows the version that is saved", async () => {
  let latest = saved;
  const { panel, submit } = await mount(
    async () => {
      throw new Error("409");
    },
    () => latest,
  );
  await submit();
  expect(panel.markup()).toContain("Nothing changed.");
  latest = { ...saved, revision: 4, monthlyLimitUsd: 20 };
  await submit();
  expect(panel.markup()).toContain("This is the saved version.");
  expect(panel.markup()).toContain('value="20"');
});

test("a model the daemon lost is marked once a save is refused, and the edits stay", async () => {
  let latest = saved;
  const { panel, find, submit } = await mount(
    async () => {
      throw new Error("400");
    },
    () => latest,
  );
  expect(panel.markup()).toContain("Sonnet · Anthropic API key, billed by use");
  panel.fire(find("select"), "onChange", { target: { value: "anthropic claude-sonnet-5-6" } });
  panel.render();
  // Another profile was saved with a model that is gone too. That one was not refused.
  latest = structuredClone({ ...saved, choices: saved.choices.slice(0, 2) });
  latest.profiles[2]!.model = "claude-opus-5-6";
  await submit();
  const [everyday] = panel.markup().split("Investigations");
  expect(everyday).toContain("claude-sonnet-5-6 (not available)");
  // Beside the button, because a phone shows only the end of the page there.
  expect(panel.markup()).toMatch(
    /Save<\/button><\/div><p role="alert">[^<]*no access to claude-sonnet-5-6 now\. Nothing changed\./u,
  );
});
