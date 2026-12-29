import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Objective, ObjectiveResult, ObjectiveGrant } from "@overseer/protocol";
import { elementTree, mountComponent } from "./component-fixture.ts";
import {
  lampDetail,
  lampReturn,
  objectiveList,
  objectiveScenes,
  objectivesApi,
  SHOWN_AT,
} from "./objectives-panel-fixture.ts";
import type { ObjectivesPanelApi } from "./objectives-api.ts";
import { everyText, nextCheckText, sourcesText, when } from "./objective-words.ts";
import { ObjectivesPanel } from "./objectives-panel.tsx";
import { SelectField } from "./select-field.tsx";

beforeAll(() => void setSystemTime(new Date(SHOWN_AT)));
afterAll(() => void setSystemTime());

const mount = (
  api: Partial<ObjectivesPanelApi> = {},
  props: Partial<Parameters<typeof ObjectivesPanel>[0]> = { initialDetail: lampDetail },
) =>
  mountComponent(
    ObjectivesPanel,
    { api: objectivesApi(api), ...props },
    { nested: true, effects: true, whole: [SelectField] },
  );
type View = ReturnType<typeof mount>;
const scene = (name: keyof typeof objectiveScenes) =>
  mount({}, { initialDetail: objectiveScenes[name] });
const plain = (view: View) => view.markup().replaceAll("<!-- -->", "");

test("evidence from a memory that someone else wrote is not called the owner's memory", () => {
  // As it is stored, so that an older version can read it.
  const sources = [{ kind: "memory" as const }, { kind: "memory" as const, name: "Morgan" }];
  expect(sourcesText({ sources })).toBe("Memory, Someone else: Morgan");
  // Nobody recorded who it was.
  expect(sourcesText({ sources: [{ kind: "memory", name: "someone else" }] })).toBe("Someone else");
});

/** Presses the button with this text and waits for the answer. */
async function press(view: View, text: string) {
  const button = [...elementTree(view.element("objectives"))].find(
    ({ type, props }) =>
      type === "button" && `${props["aria-label"]}${JSON.stringify(props.children)}`.includes(text),
  );
  if (!button) throw new Error(`There is no button ${text}`);
  view.fire(button, "onClick");
  await view.settle();
  view.render();
}

test("the list shows open and finished work with what each one waits for", async () => {
  const view = mount({}, {});
  expect(view.markup()).toContain("Loading…");
  await view.settle();
  view.render();
  const [open, finished] = plain(view).split("Finished");
  for (const text of [
    "harbour concert",
    "The shop confirms",
    "Needs you",
    "Paused",
    "Before that it was waiting: The library opens again",
  ])
    expect(open).toContain(text);
  expect(finished).toContain("Buy a gift for Jonas");
  expect(finished).toContain("Ended");
  expect(finished).toContain("rests on something that was corrected");
});

/** Checks that these stand on the page one after the other. */
function expectInOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(text, from);
    expect(at, text).toBeGreaterThanOrEqual(from);
    from = at + text.length;
  }
}

test("one objective says first what happens next, and last what it is based on", () => {
  expectInOrder(plain(mount()), [
    "Return the reading lamp",
    "The refund of €48",
    "Waiting for someone · 2 of 3 steps done",
    "What happens next",
    "Last check failed today, ",
    "The page of the shop did not load",
    "(2 times in a row)",
    "Waiting for someone: The shop confirms that the parcel arrived",
    "Next check tomorrow, ",
    "Every day · Ends ",
    "Latest · Tuesday, ",
    "Steps",
    "Ask the shop for a return label",
    "Because: The shop takes returns until 10 March (corrected since)",
    "Your limits",
    "Up to €10 for postage",
    "Spends at most €10",
    "How it started",
    "Send that lamp back for me",
    "You said this · Sunday, ",
    "Based on",
    "Corrected: The shop takes returns until 14 March",
    "Mail: Lamp shop",
  ]);
});

test("a question stays readable when the chat can no longer show the located turn", async () => {
  const view = mount(
    {},
    {
      initialDetail: objectiveScenes["needs-you"],
      showMessage: async () => () => false,
    },
  );
  await press(view, "Show in chat");
  expect(plain(view)).toContain("This message is no longer in the conversation.");
  expect(plain(view)).toContain("Do you want the voucher or the money?");
});

