import { afterEach, beforeEach, expect, test } from "bun:test";
import type {
  LearnedSkill,
  LearnedSkillChange,
  LearnedSkills,
  VoiceLocale,
} from "@overseer/protocol";
import { elementTree, mountComponent } from "../component-fixture.ts";
import { LearnedSkillsSetting } from "./learned-skills.tsx";

const realDocument = globalThis.document;
const realObserver = globalThis.MutationObserver;
const realSetInterval = globalThis.setInterval;
beforeEach(() => {
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    documentElement: { dataset: { settingsPage: "memory" } },
  }) as unknown as Document;
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof MutationObserver;
  globalThis.setInterval = (() => 1) as unknown as typeof setInterval;
});
afterEach(() => {
  globalThis.document = realDocument;
  globalThis.MutationObserver = realObserver;
  globalThis.setInterval = realSetInterval;
});

const trains: LearnedSkill = {
  name: "italian-trains",
  version: "one",
  title: "Train times in Italy",
  description: "Look a train up.",
  procedure: "Ask by station code.",
  changedAt: "2027-01-01T10:00:00.000Z",
  uses: 3,
  lastUsedAt: "2027-01-02T10:00:00.000Z",
  isSetAside: false,
};

async function mount(
  answer: (change: LearnedSkillChange) => LearnedSkills,
  saved: LearnedSkills = { skills: [trains] },
  language: VoiceLocale = "en",
) {
  const changes: LearnedSkillChange[] = [];
  const view = mountComponent(
    LearnedSkillsSetting,
    {
      api: {
        language: () => language,
        openThread() {},
        learnedSkills: async () => saved,
        async changeLearnedSkill(change) {
          changes.push(change);
          return answer(change);
        },
      },
    },
    { effects: true },
  );
  const settle = async () => {
    await view.settle();
    view.render();
  };
  await settle();
  const all = () => [...elementTree(view.tree())];
  const button = (label: string) => all().find(({ props }) => props.children === label);
  return {
    changes,
    saved,
    button,
    areas: () => all().filter(({ type }) => type === "textarea"),
    alert: () => all().find(({ props }) => props.role === "alert")?.props.children,
    texts: () => all().map(({ props }) => [props.children].flat().join("")),
    async press(label: string) {
      view.fire(button(label)!, "onClick");
      await settle();
    },
    write(at: number, value: string) {
      const area = all().filter(({ type }) => type === "textarea")[at]!;
      view.fire(area, "onChange", { currentTarget: { value } });
    },
    async submit(form = 0) {
      view.fire(all().filter(({ type }) => type === "form")[form]!, "onSubmit", {
        preventDefault() {},
      });
      await settle();
    },
    async look() {
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    },
  };
}

test("a skill is corrected from the version that was opened, and a refusal keeps the text", async () => {
  let refused: LearnedSkills["refused"] = "stale";
  const at = await mount(() => ({
    skills: [{ ...trains, version: "two" }],
    ...(refused && { refused }),
  }));
  expect(at.texts().join("\n")).toContain("Used 3 times, last Jan 2, 2027");
  await at.press("Edit");
  at.write(2, "Call the station.");
  // Another device saves meanwhile.
  at.saved.skills = [{ ...trains, version: "two", procedure: "Ask at the desk." }];
  await at.look();
  expect(at.areas()[2]!.props.value).toBe("Call the station.");

  await at.submit();
  expect(at.changes).toMatchObject([
    { action: "edit", name: trains.name, version: "one", procedure: "Call the station." },
  ]);
  expect(at.alert()).toContain("changed in the meantime");
  expect(at.areas()[2]!.props.value).toBe("Call the station.");

  refused = undefined;
  await at.press("Cancel");
  await at.press("Edit");
  await at.submit();
  expect(at.changes.at(-1)).toMatchObject({ version: "two" });
  expect(at.areas()).toEqual([]);
  expect(at.alert()).toBeUndefined();
});

test("a skill is set aside and brought back with one press each", async () => {
  const at = await mount(({ action }) => ({
    skills: [{ ...trains, isSetAside: action === "set-aside" }],
  }));
  await at.press("Set aside");
  expect(at.button("Edit")).toBeUndefined();
  await at.press("Bring back");
  expect(at.button("Edit")).toBeDefined();
  expect(at.changes).toEqual([
    { action: "set-aside", name: trains.name, version: "one" },
    { action: "bring-back", name: trains.name },
  ]);
});

test("a draft stays until it is saved or cancelled, whatever happens to another skill", async () => {
  const boats: LearnedSkill = { ...trains, name: "boats", title: "Boats" };
  const planes: LearnedSkill = { ...trains, name: "planes", title: "Planes" };
  const skills = [trains, boats, planes];
  let refused: LearnedSkills["refused"] = "stale";
  const at = await mount(() => ({ skills, ...(refused && { refused }) }), { skills });
  const titles = () =>
    at
      .areas()
      .filter((_, index) => index % 3 === 0)
      .map(({ props }) => props.value);
  await at.press("Edit");
  at.write(0, "Trains, corrected");
  await at.submit();
  expect(at.alert()).toContain("changed in the meantime");

  await at.press("Edit");
  at.write(3, "Boats, corrected");
  refused = undefined;
  await at.press("Set aside");
  expect(at.changes.at(-1)).toMatchObject({ action: "set-aside", name: "planes" });
  expect(titles()).toEqual(["Trains, corrected", "Boats, corrected"]);

  await at.submit(1);
  expect(at.changes.at(-1)).toMatchObject({ name: "boats", title: "Boats, corrected" });
  expect(titles()).toEqual(["Trains, corrected"]);
  await at.press("Cancel");
  expect(titles()).toEqual([]);
});

test.each([
  ["en", "No use counted since Jan 1, 2027", "No use counted yet"],
  ["es-ES", "Ningún uso contado desde el 1 ene 2027", "Aún no se ha contado ningún uso"],
  ["it-IT", "Nessun uso dall’inizio del conteggio (1 gen 2027)", "Nessun uso contato finora"],
] as const)(
  "in %s a skill without a counted use is not called unused",
  async (locale, since, none) => {
    const { lastUsedAt: _, ...never } = { ...trains, uses: 0 };
    const look = async (counted: Partial<LearnedSkills>) => {
      const at = await mount(() => ({ skills: [] }), { skills: [never], ...counted }, locale);
      return at.texts().join("\n");
    };
    expect(await look({ countedSince: "2027-01-01T10:00:00.000Z" })).toContain(since);
    expect(await look({})).toContain(none);
  },
);
