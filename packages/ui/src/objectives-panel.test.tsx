import { expect, test } from "bun:test";
import type { Objective, ObjectiveResult } from "@overseer/protocol";
import { elementTree, mountComponent } from "./component-fixture.ts";
import {
  lampDetail,
  lampReturn,
  objectiveList,
  objectivesApi,
} from "./objectives-panel-fixture.tsx";
import { ObjectivesPanel, type ObjectivesPanelApi } from "./objectives-panel.tsx";
import { PlanItems } from "./plan-items.tsx";
import { SelectField } from "./select-field.tsx";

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

/** Presses the button with this text and waits for the answer. */
async function press(view: View, text: string) {
  const button = [...elementTree(view.element("objectives"))].find(
    ({ type, props }) => type === "button" && JSON.stringify(props.children).includes(text),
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
  const html = view.markup();
  const [open, finished] = html.split("Finished");
  for (const text of ["harbour concert", "The shop confirms", "Waiting for you", "Paused"])
    expect(open).toContain(text);
  expect(finished).toContain("Buy a gift for Jonas");
  expect(finished).toContain("Ended");
  expect(finished).toContain("rests on something that was corrected");
});

test("one objective shows its origin, limits, steps with their reasons, and evidence", () => {
  const html = mount().markup();
  for (const text of [
    "Send that lamp back for me",
    "said",
    "Up to €10 for postage",
    "After: Ask the shop for a return label",
    "The shop takes returns until 10 March (corrected since)",
    "Corrected: The shop takes returns until 14 March",
    "Mail: Lamp shop",
    "Removed with its source",
  ])
    expect(html.replaceAll("<!-- -->", "")).toContain(text);
});

test("the owner changes a step from the revision that is on the screen", async () => {
  const sent: unknown[] = [];
  const steps = lampReturn.steps.with(2, { ...lampReturn.steps[2]!, status: "done" });
  const view = mount({
    update: async (id, request) => {
      sent.push([id, request]);
      return { ok: true, objective: { ...lampReturn, revision: 7, steps } };
    },
  });
  const { props } = view.elements("plan-checklist__item")[2]!;
  const checkbox = [...elementTree(props.children)].find((node) => node.props.type === "checkbox")!;
  view.fire(checkbox, "onChange");
  await view.settle();
  view.render();
  const op = { op: "update", id: "refund", status: "done" };
  expect(sent).toEqual([["lamp", { expectedRevision: 6, steps: [op] }]]);
  expect(view.elements("plan-checklist__item")[2]!.props["data-status"]).toBe("done");
});

test("a change that came too late shows the current state and says so", async () => {
  const current: Objective = { ...lampReturn, revision: 9, title: "Return the green lamp" };
  const view = mount({ pause: async () => ({ ok: false, reason: "conflict", current }) });
  await press(view, "Pause");
  const html = view.markup();
  expect(html).toContain("Return the green lamp");
  expect(html).toContain("Updated elsewhere — refreshed to rev 9");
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
    { ...lampReturn, isUnconfirmed: true as const },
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
  const form = () => [...elementTree(view.element("objectives__end"))];
  view.fire(
    form().find(({ type }) => type === "textarea")!,
    "onChange",
    {
      target: { value: " The money is back " },
    },
  );
  view.fire("objectives__end", "onSubmit", { preventDefault() {} });
  await view.settle();
  view.render();
  expect(requests).toEqual([
    { expectedRevision: 6, state: "done", result: { text: "The money is back" } },
  ]);
  expect(view.markup()).toContain("The money is back");
  expect(view.hasElement("objectives__actions")).toBe(false);
  const texts = view.elements("plan-checklist__text");
  expect(texts.map(({ props }) => props.disabled)).toEqual([true, true, true]);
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

test("what was typed in a step is dropped once the steps change, and kept while they do not", () => {
  const items = lampReturn.steps;
  const props = { items, busy: false, onPatch: () => {} };
  const view = mountComponent(PlanItems, props, { effects: true });
  const typed = () => view.elements("plan-checklist__text")[0]!.props.value;
  view.fire(view.elements("plan-checklist__text")[0]!, "onChange", { target: { value: "Ask" } });
  expect(typed()).toBe("Ask");
  view.setProps({ busy: true });
  expect(typed()).toBe("Ask");
  view.setProps({ items: [...items] });
  view.render();
  expect(typed()).toBe("Ask the shop for a return label");
});

test("the view follows the shared palette", async () => {
  const css = await Bun.file(new URL("./objectives-panel.css", import.meta.url)).text();
  expect(css).toContain("var(--t3-foreground)");
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/);
});