test("what it needs from the owner stands before everything else", async () => {
  const asks = scene("needs-you");
  expectInOrder(plain(asks), [
    "Needs you",
    "Do you want the voucher or the money?",
    "Please answer in the chat.",
    "What happens",
  ]);
  expect(asks.markup()).toContain("No check until this is settled");
  // That would let it go on without the answer.
  expect(asks.markup()).not.toContain("Go on");
  const { objective } = objectiveScenes["needs-you"];
  const paused = plain(
    mount({}, { initialDetail: { objective: { ...objective, isPaused: true }, origin: null } }),
  );
  expectInOrder(paused, ["Paused", "It still needs your answer: The shop offers", "Go on"]);
  expect(paused).not.toContain("Please answer in the chat.");
  const unconfirmed = plain(scene("removed-question"));
  expectInOrder(unconfirmed, [
    "Needs you",
    "Something behind this plan was removed. Should it go on?",
    "It still needs your answer: Do you want the voucher",
    "Go on",
  ]);
  expect(unconfirmed).not.toContain("Please answer in the chat.");
  const { objective: removed, origin } = objectiveScenes["removed-question"];
  const both = { objective: { ...removed, isPaused: true as const }, origin };
  expectInOrder(plain(mount({}, { initialDetail: both })), [
    "Paused",
    "Nothing happens until you let it go on.",
    "Something behind this plan was removed. Should it go on?",
    "It still needs your answer: Do you want the voucher",
    "Go on",
  ]);
  expect(plain(scene("removed"))).not.toContain("Something behind this plan");
  expectInOrder(plain(scene("paused")), [
    "Paused",
    "Nothing happens until you let it go on.",
    "Before that it was waiting: The shop confirms",
    "What happens next",
    "No check until you let it go on",
  ]);
  for (const other of ["waiting", "many-steps", "done", "stopped"] as const)
    expect(scene(other).hasElement("objectives__needs-you")).toBe(false);
});

test("a failed check is shown as failed, and never as an answer", () => {
  const worked = plain(scene("many-steps"));
  expect(worked).toMatch(/Last check today, [^<]*: Two movers have answered/);
  expect(worked).not.toContain("failed");

  const list = plain(mount({}, { initialObjectives: objectiveList }));
  expect(list.split("Last check failed")).toHaveLength(2);
});

test("a finished objective shows its result, and nothing of what would happen next", () => {
  const done = scene("done");
  expectInOrder(plain(done), ["Done · 3 of 3 steps done · Ended yesterday, ", "Result", "The €48"]);
  expect(plain(done)).not.toContain("What happens next");
  for (const control of ["objectives__actions", "objectives__step-edit"])
    expect(done.hasElement(control)).toBe(false);
});

test("a step shows what helps now, and says how much more there is", () => {
  const view = scene("many-steps");
  const row = (name: string) => {
    const found = view
      .elements("objectives__step")
      .find((element) => renderToStaticMarkup(element).includes(`${name}<`))!;
    const [shown, folded = ""] = renderToStaticMarkup(found)
      .replaceAll("<!-- -->", "")
      .split("<summary");
    return { shown, folded };
  };
  const ask = row("Ask three movers for an offer");
  expect(ask.shown).toContain('aria-label="Done"');
  // The fact that turned out wrong, although a later one is right.
  expect(ask.shown).toContain("The new house has a lift (corrected since)");
  expect(ask.shown).toContain("Wrote to Van &amp; Friends");
  expect(ask.folded).toContain("3 more details");
  for (const text of ["After: Write the list", "free from 25 March", "Wrote to Harbour Movers"])
    expect(ask.folded).toContain(text);

  const parking = row("Reserve a parking space for the van");
  expect(parking.shown).toContain("After: Choose the movers");
  expect(parking.shown).toContain("The town only takes requests");
  // A single line is not worth folding away.
  const measure = row("Measure the furniture");
  expect(measure.shown).toContain("The wardrobe has to be taken apart");
  expect(measure.folded).toBe("");
});

test("a long page folds away finished steps and facts, and says so", () => {
  const long = plain(scene("many-steps"));
  expect(long).toContain("7 finished steps, 1 based on something corrected since");
  expect(long).toContain("6 facts, 1 corrected since");
  expect(plain(mount())).not.toMatch(/finished step|\d facts/);
});

const inDays = (days: number) => new Date(Date.parse(SHOWN_AT) + days * 86_400_000);
const at = (days: number) => when(inDays(days).toISOString()).split(",")[0];
const weekday = (days: number) => inDays(days).toLocaleDateString([], { weekday: "long" });

