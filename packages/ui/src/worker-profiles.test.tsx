import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { WorkerProfiles, WorkerProfileSettings } from "@overseer/protocol";
import { elementTree, mountComponent } from "./component-fixture.ts";
import { WorkerProfilesPanel } from "./worker-profiles.tsx";

ownClock();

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
    /** Lets a save finish and draws the page again. */
    async settled() {
      await panel.settle();
      panel.render();
    },
    limit: () =>
      [...elementTree(panel.element("worker-panel"))].findLast((node) => node.type === "input")!,
  };
}

const typed = (value: string) => ({ target: { value } });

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

test("a choice is saved at once, without an effort and a speed the model does not have", async () => {
  const { panel, sent, find, settled } = await mount(async (settings) => ({
    ...saved,
    ...settings,
    revision: 4,
  }));
  expect(panel.markup()).not.toContain("Save");
  panel.fire(find("select"), "onChange", typed("fireworks deepseek"));
  await settled();
  const everyday = {
    ...saved.profiles[0]!,
    provider: "fireworks",
    model: "deepseek",
    effort: "low",
    fast: false,
  };
  const profiles = [everyday, ...saved.profiles.slice(1)];
  expect(sent).toEqual([{ revision: 3, monthlyLimitUsd: null, profiles }]);
  // Said beside the profile that was changed.
  expect(panel.markup().split("Investigations")[0]).toContain("Saved");
});

test("typing is saved once it pauses, or when the field is left", async () => {
  const { panel, sent, find, limit, settled } = await mount(async (settings) => ({
    ...saved,
    ...settings,
    revision: settings.revision + 1,
  }));
  for (const text of ["Bulk", "Bulk ", "Bulk mail"])
    panel.fire(find("textarea"), "onChange", typed(text));
  await settled();
  expect(sent).toHaveLength(0);
  await Bun.sleep(750);
  expect(sent.map(({ profiles }) => profiles[0]!.description)).toEqual(["Bulk mail"]);

  await settled();
  // A Spanish keyboard has a comma here.
  panel.fire(limit(), "onChange", typed("12,5"));
  panel.fire(limit(), "onBlur");
  await settled();
  expect(sent.at(-1)).toMatchObject({ revision: 4, monthlyLimitUsd: 12.5 });
  expect(limit().props.value).toBe("12,5");
  panel.fire(limit(), "onBlur");
  await settled();
  expect(sent).toHaveLength(2);
});

test("an amount means the same with a comma or a point, and with thousands apart", async () => {
  const { panel, sent, limit, settled } = await mount(async (settings) => ({
    ...saved,
    ...settings,
    revision: settings.revision + 1,
  }));
  for (const [text, amount] of [
    ["1,000", 1000],
    ["1.000", 1000],
    ["100,000", 100_000],
    ["1,234.50", 1234.5],
    ["1.234,5", 1234.5],
    ["$ 20", 20],
    ["0.5", 0.5],
    ["", null],
  ] as const) {
    panel.fire(limit(), "onChange", typed(text));
    panel.fire(limit(), "onBlur");
    await settled();
    expect([text, sent.at(-1)!.monthlyLimitUsd]).toEqual([text, amount]);
  }
});

test("what is typed during a save stays and is saved next", async () => {
  const replies: (() => void)[] = [];
  const { panel, sent, find, settled } = await mount(async (settings) => {
    await new Promise<void>((resolve) => replies.push(resolve));
    return { ...saved, ...settings, revision: settings.revision + 1 };
  });
  panel.fire(find("select", 1), "onChange", typed("low"));
  panel.fire(find("textarea"), "onChange", typed("Mail"));
  panel.fire(find("textarea"), "onBlur");
  expect(sent).toHaveLength(1);
  replies.shift()!();
  await settled();
  expect(find("textarea").props.value).toBe("Mail");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.revision).toBe(4);
  expect(sent[1]!.profiles[0]).toMatchObject({ effort: "low", description: "Mail" });
});

test("an empty description or an impossible limit is not saved, and the page says why", async () => {
  const { panel, sent, find, limit, settled } = await mount(async () => saved);
  panel.fire(find("textarea"), "onChange", typed("  "));
  panel.fire(find("textarea"), "onBlur");
  await settled();
  expect(panel.markup().split("Investigations")[0]).toContain("Say what “Everyday work” is for.");
  // It holds back a change elsewhere too, so it says there which worker is meant.
  panel.fire(find("select", 3), "onChange", typed("low"));
  await settled();
  expect(panel.markup().split("Investigations").at(-1)).toContain(
    "Say what “Everyday work” is for.",
  );
  panel.fire(find("textarea"), "onChange", typed("Mail"));
  for (const amount of ["-1", "0", "ten", "100001", "0.125", "1,00,0"]) {
    panel.fire(limit(), "onChange", typed(amount));
    panel.fire(limit(), "onBlur");
    await settled();
    expect(panel.markup()).toContain("Not saved. Enter a monthly limit");
  }
  expect(sent).toHaveLength(0);
});

test("a save that lost to another device shows the version that is saved", async () => {
  let latest = saved;
  const { panel, sent, find, settled } = await mount(
    async () => {
      throw new Error("409");
    },
    () => latest,
  );
  panel.fire(find("select", 1), "onChange", typed("low"));
  await settled();
  expect(panel.markup()).toContain("Nothing changed.");
  expect(find("select", 1).props.value).toBe("low");
  latest = { ...saved, revision: 4, monthlyLimitUsd: 20 };
  const again = [...elementTree(panel.element("settings-problem"))].at(-1)!;
  panel.fire(again, "onClick");
  await settled();
  expect(sent).toHaveLength(2);
  expect(panel.markup()).toContain("This is the saved version.");
  expect(panel.markup()).toContain('value="20"');
  expect(find("select", 1).props.value).toBe("medium");
});

test("a model the daemon lost is marked once a save is refused, and the edits stay", async () => {
  // Two other profiles keep models that are gone or go. Those were not refused.
  let latest = structuredClone(saved);
  latest.profiles[3]!.model = "gpt-gone";
  const { panel, find, settled } = await mount(
    async () => {
      throw new Error("400");
    },
    () => latest,
  );
  expect(panel.markup()).toContain("Sonnet · Anthropic API key, billed by use");
  latest = { ...latest, choices: latest.choices.slice(0, 2) };
  panel.fire(find("select"), "onChange", typed("anthropic claude-sonnet-5-6"));
  await settled();
  const [everyday] = panel.markup().split("Investigations");
  expect(everyday).toContain("claude-sonnet-5-6 (not available)");
  expect(everyday).toMatch(
    /<span role="alert">[^<]*no access to claude-sonnet-5-6 now\. Nothing changed\./u,
  );
});