test("dates near today are said as such", () => {
  expect([-1, 0, 1].map(at)).toEqual(["yesterday", "today", "tomorrow"]);
  expect([-6, 6].map(at)).toEqual([-6, 6].map(weekday));
  // The same weekday could be meant either way from here on.
  for (const days of [-7, 7]) expect(at(days)).not.toBe(weekday(days));
  expect(when("2027-03-05T11:30:00.000Z")).toContain("2027");
  expect(when(SHOWN_AT)).not.toContain("2026");
  expect(nextCheckText(SHOWN_AT)).toBe("Next check due now");
});

test("intervals are said in words", () => {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  const other = timeZone === "America/New_York" ? "Asia/Tokyo" : "America/New_York";
  const place = other === "Asia/Tokyo" ? "Tokyo" : "New York";
  for (const [every, words] of [
    [{ minutes: 10_080, from: "" }, "Every week"],
    [{ minutes: 1440, from: "" }, "Every day"],
    [{ minutes: 2880, from: "" }, "Every 2 days"],
    [{ minutes: 60, from: "" }, "Every hour"],
    [{ minutes: 90, from: "" }, "Every 90 minutes"],
  ] as const)
    expect(everyText(every)).toBe(words);
  const weekly = everyText({ cron: "0 8 * * 1", timezone: timeZone });
  expect(weekly).toMatch(/08:00.*, only on Monday$/);
  expect(everyText({ cron: "0 8 * * 1", timezone: other })).toBe(`${weekly} (${place} time)`);
});

/** Opens the last step of the lamp for editing. */
async function editStep(update: ObjectivesPanelApi["update"]) {
  const view = mount({ update });
  expect(view.hasElement("objectives__edit")).toBe(false);
  await press(view, "Edit step: Check for the refund");
  const form = () => [...elementTree(view.element("objectives__edit"))];
  return {
    view,
    /** Types the text, chooses the state and saves. */
    async save(text: string, status?: string) {
      view.fire(
        form().find(({ type }) => type === "textarea")!,
        "onChange",
        { target: { value: text } },
      );
      if (status)
        view.fire(
          form().find(({ type }) => type === SelectField)!,
          "onSelect",
          status,
        );
      view.fire("objectives__edit", "onSubmit", { preventDefault() {} });
      await view.settle();
      view.render();
    },
    text: () => form().find(({ type }) => type === "textarea")!.props.value,
  };
}

test("one step at a time opens for editing, and is saved from the revision on the screen", async () => {
  const sent: unknown[] = [];
  const steps = lampReturn.steps.with(2, {
    ...lampReturn.steps[2]!,
    text: "Ask the bank",
    status: "done",
  });
  const { view, save } = await editStep(async (id, request) => {
    sent.push([id, request]);
    return { ok: true, objective: { ...lampReturn, revision: 7, steps } };
  });
  expect(view.elements("objectives__edit")).toHaveLength(1);
  // Another one would drop what was typed here.
  expect(view.hasElement("objectives__step-edit")).toBe(false);
  await save(" Ask the bank ", "done");
  const op = { op: "update", id: "refund", text: "Ask the bank", status: "done" };
  expect(sent).toEqual([["lamp", { expectedRevision: 6, steps: [op] }]]);
  expect(view.hasElement("objectives__edit")).toBe(false);
  expect(view.elements("objectives__step-edit")).toHaveLength(3);
  expect(view.markup()).toContain("Ask the bank");
});

test("a step can be left as it was, or deleted", async () => {
  const sent: unknown[] = [];
  const update: ObjectivesPanelApi["update"] = async (_, request) => {
    sent.push(request.steps);
    return { ok: true, objective: { ...lampReturn, steps: lampReturn.steps.slice(0, 2) } };
  };
  const cancelled = await editStep(update);
  await press(cancelled.view, "Cancel");
  expect(cancelled.view.hasElement("objectives__edit")).toBe(false);
  const same = await editStep(update);
  await same.save("Check for the refund");
  expect(same.view.hasElement("objectives__edit")).toBe(false);
  expect(sent).toEqual([]);

  const { view } = await editStep(update);
  await press(view, "Delete step");
  expect(sent).toEqual([[{ op: "remove", id: "refund" }]]);
  expect(view.elements("objectives__step")).toHaveLength(2);
});

test("what was typed in a step is kept when it could not be saved", async () => {
  const current = { ...lampReturn, revision: 9, title: "Return the green lamp" };
  const { view, save, text } = await editStep(async () => ({
    ok: false,
    reason: "conflict",
    current,
  }));
  await save("Ask the bank");
  expect(view.markup()).toContain("Return the green lamp");
  expect(view.markup()).toContain("This was changed in the meantime.");
  expect(text()).toBe("Ask the bank");
});

test("a change that came too late shows the current state and says so", async () => {
  const current: Objective = { ...lampReturn, revision: 9, title: "Return the green lamp" };
  const view = mount({ pause: async () => ({ ok: false, reason: "conflict", current }) });
  await press(view, "Pause");
  const html = view.markup();
  expect(html).toContain("Return the green lamp");
  expect(html).toContain("This was changed in the meantime.");
});

test("a refusal and a failure are both shown", async () => {
  const refusal: ObjectiveResult = { ok: false, reason: "invalid", message: "The step stays" };
  const view = mount({ pause: async () => refusal });
  await press(view, "Pause");
  expect(view.markup()).toContain("The step stays");

  const offline = mount({ pause: () => Promise.reject(new Error("Offline")) });
  await press(offline, "Pause");
  expect(offline.markup()).toContain("Offline");
});

test("paused work and work without its first message only offer to go on", async () => {
  const requests: unknown[] = [];
  const update: ObjectivesPanelApi["update"] = async (_, request) => {
    requests.push(request);
    return { ok: true, objective: lampReturn };
  };
  for (const objective of [
    { ...lampReturn, isPaused: true as const },
    objectiveScenes.removed.objective,
  ]) {
    const view = mount({ update }, { initialDetail: { objective, origin: null } });
    expect(view.markup()).not.toContain("> Pause");
    await press(view, "Go on");
  }
  const go = { expectedRevision: 6, next: { kind: "wake" } };
  expect(requests).toEqual([go, go]);
});

test("ending asks for the result, and a finished objective cannot be changed", async () => {
  const requests: unknown[] = [];
  const ended: Objective = {
    ...lampReturn,
    state: "done",
    waitingFor: undefined,
    nextWakeAt: undefined,
    result: { ...lampReturn.latest!, text: "The money is back" },
  };
  const view = mount({
    end: async (_, request) => {
      requests.push(request);
      return { ok: true, objective: ended };
    },
  });
  await press(view, " End");
  const form = () => [...elementTree(view.element("objectives__edit"))];
  view.fire(
    form().find(({ type }) => type === "textarea")!,
    "onChange",
    {
      target: { value: " The money is back " },
    },
  );
  view.fire("objectives__edit", "onSubmit", { preventDefault() {} });
  await view.settle();
  view.render();
  expect(requests).toEqual([
    { expectedRevision: 6, state: "done", result: { text: "The money is back" } },
  ]);
  expect(view.markup()).toContain("The money is back");
  expect(view.hasElement("objectives__actions")).toBe(false);
  expect(view.hasElement("objectives__step-edit")).toBe(false);
});

test("an answer for a page that was left does not replace the new one", async () => {
  const slow = Promise.withResolvers<ObjectiveResult>();
  const view = mount({ pause: () => slow.promise });
  await press(view, "Pause");
  await press(view, "All objectives");
  slow.resolve({ ok: true, objective: lampReturn });
  await view.settle();
  view.render();
  expect(view.hasElement("objectives__detail")).toBe(false);
  expect(view.elements("objectives__row")).toHaveLength(objectiveList.length);
});

test("the view follows the shared palette", async () => {
  const css = await Bun.file(new URL("./objectives-panel.css", import.meta.url)).text();
  expect(css).toContain("var(--t3-foreground)");
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/);
});

test("the agreement stays visible after withdrawal without suggesting it is live", () => {
  const grant: ObjectiveGrant = {
    what: "Arrange dinner",
    actions: ["message", "book"],
    contacts: [
      { name: "Ana", destination: { kind: "whatsapp", chatId: "ana-1" } },
      { role: "a nearby restaurant" },
    ],
    sharing: "Only the first name",
    condition: "Only if Ana can come",
    spend: { currency: "EUR", max: 60 },
  };
  const display = (past: boolean) =>
    plain(
      mount(
        {},
        {
          initialDetail: {
            ...lampDetail,
            objective: {
              ...lampDetail.objective,
              limits: [
                {
                  ...lampDetail.objective.plan,
                  id: "dinner",
                  text: grant.what,
                  ...(past ? { previousGrant: grant } : { grant }),
                },
              ],
            },
          },
        },
      ),
    );
  const current = display(false);
  for (const term of [
    "Arrange dinner",
    "Ana · ana-1",
    "a nearby restaurant",
    "Only the first name",
    "Only if Ana can come",
    "60",
    "Pause",
  ])
    expect(current).toContain(term);
  expect(current).not.toContain("Past agreement");
  expect(display(true)).toContain("Past agreement");
  expect(display(true)).toContain("Only if Ana can come");
});
