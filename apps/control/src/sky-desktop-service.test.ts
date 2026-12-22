import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { type SkyDesktop } from "./sky-desktop.ts";
import {
  type Action,
  type Answer,
  type Json,
  attempt,
  box,
  click,
  completed,
  copies,
  desktop,
  driver,
  editor,
  element,
  expectAction,
  inspect,
  invoke,
  nativeDriver,
  observe,
  replaceDesktop,
  screens,
  selectRange,
  service,
  stale,
  useSkyDesktop,
  verifiedReceipt,
  withCause,
} from "./sky-desktop-fixture.ts";

useSkyDesktop();

/** A window with a form, a clock in its footer and a list whose rows look alike. */
const form = () => [
  element(0, "window", "Draft", box(0, 0, 200, 100)),
  element(1, "group", "Form", { parent_index: 0, ...box(0, 0, 100, 40) }),
  element(2, "button", "Send", {
    parent_index: 1,
    semantic_actions: ["click", "activate"],
    ...box(5, 5, 40, 10),
  }),
  element(3, "text", "Subject", {
    parent_index: 1,
    value: "Hello",
    semantic_actions: ["set_value"],
    ...box(20, 5, 80, 10),
  }),
  element(4, "group", "Footer", { parent_index: 0, ...box(80, 0, 200, 20) }),
  element(5, "text", "Clock", { parent_index: 4, value: "10:00", ...box(82, 5, 40, 10) }),
  element(6, "button", "Share", {
    parent_index: 0,
    semantic_actions: ["click"],
    ...box(60, 5, 40, 10),
  }),
  element(7, "text", "Ann", { parent_index: 0, ...box(60, 60, 40, 10) }),
  element(8, "list", "Files", { parent_index: 0, ...box(0, 110, 90, 60) }),
  element(9, "list_item", "One", { parent_index: 8, ...box(2, 110, 90, 10) }),
  element(10, "button", "Remove", {
    parent_index: 9,
    semantic_actions: ["click"],
    ...box(2, 150, 40, 10),
  }),
];
const named = (name: string) => service.elements.find((item) => item.name === name)!;
const insert = (at: number, ...added: Json[]) => {
  const moved = (index: number) => (index >= at ? index + added.length : index);
  for (const item of service.elements) {
    item.element_index = moved(item.element_index);
    if (item.parent_index != null) item.parent_index = moved(item.parent_index);
  }
  service.elements.splice(at, 0, ...added);
  added.forEach((item, index) => (item.element_index = at + index));
};

/** Everything in the window that has nothing to do with the control. */
const unrelated = () => {
  service.screen = screens[1];
  named("Clock").value = "10:01";
  insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(72, 150, 10, 6) }));
};

describe("stale observations", () => {
  test("only the newest observation acts, once", async () => {
    const old = await observe();
    const { id } = await observe();
    expect(desktop.isLatest(old.id)).toBe(false);
    expect(await click(old.id)).toMatchObject({ kind: "refused", code: "StaleObservation" });
    // Parallel calls from one model turn are ordered, so the second finds its observation spent.
    const [first, second] = await Promise.all([click(id), click(id)]);
    expectAction(first);
    expect(second).toMatchObject({ kind: "refused", code: "StaleObservation" });
    expect(service.actions()).toHaveLength(1);
  });

  for (const [name, args] of [
    ["desktop_click", { x: 1, y: 1 }],
    ["desktop_set_value", { element: 1, value: "x" }],
    ["desktop_element", { element: 0, operation: "activate" }],
  ] as const)
    test(`${name} survives another client's capture of an identical screen`, async () => {
      const acted: Action[] = [];
      service.act = (action) => void acted.push(action);
      const { id } = await observe();
      service.newest = "someone-else";
      expect(await invoke(name, { observation: id, ...args })).toMatchObject({ completed: true });
      expect(acted).toHaveLength(1);
      expect(readdirSync(copies)).toEqual([]);
    });

  test("returns a fresh observation instead of acting on a changed screen", async () => {
    const { id } = await observe();
    service.newest = "someone-else";
    service.elements[0]!.name = "Delete";
    const result = await invoke("desktop_click", { observation: id, element: 0 });
    if (result.kind !== "refused") throw new Error(JSON.stringify(result));
    expect(result.code).toBe("SnapshotStale");
    expect(result.observation!.elements[0]!.label).toBe("Delete");
    expect(desktop.isLatest(result.observation!.id)).toBe(true);
    // The first attempt was refused natively. Nothing followed it.
    expect(service.actions()).toHaveLength(1);
  });

  test.each(["same", "changed", "description", "actions"])(
    "after speech the last target is checked again even when its native snapshot is still current (%s)",
    async (scene) => {
      if (scene === "description")
        Object.assign(service.elements[0]!, { name: null, description: "Send" });
      const { id } = await observe();
      const last = service.newest;
      if (scene === "changed") service.elements[0]!.name = "Delete";
      if (scene === "description") Object.assign(service.elements[0]!, { description: "Delete" });
      if (scene === "actions") service.elements[0]!.semantic_actions = [];
      const result = await desktop.invoke(
        "desktop_click",
        { observation: id, element: 0 },
        {
          signal: new AbortController().signal,
          isCurrent: () => true,
          input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 1 },
        },
      );
      if (scene !== "same") {
        expect(service.actions()).toHaveLength(0);
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        if (result.kind !== "refused") throw new Error("Missing observation");
        expect(result.observation!.elements[0]!.label).toBe(
          scene === "actions" ? "Send" : "Delete",
        );
        expect(desktop.isLatest(result.observation!.id)).toBe(true);
      } else {
        expect(service.actions()).toHaveLength(1);
        const sent = service.requests.find((r) => r.type === "mac_action")!;
        expect(sent.snapshot_id).toBeString();
        expect(sent.snapshot_id).not.toBe(last);
        expect(result).toMatchObject({ kind: "action", completed: true });
      }
      expect(readdirSync(copies)).toEqual([]);
    },
  );

  describe("an input aimed at a control", () => {
    const speaking = { ready: async () => true, dispatchable: () => true, speechEpoch: () => 1 };
    const sendAfter = async (change: () => void, name: string, args: object, spoke = false) => {
      const { id } = await observe();
      change();
      if (!spoke) service.newest = "someone-else";
      const result = await desktop.invoke(
        name,
        { observation: id, ...args },
        { isCurrent: () => true, ...(spoke && { input: speaking }) },
      );
      return { id, result };
    };
    const delivered = () =>
      service.requests.filter(
        ({ type, snapshot_id, request }) =>
          (type === "mac_action" || type === "execute_action") &&
          (snapshot_id ?? request.snapshot_id) === accepted,
      );
    let accepted = "";

    beforeEach(() => {
      service.capabilities = ["appshot_capture.v1", "mac.press", "mac.perform_action"];
      service.elements = form();
      service.act = () => void (accepted = service.newest);
      accepted = "";
    });

    test.each([
      ["a press", "desktop_element", { element: 2, operation: "activate" }, 3],
      ["a value", "desktop_set_value", { element: 3, value: "Bye" }, 4],
      ["a click", "desktop_click", { element: 2 }, undefined],
      ["a scroll", "desktop_scroll", { element: 8, direction: "down", notches: 1 }, undefined],
    ] as const)(
      "%s goes through once when only other things changed",
      async (_, name, args, index) => {
        for (const spoke of [false, true]) {
          service.elements = form();
          service.screen = screens[0];
          service.requests.length = 0;
          const { result } = await sendAfter(unrelated, name, args, spoke);
          expect(result).toMatchObject({ kind: "action", completed: true });
          const [sent, another] = delivered();
          expect(another).toBeUndefined();
          if (index !== undefined) expect(sent!.operation.element_index).toBe(index);
          else expect(sent!.operation).toMatchObject({ x: expect.any(Number) });
          desktop.dispose();
          replaceDesktop(driver(nativeDriver()));
        }
        expect(readdirSync(copies)).toEqual([]);
      },
    );

    test.each([
      ["desktop_element", { element: 2, operation: "activate" }],
      ["desktop_set_value", { element: 3, value: "Bye" }],
    ] as const)(
      "%s reaches its own control when the window moves and then goes back",
      async (name, args) => {
        for (const first of ["capture", "speech"]) {
          service.elements = form();
          service.screen = screens[0];
          service.requests.length = 0;
          const { id } = await observe();
          if (first === "capture") service.newest = "someone-else";
          unrelated();
          let epoch = first === "speech" ? 1 : 0;
          let grants = 0;
          const result = await desktop.invoke(
            name,
            { observation: id, ...args },
            {
              isCurrent: () => true,
              input: {
                dispatchable: () => true,
                speechEpoch: () => epoch,
                // The first check finds the numbering moved. Then the caller speaks, and it is back.
                async ready() {
                  if (++grants === 2) {
                    service.elements = form();
                    service.screen = screens[0];
                    epoch++;
                  }
                  return true;
                },
              },
            },
          );
          expect(result).toMatchObject({ kind: "action", completed: true });
          expect(delivered().map(({ operation }) => operation.element_index)).toEqual([
            args.element,
          ]);
          desktop.dispose();
          replaceDesktop(driver(nativeDriver()));
        }
      },
    );

    test.each<[string, () => void]>([
      ["moved", () => void (named("Send").bounds.x += 1)],
      ["renamed", () => void (named("Send").name = "Delete")],
      ["described differently", () => void (named("Send").description = "Delete")],
      ["disabled", () => void (named("Send").state_flags = ["ax"])],
      ["hidden", () => void named("Send").state_flags.push("offscreen")],
      ["focused", () => void named("Send").state_flags.push("focused")],
      ["given another value", () => void (named("Send").value = "2")],
      ["given other actions", () => void (named("Send").semantic_actions = ["click"])],
      ["moved to another parent", () => void (named("Send").parent_index = 4)],
      ["placed in a renamed parent", () => void (named("Form").name = "Danger")],
      [
        "duplicated in place",
        () =>
          insert(3, { ...structuredClone(named("Send")), backend_ref: "ax:pid=42;gen=1;idx=99" }),
      ],
      [
        "duplicated elsewhere",
        () => insert(3, { ...structuredClone(named("Send")), ...box(60, 150, 40, 10) }),
      ],
      [
        "covered",
        () => insert(11, element(11, "image", "Veil", { parent_index: 0, ...box(0, 0, 60, 20) })),
      ],
      [
        "behind a new dialog",
        () => insert(11, element(11, "dialog", "Sure?", { parent_index: 0, ...box(50, 0, 60, 9) })),
      ],
      [
        "behind a new menu",
        () => insert(11, element(11, "menu", "Edit", { parent_index: 0, ...box(50, 0, 60, 9) })),
      ],
      ["in a window with a new title", () => void (service.windows[0]!.title = "Other")],
      ["in a resized window", () => void (service.bounds = { ...service.bounds, width: 101 })],
      ["next to a changed field", () => void (named("Subject").value = "Goodbye")],
      ["below a new selection", () => void named("One").state_flags.push("selected")],
      ["in a tree that is no longer complete", () => void (service.complete = false)],
      ["gone", () => void service.elements.splice(2)],
    ])("sends nothing to a control that is %s", async (_, change) => {
      const both = () => {
        service.screen = screens[1];
        change();
      };
      for (const spoke of [false, true]) {
        service.elements = form();
        service.screen = screens[0];
        service.windows[0]!.title = "Draft";
        service.complete = true;
        service.bounds = { ...service.bounds, width: 100 };
        const { id, result } = await sendAfter(
          both,
          "desktop_element",
          { element: 2, operation: "activate" },
          spoke,
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        if (result.kind !== "refused") throw new Error("Not refused");
        expect(desktop.isLatest(id)).toBe(false);
        expect(desktop.isLatest(result.observation!.id)).toBe(true);
      }
      expect(delivered()).toHaveLength(0);
    });

    test.each([0, 8])(
      "the only button of a row is not pressed once the row holds something else (parent %p)",
      async (parent_index) => {
        insert(10, element(10, "cell", "", { parent_index: 9, ...box(2, 110, 40, 10) }));
        insert(11, element(11, "text", "Ann", { parent_index: 10, ...box(2, 110, 40, 10) }));
        insert(12, element(12, "cell", "", { parent_index: 9, ...box(2, 150, 40, 10) }));
        Object.assign(service.elements[9]!, { name: null, parent_index });
        service.elements[13]!.parent_index = 12;
        const { result } = await sendAfter(
          () => void (service.elements[11]!.name = "Bob"),
          "desktop_element",
          { element: 13, operation: "activate" },
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        expect(delivered()).toHaveLength(0);
      },
    );

    test("a control directly in the window depends on what is on its line", async () => {
      const share = { element: 6, operation: "activate" };
      const moved = await sendAfter(
        () => void (named("Ann").name = "Bob"),
        "desktop_element",
        share,
      );
      expect(moved.result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(delivered()).toHaveLength(0);
      const same = await sendAfter(unrelated, "desktop_element", share);
      expect(same.result).toMatchObject({ kind: "action", completed: true });
      expect(delivered()).toHaveLength(1);
    });

    test.each([
      ["one that looks like another", "Remove"],
      ["one without a label", ""],
    ])("%s is pressed only while every control is the same", async (_, name) => {
      const twins = () => {
        service.elements = form();
        Object.assign(service.elements[2]!, { name });
      };
      const press = { element: 2, operation: "activate" };
      twins();
      const caret = await sendAfter(
        () => void (service.screen = screens[1]),
        "desktop_element",
        press,
      );
      expect(caret.result).toMatchObject({ kind: "action", completed: true });
      twins();
      service.screen = screens[0];
      expect((await sendAfter(unrelated, "desktop_element", press)).result).toMatchObject({
        kind: "refused",
      });
      expect(delivered()).toHaveLength(1);
    });

    test.each([
      ["desktop_click", { x: 10, y: 8 }],
      ["desktop_move", { x: 10, y: 8 }],
      ["desktop_drag", { from_x: 1, from_y: 1, to_x: 20, to_y: 20 }],
      [
        "desktop_draw",
        {
          points: [
            { x: 1, y: 1 },
            { x: 20, y: 20 },
          ],
        },
      ],
      ["desktop_press_key", { key: "Return" }],
      ["desktop_type_text", { text: "hi" }],
    ] as const)("%s without a control still needs the identical screen", async (name, args) => {
      for (const spoke of [false, true]) {
        service.screen = screens[0];
        const { result } = await sendAfter(
          () => void (service.screen = screens[1]),
          name,
          args,
          spoke,
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      }
      expect(delivered()).toHaveLength(0);
    });

    test("nothing follows a partial delivery on another screen", async () => {
      const { id } = await observe();
      let notches = 0;
      service.act = () => {
        if (++notches === 2) {
          service.screen = screens[1];
          return stale;
        }
      };
      const args = { observation: id, element: 8, direction: "down", notches: 3 };
      expect(await invoke("desktop_scroll", args)).toMatchObject({
        kind: "action",
        completed: false,
        effect: "unknown",
      });
      expect(service.actions()).toHaveLength(2);
    });

    test("an uncertain press after the recheck is not sent again", async () => {
      service.act = () => "hang_up";
      const press = { element: 2, operation: "activate" };
      const { result } = await sendAfter(unrelated, "desktop_element", press);
      expect(result).toMatchObject({ kind: "action", completed: false, effect: "unknown" });
      const sent = service.actions().length;
      const { id } = await observe();
      expect(
        await invoke("desktop_element", { observation: id, element: 3, operation: "activate" }),
      ).toMatchObject({ code: "ButtonDeliveryUncertain" });
      expect(service.actions()).toHaveLength(sent);
    });

    test("the readback follows the control to its new number", async () => {
      service.elements.push(
        element(11, "checkbox", "Urgent", {
          parent_index: 4,
          state_flags: ["ax", "enabled", "toggle_off"],
          semantic_actions: ["click", "toggle"],
          ...box(82, 60, 40, 10),
        }),
      );
      service.act = () => void (named("Urgent").state_flags = ["ax", "enabled", "toggle_on"]);
      const { result } = await sendAfter(
        () => {
          service.screen = screens[1];
          insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(72, 150, 10, 6) }));
        },
        "desktop_element",
        { element: 11, operation: "toggle" },
      );
      expect(result).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: "toggle_on" },
      });
    });

    test("a refusal after the recheck comes with the numbers that now hold", async () => {
      const { id, result } = await sendAfter(
        () => {
          unrelated();
          service.act = () => refusal("ActionUnsupportedForEnvironment", "Private");
        },
        "desktop_element",
        { element: 2, operation: "activate" },
      );
      if (result.kind !== "refused") throw new Error(JSON.stringify(result));
      expect(result.code).toBe("ActionUnsupportedForEnvironment");
      expect(desktop.isLatest(id)).toBe(false);
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(result.observation!.elements.find(({ label }) => label === "Send")!.id).toBe(3);
      expect(readdirSync(copies)).toEqual([]);
    });
  });

  test("gives up when captures keep replacing the snapshot", async () => {
    const { id } = await observe();
    service.newest = "someone-else";
    service.act = () => stale;
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      kind: "refused",
      code: "StaleObservation",
    });
    expect(service.actions()).toHaveLength(2);
  });
});

const refusal = (code: string, message: string) => ({ type: "error", code, message });
/** A successful native input whose outcome carries one diagnostic. */
const report = (code: string) => () => {
  const { context, snapshot_id } = service.requests.at(-1)!;
  return {
    type: "mac_action",
    session_id: context.session_id,
    turn_id: context.turn_id,
    snapshot_id,
    outcome: { ...completed, diagnostics: [{ code, message: "Private" }] },
  };
};
const accessibilityRequests = () =>
  service.requests.filter(({ type }) => type === "execute_action");

describe("sky-cua 0.12.14", () => {
  beforeEach(() => {
    service.capabilities = ["appshot_capture.v1", "mac.press", "mac.perform_action"];
  });

  test("a retired snapshot is refused before a value write, never left uncertain", async () => {
    service.act = () => refusal("SnapshotStale", "obtain the latest macOS AppShot");
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 1, value: "x" }),
    ).toMatchObject({ kind: "refused", code: "StaleObservation" });
    expect(service.actions()).toHaveLength(2);
  });

  test("a value write that lost its element stays uncertain", async () => {
    service.act = () =>
      refusal("SnapshotStale", "macOS Accessibility AXValue failed: invalid element");
    expect(await attempt("desktop_set_value", { element: 1, value: "x" })).toMatchObject({
      completed: false,
      effect: "unknown",
    });
    expect(service.actions()).toHaveLength(1);
  });

  test.each([
    [{ operation: "activate" }, ["click", "activate"], { kind: "press" }],
    [{ operation: "toggle" }, ["click", "toggle"], { kind: "press" }],
    [{ operation: "perform", action: "AXPress" }, ["click"], { kind: "press" }],
    [{ operation: "show_menu" }, ["showmenu"], { kind: "perform_action", action: "show_menu" }],
    [
      { operation: "perform", action: "increment" },
      ["increment"],
      { kind: "perform_action", action: "increment" },
    ],
  ])("acts on the exact observed control for %j", async (args, semantic_actions, operation) => {
    service.elements[0]!.semantic_actions = semantic_actions;
    await attempt("desktop_element", { element: 0, ...args });
    expect(service.actions()).toEqual([{ element_index: 0, ...operation }]);
    expect(accessibilityRequests()).toHaveLength(0);
  });

  test.each([
    ["an older service", {}, ["appshot_capture.v1"]],
    ["a control out of view", { state_flags: ["ax", "enabled", "offscreen"] }, undefined],
    ["a control that is not reported enabled", { state_flags: ["ax"] }, undefined],
    ["a press the observation did not offer", { semantic_actions: ["activate"] }, undefined],
  ])("keeps the earlier Accessibility route for %s", async (_, change, capabilities) => {
    if (capabilities) service.capabilities = capabilities;
    Object.assign(service.elements[0]!, change);
    await attempt("desktop_element", { element: 0, operation: "activate" });
    expect(service.actions()).toHaveLength(0);
    expect(accessibilityRequests()).toHaveLength(1);
  });

  test("a refused press never takes another route", async () => {
    service.act = () => refusal("ActionUnsupportedForEnvironment", "Private");
    const { id } = await observe();
    expect(
      await invoke("desktop_element", { observation: id, element: 0, operation: "activate" }),
    ).toMatchObject({ kind: "refused" });
    expect(service.actions()).toHaveLength(1);
    expect(accessibilityRequests()).toHaveLength(0);
  });

  test("stopping withdraws a press that the service has not finished", async () => {
    const stop = new AbortController();
    const withdrawn = Promise.withResolvers<void>();
    service.act = async (_, peer) => {
      peer.once("close", () => withdrawn.resolve());
      stop.abort();
      await withdrawn.promise;
      return "hang_up";
    };
    const { id } = await observe();
    const args = { observation: id, element: 0, operation: "activate" };
    expect(await invoke("desktop_element", args, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    await withdrawn.promise;
  });

  test.each([
    [
      "ActionRequiresPhysicalInput",
      "the pointer would miss macOS window 7 at (1, 2), so physical input was not sent; Private",
      "covers that point",
    ],
    [
      "ActionRequiresPhysicalInput",
      "a macOS dialog blocks the requested control; observe and target the dialog",
      "dialog blocks",
    ],
    [
      "ActionRequiresPhysicalInput",
      "macOS window 7 could not be brought to the front within 900 ms, Private",
      "desktop_activate_window",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "background gestures require points inside one visible Chromium document",
      "covered page",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "Cannot verify that the keyboard recipient is unprotected.",
      "another input method",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "Secure input is active or a keyboard modifier is already held.",
      "modifier key",
    ],
  ])("%s explains its cause without the service's text: %s", async (code, message, advice) => {
    service.act = () => refusal(code, message);
    const { id } = await observe();
    const result = await click(id);
    expect(result).toMatchObject({
      kind: "refused",
      code,
      reason: expect.stringContaining(advice),
    });
    expect(JSON.stringify(result)).not.toContain("Private");
    expect(JSON.stringify(result)).not.toContain(message);
    expect(desktop.isLatest(id)).toBe(true);
  });

  test("a dialog on a window that isn't in front says to activate that window", async () => {
    service.act = () =>
      refusal(
        "ActionRequiresPhysicalInput",
        "a macOS dialog blocks the requested control; observe and target the dialog",
      );
    const { id } = await observe({ app: "Paint" });
    const behind = await withCause("desktop_press_key", { observation: id, key: "Meta+Shift+G" });
    expect(behind).toMatchObject({
      causes: ["dialog"],
      result: {
        kind: "refused",
        reason: expect.stringMatching(/separate dialog window.*desktop_activate_window/u),
        activate: { pid: 43, window_id: 8 },
      },
    });

    service.windows[1]!.focused = true;
    service.windows[0]!.focused = false;
    const front = await observe({ app: "Paint" });
    const told = await withCause("desktop_press_key", {
      observation: front.id,
      key: "Meta+Shift+G",
    });
    expect(told).toMatchObject({
      causes: ["dialog"],
      result: { kind: "refused", reason: expect.stringContaining("dialog blocks") },
    });
    expect(told.result).not.toHaveProperty("activate");
  });

  test("a window that lost the front is named so it can be activated", async () => {
    service.act = () =>
      refusal("ActionUnsupportedForEnvironment", "macOS window 7 lost focus before physical input");
    const { id } = await observe({ app: "Paint" });
    expect(await invoke("desktop_press_key", { observation: id, key: "Meta+S" })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("desktop_activate_window"),
      activate: { pid: 43, window_id: 8 },
    });
  });

  describe("the host-only refusal cause", () => {
    test.each([
      ["covered", "the pointer would miss macOS window 7 at (1, 2)"],
      ["path", "the macOS gesture path is obstructed by"],
      ["dialog", "a macOS dialog blocks the requested control"],
      ["front", "macOS window 7 lost focus before physical input"],
      ["page", "background gestures require points inside one visible Chromium document"],
      ["element", "macOS Accessibility press was unavailable for the selected element"],
      ["protected", "Cannot verify that the keyboard recipient is unprotected."],
      ["modifier", "Secure input is active or a keyboard modifier is already held."],
      ["shortcut", "Cannot establish a unique enabled macOS text shortcut."],
      ["selection", "editor selection changed"],
      ["focus", "window lost keyboard focus"],
      ["range", "Select whole composed characters within the observed text"],
      ["occupied", "another element now occupies the observed point"],
    ])("is the fixed word %s, and the result stays the same", async (cause, message) => {
      service.act = () => refusal("ActionUnsupportedForEnvironment", `${message} Private title`);
      const args = { observation: (await observe()).id, text: "hi" };
      const plain = await invoke("desktop_type_text", args);
      const told = await withCause("desktop_type_text", args);
      expect(told.causes).toEqual([cause]);
      expect(told.result).toEqual(plain);
      expect(told.result).not.toHaveProperty("cause");
      expect(JSON.stringify(told)).not.toContain("Private");
    });

    test("is not invented for an unknown service text or a host refusal", async () => {
      service.act = () => refusal("ActionUnsupportedForEnvironment", "Private protected focus");
      const args = { observation: (await observe()).id, text: "hi" };
      expect(await withCause("desktop_type_text", args)).toMatchObject({
        causes: [],
        result: { kind: "refused" },
      });
      expect(await withCause("desktop_type_text", { ...args, observation: "old" })).toMatchObject({
        causes: [],
        result: { code: "StaleObservation" },
      });
    });

    test("survives a recapture that shows another screen", async () => {
      const { id } = await observe();
      service.act = () => {
        service.elements[1]!.name = "Something else";
        return refusal("SnapshotStale", "the macOS gesture path is obstructed by Private");
      };
      const drag = { observation: id, from_x: 1, from_y: 1, to_x: 20, to_y: 20 };
      expect(await withCause("desktop_drag", drag)).toMatchObject({
        causes: ["path"],
        result: { kind: "refused", code: "SnapshotStale" },
      });
    });

    test("covers a refused app launch", async () => {
      service.act = () =>
        refusal(
          "ActionUnsupportedForEnvironment",
          "macOS window 7 could not be brought to the front; Private",
        );
      const told = await withCause("desktop_launch_app", { bundle_id: "com.example.Clock" });
      expect(told).toMatchObject({ causes: ["front"], result: { kind: "refused" } });
      expect(JSON.stringify(told)).not.toContain("Private");
    });

    test("is left out once any input was delivered", async () => {
      let presses = 0;
      service.act = () =>
        ++presses > 1
          ? refusal(
              "ActionUnsupportedForEnvironment",
              "Cannot verify that the keyboard recipient is unprotected.",
            )
          : undefined;
      const args = { observation: (await observe()).id, key: "Tab", times: 2 };
      expect(await withCause("desktop_press_key", args)).toMatchObject({
        causes: [],
        result: { kind: "action", completed: false },
      });
    });

    test("is left out when Stop cancels the step", async () => {
      const stop = new AbortController();
      const withdrawn = Promise.withResolvers<void>();
      service.act = async (_, peer) => {
        peer.once("close", () => withdrawn.resolve());
        stop.abort();
        await withdrawn.promise;
        return "hang_up";
      };
      const args = { observation: (await observe()).id, text: "hi" };
      expect(await withCause("desktop_type_text", args, stop.signal)).toEqual({
        causes: [],
        result: { kind: "cancelled", dispatched: true },
      });
      await withdrawn.promise;
    });
  });

  test.each([
    ["keyboard recipient changed during validation", "keyboard focus"],
    ["shortcut recipient or selection changed", "single insertion point"],
    ["another element now occupies the observed point", "at that point"],
  ])("input whose recipient changed is not sent again: %s", async (message, advice) => {
    service.act = () => refusal("SnapshotStale", message);
    const { id } = await observe();
    expect(await invoke("desktop_type_text", { observation: id, text: "hi" })).toMatchObject({
      kind: "refused",
      code: "StaleObservation",
      reason: expect.stringContaining(advice),
    });
    expect(service.actions()).toHaveLength(1);
    expect(desktop.isLatest(id)).toBe(false);
  });

  test("typing is not sent again once the text selection moved on an identical image", async () => {
    const text = { content: "Hello", caret_offset: 5, selections: [] };
    service.elements[1]!.text = text;
    const { id } = await observe();
    service.newest = "someone-else";
    service.elements[1]!.text = { ...text, selections: [{ start_offset: 0, end_offset: 5 }] };
    expect(await invoke("desktop_type_text", { observation: id, text: "x" })).toMatchObject({
      kind: "refused",
      code: "SnapshotStale",
    });
    expect(service.actions()).toHaveLength(1);
  });

  test("an obstructed drag counts as a refused gesture instead of an old observation", async () => {
    service.act = () =>
      refusal(
        "SnapshotStale",
        "the macOS gesture path is obstructed or its target changed, observe again",
      );
    const { id } = await observe();
    const drag = { observation: id, from_x: 1, from_y: 1, to_x: 9, to_y: 9 };
    const first = await invoke("desktop_drag", drag);
    expect(first).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: expect.stringContaining("in the way"),
    });
    expect(first).not.toHaveProperty("repeatedGesture");
    expect(service.actions()).toHaveLength(2);
    expect(desktop.isLatest(id)).toBe(true);
    expect(await invoke("desktop_drag", { ...drag, to_x: 20 })).toMatchObject({
      repeatedGesture: true,
    });
  });

  test("an ambiguous window is a refusal only where the service proves nothing was sent", async () => {
    service.act = () => refusal("AccessibilityCoverageLimited", "Private");
    const { id } = await observe();
    expect(await click(id)).toMatchObject({ kind: "refused" });
    expect(
      await invoke("desktop_scroll", { observation: id, x: 1, y: 1, direction: "down" }),
    ).toMatchObject({ kind: "action", effect: "unknown" });
    service.capabilities = ["appshot_capture.v1"];
    expect(await click((await observe()).id)).toMatchObject({ kind: "action", effect: "unknown" });
  });

  test("a selection the service read back is verified", async () => {
    service.act = report("ShortcutEffectVerified");
    const result = await attempt("desktop_press_key", { key: "Cmd+A" });
    expect(result).toMatchObject({
      effect: "verified",
      proof: { kind: "state", observed: "text selection" },
    });
    expect(result.note).toBeUndefined();
  });

  test("a quiet click in an unfocused window warns that the page can lag", async () => {
    service.act = report("ProcessTargetedInput");
    const result = await attempt("desktop_click", { x: 1, y: 1 });
    expect(result).toMatchObject({ completed: true, effect: "unchanged" });
    expect(result.note).toContain("not focused");
    expect(JSON.stringify(result)).not.toContain("Private");
  });

  describe("selecting text", () => {
    const name = "report 😀.txt";
    const stem = { element: 1, operation: "select_text", offset: 0, length: 9 };
    const request = (observation: string, args: object = {}) =>
      invoke("desktop_element", { observation, ...stem, ...args });

    beforeEach(() => {
      service.capabilities.push("mac.select_text");
      Object.assign(editor(), {
        name: "File name",
        value: null,
        text: { content: name, content_suppressed: false, caret_offset: 3, selections: [] },
        semantic_actions: ["set_value", "select_text"],
      });
      service.act = ({ kind, offset, length }) =>
        void (kind === "select_text" && selectRange(offset, length));
    });

    test("selects a filename stem and proves it, leaving the whole name as it was", async () => {
      const before = await observe();
      expect(before.elements[1]).toMatchObject({
        value: name,
        actions: ["set_value", "select_text"],
      });
      expect(before.elements[1]).not.toHaveProperty("selection");
      const result = expectAction(await request(before.id));
      expect(service.actions()).toEqual([
        { kind: "select_text", element_index: 1, offset: 0, length: 9 },
      ]);
      expect(result).toMatchObject({
        completed: true,
        effect: "verified",
        proof: { kind: "state", observed: "text selection" },
      });
      const selection = { offset: 0, length: 9 };
      expect(result.observation!.elements[1]).toMatchObject({ value: name });
      expect(result.observation!.elements[1]!.selection).toEqual(selection);
      expect((await inspect({ observation: result.observation!.id })).elements[1]).toMatchObject({
        selection,
      });
      expect(accessibilityRequests()).toHaveLength(0);
    });

    test("a length of 0 places the insertion point", async () => {
      const result = await attempt("desktop_element", { ...stem, length: 0 });
      expect(result).toMatchObject({ effect: "verified", proof: { observed: "text selection" } });
      expect(result.observation!.elements[1]).not.toHaveProperty("selection");
    });

    test.each<[string, () => void]>([
      ["another range", () => void selectRange(0, 4)],
      ["no change", () => undefined],
      ["changed text", () => void Object.assign(selectRange(0, 9), { content: "report 😀.pdf" })],
      [
        "a lost focus",
        () => {
          selectRange(0, 9);
          editor().state_flags = ["ax", "enabled"];
        },
      ],
      [
        "a second selection",
        () => void selectRange(0, 9).selections.push({ start_offset: 10, end_offset: 11 }),
      ],
      [
        "protected text",
        () => void Object.assign(selectRange(0, 9), { content: null, content_suppressed: true }),
      ],
    ])("the service's success is no proof when the readback shows %s", async (_, act) => {
      service.act = () => void act();
      const result = await attempt("desktop_element", stem);
      expect(result).toMatchObject({ completed: true });
      expect(result.effect).not.toBe("verified");
      expect(result.proof).toBeUndefined();
    });

    test.each<[string, () => void]>([
      ["a service without it", () => void service.capabilities.pop()],
      ["an editor that does not offer it", () => void (editor().semantic_actions = ["set_value"])],
      ["a protected editor", () => void editor().state_flags.push("password")],
      ["suppressed text", () => void (editor().text.content_suppressed = true)],
      ["cut text", () => void Object.assign(editor().text, { truncated: true })],
      ["an editor out of view", () => void editor().state_flags.push("offscreen")],
      ["a hidden editor", () => void editor().state_flags.push("hidden")],
      ["a disabled editor", () => void (editor().state_flags = ["ax", "focused"])],
    ])("neither offers nor sends it for %s", async (_, change) => {
      selectRange(0, 9);
      change();
      const { id, elements } = await observe();
      const item = elements.find(({ id: index }) => index === 1);
      expect(item?.actions ?? []).not.toContain("select_text");
      expect(item).not.toHaveProperty("selection");
      expect((await inspect({ observation: id })).elements.some((e) => e.selection)).toBe(false);
      expect(await request(id)).toMatchObject({
        kind: "refused",
        code: "ActionUnsupportedForEnvironment",
      });
      expect(service.actions()).toHaveLength(0);
      expect(accessibilityRequests()).toHaveLength(0);
      expect(desktop.isLatest(id)).toBe(true);
    });

    test("a selection past the shown part of a long value gives only its position", async () => {
      editor().text.content = `${"a".repeat(300)}SECRET`;
      selectRange(300, 6);
      const { elements } = await observe();
      expect(elements[1]!.selection).toEqual({ offset: 300, length: 6 });
      expect(JSON.stringify(elements)).not.toContain("SECRET");
      selectRange(300, 7);
      expect((await observe()).elements[1]).not.toHaveProperty("selection");
    });

    test("asks for focus first instead of moving it", async () => {
      editor().state_flags = ["ax", "enabled"];
      const { id } = await observe();
      expect(await request(id)).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("focus the field"),
      });
      expect(service.actions()).toHaveLength(0);
    });

    test.each([
      { offset: undefined },
      { length: undefined },
      { length: null },
      { offset: -1 },
      { length: 1.5 },
      { offset: "0" },
      { operation: "activate" },
      { operation: "focus", length: null },
    ])("rejects incomplete or misplaced ranges (%j)", async (args) => {
      const { id } = await observe();
      expect(await request(id, args)).toMatchObject({ code: "InvalidArguments" });
      expect(service.actions()).toHaveLength(0);
    });

    test("other operations accept an unused range left null", async () => {
      await attempt("desktop_element", {
        element: 0,
        operation: "activate",
        offset: null,
        length: null,
      });
      expect(service.actions()).toEqual([{ kind: "press", element_index: 0 }]);
    });

    test("the action name alone selects nothing", async () => {
      const { id } = await observe();
      expect(
        await invoke("desktop_element", {
          observation: id,
          element: 1,
          operation: "perform",
          action: "select_text",
        }),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("offset") });
      expect(service.actions()).toHaveLength(0);
      expect(accessibilityRequests()).toHaveLength(0);
    });

    test("a range that splits a character can be corrected on the same observation", async () => {
      const { act } = service;
      service.act = () =>
        refusal(
          "InvalidRequest",
          "Select whole composed characters within the observed text using UTF-16 offset and length",
        );
      const { id } = await observe();
      expect(await request(id, { length: 8 })).toMatchObject({
        kind: "refused",
        code: "InvalidRequest",
        reason: expect.stringContaining("whole characters"),
      });
      service.act = act;
      expect(await request(id)).toMatchObject({ effect: "verified" });
    });

    test.each(["editor lost focus", "focus left the observed window", "editor became protected"])(
      "is not sent again or rerouted after: %s",
      async (message) => {
        service.act = () => refusal("SnapshotStale", message);
        const { id } = await observe();
        expect(await request(id)).toMatchObject({ kind: "refused", code: "StaleObservation" });
        expect(service.actions()).toHaveLength(1);
        expect(accessibilityRequests()).toHaveLength(0);
      },
    );

    test.each(["selection", "text"])("a changed %s needs a new choice", async (what) => {
      const { id } = await observe();
      service.newest = "someone-else";
      if (what === "selection") selectRange(2, 1);
      else editor().text.content = "other.txt";
      expect(await request(id)).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(service.actions()).toHaveLength(1);
    });

    test.each(["SKY_CUA_ACTION_OUTCOME_UNKNOWN", "hang_up"])(
      "an uncertain selection is neither repeated nor proven (%s)",
      async (failure) => {
        service.act = () => (failure === "hang_up" ? "hang_up" : refusal(failure, "Private"));
        expect(await attempt("desktop_element", stem)).toMatchObject({
          completed: false,
          effect: "unknown",
        });
        expect(service.actions()).toHaveLength(1);
        expect(accessibilityRequests()).toHaveLength(0);
      },
    );

    test("stopping withdraws it", async () => {
      const stop = new AbortController();
      const withdrawn = Promise.withResolvers<void>();
      service.act = async (_, peer) => {
        peer.once("close", () => withdrawn.resolve());
        stop.abort();
        await withdrawn.promise;
        return "hang_up";
      };
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...stem }, stop.signal)).toEqual({
        kind: "cancelled",
        dispatched: true,
      });
      await withdrawn.promise;
    });
  });
});

const turn = (at: number, title: string) => ({ element: at, expect: { title } });
/** Four buttons that each put their own name in the title, a counter and two tabs. */
const panel = () => [
  element(0, "window", "Draft", box(0, 0, 200, 100)),
  element(1, "text", "Draft", { parent_index: 0, ...box(0, 80, 40, 8) }),
  element(2, "group", "Compass", { parent_index: 0, ...box(10, 0, 200, 12) }),
  ...["North", "South", "East", "West"].map((name, index) =>
    element(3 + index, "button", name, {
      parent_index: 2,
      semantic_actions: ["click"],
      ...box(11, 5 + index * 45, 40, 10),
    }),
  ),
  element(7, "button", "Plus", {
    parent_index: 0,
    semantic_actions: ["click"],
    ...box(30, 5, 40, 10),
  }),
  element(8, "text", "", { name: null, value: "0", parent_index: 0, ...box(45, 5, 40, 10) }),
  ...["Day", "Week"].map((name, index) =>
    element(9 + index, "tab", name, {
      parent_index: 0,
      semantic_actions: ["click"],
      state_flags: ["ax", "enabled", ...(index ? [] : ["selected"])],
      ...box(60, 5 + index * 45, 40, 10),
    }),
  ),
  element(11, "text", "Notes", {
    parent_index: 0,
    value: "free text",
    supports_editable_text: true,
    semantic_actions: ["set_value"],
    ...box(75, 5, 100, 10),
  }),
];
const titled = (title: string) => {
  service.windows[0]!.title = title;
  service.elements[0]!.name = title;
  Object.assign(named("Draft") ?? service.elements[1]!, { name: title });
};
/** The app's own reaction to a press. */
const react = ({ element_index }: Action): undefined => {
  const pressed = service.elements[element_index]!;
  if (pressed.role === "tab")
    for (const tab of service.elements.filter(({ role }) => role === "tab"))
      tab.state_flags = ["ax", "enabled", ...(tab === pressed ? ["selected"] : [])];
  else if (pressed.name === "Plus") {
    const counter = service.elements.find(({ role, name }) => role === "text" && !name)!;
    counter.value = String(Number(counter.value) + 1);
  } else {
    service.windows[0]!.title = pressed.name;
    service.elements[0]!.name = pressed.name;
    service.elements[1]!.name = pressed.name;
  }
  service.screen = service.screen === screens[0] ? screens[1] : screens[0];
};
const plan = async (steps: object[], input?: Parameters<SkyDesktop["invoke"]>[2]["input"]) => {
  const { id } = await observe();
  service.requests.length = 0;
  return desktop.invoke(
    "desktop_press_plan",
    { observation: id, steps },
    { isCurrent: () => true, input },
  );
};
const sent = (type: string) => service.requests.filter((request) => request.type === type);
const evidence = (id: number) => ({ id, elapsed_us: 21_000, effect: verifiedReceipt(id) });
const press = (steps: Json[]) => {
  for (const { element_index } of steps) react({ kind: "press", element_index });
};

const receipt = (stop: string, done: number, unsure = false): Json => ({
  stop,
  verified: [1, 2, 3, 4].slice(0, done).map(evidence),
  last_possible_write: done + Number(unsure) || null,
  skipped: [1, 2, 3, 4].slice(done + Number(unsure)),
  revision: done || null,
});

describe("sky-cua 0.12.15", () => {
  const checks = ["appshot_capture.v1", "mac.press", "mac.perform_action", "mac.effect.v1"];
  const north = { element: 3, operation: "activate", expect: { title: "North" } };

  beforeEach(() => {
    service.capabilities = checks;
    service.elements = panel();
    service.act = react;
  });

  describe("a checked press", () => {
    test("is confirmed by its receipt with a single look and no settling", async () => {
      // Without the receipt this window would be read twice, because its title changed.
      const { id } = await observe();
      service.requests.length = 0;
      const result = await invoke("desktop_element", { observation: id, ...north });
      expect(result).toMatchObject({
        kind: "action",
        completed: true,
        effect: "verified",
        proof: { kind: "state", observed: "window title" },
        observation: { window: { title: "North" } },
      });
      expect(sent("mac_action")).toMatchObject([
        {
          operation: { kind: "press", element_index: 3 },
          effect: { kind: "window_title", expected: "North" },
          post_action_sleep_ms: 0,
        },
      ]);
      expect(sent("mac_appshot")).toHaveLength(1);
    });

    test.each([
      [{ element: 7, expect: { element: 8, value: "1" } }, "value", 8, "1", "control value"],
      [{ element: 10, expect: { element: 10, selected: true } }, "selected", 10, true, "selected"],
      [{ element: 10, expect: { element: 9, selected: false } }, "selected", 9, false, "not sel"],
    ] as const)("can expect %j", async (args, kind, element_index, expected, observed) => {
      const result = await attempt("desktop_element", { operation: "activate", ...args });
      expect(sent("mac_action")[0]!.effect).toEqual({ kind, element_index, expected });
      expect(result).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: expect.stringContaining(observed) },
      });
    });

    test.each<[string, () => void, object]>([
      ["an older service", () => void (service.capabilities = checks.slice(0, 3)), north],
      ["a window behind another", () => void (service.windows[0]!.focused = false), north],
      ["an open dialog", () => insert(12, element(12, "dialog", "Sure?")), north],
      ["a title that is already there", () => titled("North"), north],
      ["a title that is too long", () => {}, { ...north, expect: { title: "é".repeat(129) } }],
      ["an editor's text", () => {}, { ...north, expect: { element: 11, value: "other" } }],
      ["another operation", () => {}, { ...north, operation: "focus" }],
      ["no expectation", () => {}, { ...north, expect: null }],
      [
        "a checkbox, which reports no selected state",
        () => void (named("South").role = "checkbox"),
        { ...north, element: 4, expect: { element: 4, selected: true } },
      ],
      [
        "a switch, which reports no selected state",
        () => void named("South").state_flags.push("toggle_off"),
        { ...north, element: 4, expect: { element: 4, selected: true } },
      ],
      [
        "an empty expectation",
        () => {},
        { ...north, expect: { title: null, element: null, value: "", selected: null } },
      ],
    ])("keeps today's readback with %s", async (_, change, args) => {
      change();
      const { id } = await observe({ app: "Notes" });
      service.requests.length = 0;
      expectAction(await invoke("desktop_element", { observation: id, ...args }));
      for (const request of sent("mac_action")) {
        expect(request).not.toHaveProperty("effect");
        expect(request.post_action_sleep_ms).toBe(80);
      }
      expect(sent("mac_action").length + sent("execute_action").length).toBe(1);
    });

    test.each<[string, Json | undefined]>([
      ["no receipt", undefined],
      ["a receipt without a write", { ...verifiedReceipt(1), possible_write: false }],
      ["an unverified receipt", { ...verifiedReceipt(1), outcome: "pending" }],
      ["a receipt without a read", { ...verifiedReceipt(1), reads: 0 }],
    ])("stays uncertain with %s and is not repeated", async (_, answer) => {
      service.receipt = () => answer;
      service.act = () => undefined;
      const result = await attempt("desktop_element", north);
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...north })).toMatchObject({
        code: "ButtonDeliveryUncertain",
      });
      expect(sent("mac_action")).toHaveLength(1);
    });

    test("an effect that never came is uncertain, not a failure to press again", async () => {
      service.act = () => ({
        type: "error",
        code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN",
        message: "Private",
      });
      const result = await attempt("desktop_element", north);
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(JSON.stringify(result)).not.toContain("Private");
      expect(sent("mac_action")).toHaveLength(1);
    });

    test("finds its control and its evidence again after other elements moved up", async () => {
      const { id } = await observe();
      insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(92, 150, 9, 6) }));
      service.newest = "someone-else";
      const args = { observation: id, element: 7, operation: "activate" };
      expect(
        await invoke("desktop_element", { ...args, expect: { element: 8, value: "1" } }),
      ).toMatchObject({ effect: "verified" });
      expect(sent("mac_action").at(-1)).toMatchObject({
        operation: { element_index: 8 },
        effect: { element_index: 9 },
      });
    });

    test("is refused once, with the reason, when its control cannot show the result", async () => {
      service.act = () => ({
        type: "error",
        code: "SnapshotStale",
        message: "macOS effect evidence unavailable; observe again",
      });
      const pressing = { element: 10, operation: "activate" };
      const first = await observe();
      service.requests.length = 0;
      expect(
        await invoke("desktop_element", {
          ...pressing,
          observation: first.id,
          expect: { element: 10, selected: true },
        }),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("without expect") });
      expect(sent("mac_action")).toHaveLength(1);

      service.act = react;
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...pressing })).toMatchObject({
        completed: true,
      });
    });

    test("is not sent when its evidence changed first", async () => {
      const { id } = await observe();
      service.elements[8]!.value = "4";
      service.newest = "someone-else";
      const args = { observation: id, element: 7, operation: "activate" };
      expect(
        await invoke("desktop_element", { ...args, expect: { element: 8, value: "1" } }),
      ).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(sent("mac_action")).toHaveLength(1);
    });

    test.each([
      { title: "North", element: 8 },
      { element: 8 },
      { element: 8, value: "1", selected: true },
      { value: "1" },
      { selected: true },
      { title: "North", why: "x" },
    ])("an unclear expectation is refused: %j", async (unclear) => {
      const { id } = await observe();
      for (const [name, args] of [
        ["desktop_element", { ...north, expect: unclear }],
        ["desktop_press_plan", { steps: [turn(3, "North"), { element: 4, expect: unclear }] }],
      ] as const)
        expect(await invoke(name, { observation: id, ...args })).toMatchObject({
          code: "InvalidArguments",
        });
    });
  });

  describe("a plan", () => {
    const tour = [turn(3, "North"), turn(4, "South"), turn(5, "East")];

    test("presses every step once and returns only the final state", async () => {
      const steps = [
        ...tour.slice(0, 1),
        { element: 7, expect: { element: 8, value: "1" } },
        { element: 7, expect: { element: 8, value: "2" } },
        { element: 10, expect: { element: 10, selected: true } },
      ];
      const snapshots = new Set<string>();
      service.act = (action) => {
        snapshots.add(service.newest);
        react(action);
      };
      const result = expectAction(await plan(steps));
      expect(result).toMatchObject({
        action: "desktop_press_plan",
        completed: true,
        effect: "verified",
        plan: { verified: [1, 2, 3, 4] },
        observation: { window: { title: "North" }, canPlan: true },
      });
      expect(result.plan).toEqual({ verified: [1, 2, 3, 4] });
      expect(service.actions().map(({ element_index }) => element_index)).toEqual([3, 7, 7, 10]);
      expect(sent("mac_action").every(({ effect }) => effect)).toBe(true);
      // One look between presses and one at the end. Each press had its own snapshot.
      expect(snapshots.size).toBe(4);
      expect(sent("mac_appshot")).toHaveLength(4);
      expect(sent("list_windows")).toHaveLength(1);
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(readdirSync(copies)).toEqual([]);
    });

    test.each(["wrong", "lost"])("stops at a second step with a %s answer", async (kind) => {
      service.act = (action) => {
        if (service.actions().length === 1) return void react(action);
        return kind === "lost"
          ? "hang_up"
          : { type: "error", code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN", message: "Private" };
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: false,
        effect: "unknown",
        note: expect.stringContaining("Do not repeat it"),
        observation: { window: { title: "North" } },
      });
      expect(result.proof).toBeUndefined();
      expect(result.plan).toEqual({ verified: [1], uncertain: [2], notPressed: [3] });
      expect(service.actions()).toHaveLength(2);
      // The same press stays withheld, alone or in another plan.
      const again = [turn(4, "South"), turn(5, "East")];
      expect(await plan(again)).toMatchObject({ code: "ButtonDeliveryUncertain" });
      expect(service.actions()).toHaveLength(0);
    });

    test.each<[string, () => void]>([
      ["moved", () => void (named("South").bounds.x += 1)],
      ["renamed", () => void (named("South").name = "Delete")],
      ["disabled", () => void (named("South").state_flags = ["ax"])],
      ["gone", () => void (named("South").role = "image")],
      ["behind a dialog", () => insert(12, element(12, "dialog", "Sure?"))],
      ["behind a menu", () => insert(12, element(12, "menu", "Edit"))],
      [
        "covered",
        () => insert(12, element(12, "image", "Veil", { parent_index: 0, ...box(0, 0, 200, 99) })),
      ],
      ["in a window with an unexpected title", () => titled("Elsewhere")],
      [
        "one of two alike",
        () =>
          insert(12, element(12, "button", "South", { parent_index: 0, ...box(90, 150, 40, 9) })),
      ],
    ])("holds back a step whose control is %s", async (_, change) => {
      service.act = (action) => {
        react(action);
        change();
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: true, effect: "changed" });
      expect(result.plan).toEqual({
        verified: [1],
        stopped: { step: 2, code: "SnapshotStale", reason: expect.any(String) },
        notPressed: [2, 3],
      });
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(service.actions()).toHaveLength(1);
    });

    test("a stale snapshot is looked at again and the step sent once", async () => {
      let accepted = 0;
      service.act = (action) => {
        if (accepted === 1 && service.actions().length === 2) return stale;
        accepted++;
        react(action);
      };
      expect(await plan(tour)).toMatchObject({ effect: "verified", plan: { verified: [1, 2, 3] } });
      expect(accepted).toBe(3);
      expect(service.actions()).toHaveLength(4);
    });

    test("a step the service refuses is reported as not pressed", async () => {
      service.act = (action) => {
        if (service.actions().length === 2)
          return { type: "error", code: "ActionUnsupportedForEnvironment", message: "Private" };
        react(action);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: true,
        effect: "changed",
        plan: { verified: [1], stopped: { step: 2, code: "ActionUnsupportedForEnvironment" } },
        observation: { window: { title: "North" } },
      });
      expect(JSON.stringify(result)).not.toContain("Private");
    });

    test.each(["resume", "changed", "stop"])(
      "speech after a press holds the next (%s)",
      async (choice) => {
        const held = Promise.withResolvers<void>();
        const heard = Promise.withResolvers<boolean>();
        let holding = false;
        let epoch = 0;
        service.act = (action) => {
          react(action);
          if (service.actions().length === 1) holding = true;
        };
        const pending = plan(tour, {
          ready: async () => {
            if (!holding) return true;
            held.resolve();
            return heard.promise;
          },
          dispatchable: () => !holding,
          speechEpoch: () => epoch,
        });
        await held.promise;
        expect(service.actions()).toHaveLength(1);
        if (choice === "changed") named("South").name = "Delete";
        holding = false;
        epoch++;
        heard.resolve(choice !== "stop");
        const result = await pending;
        if (choice === "stop") expect(result).toEqual({ kind: "cancelled", dispatched: true });
        if (choice === "resume") expect(result).toMatchObject({ plan: { verified: [1, 2, 3] } });
        if (choice === "changed")
          expect(result).toMatchObject({ plan: { verified: [1], stopped: { step: 2 } } });
        expect(service.actions()).toHaveLength(choice === "resume" ? 3 : 1);
      },
    );

    test("a look that fails before a later press still reports the verified ones", async () => {
      service.act = (action) => {
        if (service.actions().length === 2) {
          service.capture = () => ({
            type: "error",
            code: "PermissionRequired",
            message: "Private",
          });
          return stale;
        }
        react(action);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: true, effect: "unknown" });
      expect(result.plan).toMatchObject({
        verified: [1],
        stopped: { step: 2, code: "PermissionRequired" },
        notPressed: [2, 3],
      });
      expect(JSON.stringify(result)).not.toContain("Private");
    });

    test("a lost grant stops it before the next press", async () => {
      let granted = true;
      service.act = (action) => {
        react(action);
        granted = false;
      };
      const { id } = await observe();
      expect(
        await invoke(
          "desktop_press_plan",
          { observation: id, steps: tour },
          undefined,
          () => granted,
        ),
      ).toEqual({ kind: "cancelled", dispatched: true });
      expect(service.actions()).toHaveLength(1);
    });

    test.each<[string, () => void, object[]?]>([
      ["an older service", () => void (service.capabilities = checks.slice(0, 3))],
      ["a window behind another", () => void (service.windows[0]!.focused = false)],
      ["an open dialog", () => insert(12, element(12, "dialog", "Sure?"))],
      ["a result that already holds", () => titled("North")],
      ["an unknown element", () => {}, [turn(3, "North"), turn(99, "South")]],
      [
        "unknown evidence",
        () => {},
        [turn(3, "North"), { element: 7, expect: { element: 99, value: "1" } }],
      ],
      ["a disabled control", () => void (named("South").state_flags = ["ax"])],
      ["a control out of view", () => void named("South").state_flags.push("offscreen")],
      ["a control without a press", () => void (named("South").semantic_actions = [])],
      ["a link", () => void (named("South").role = "link")],
      [
        "a checkbox that should become selected",
        () => void (named("South").role = "checkbox"),
        [tour[0]!, { element: 4, expect: { element: 4, selected: true } }],
      ],
      ["no label", () => void (named("South").name = "ax_role=AXButton")],
      ...[
        "Send",
        "Submit…",
        "Delete all",
        "Removing",
        "Buy now",
        "Place order",
        "Approve",
        "OK",
        "Save",
        "Close",
        "Sign in",
      ].map((name): [string, () => void] => [name, () => void (named("South").name = name)]),
      [
        "an identifier that deletes",
        () => void (named("South").description = "ax_role=AXButton identifier=deleteRowButton"),
      ],
    ])("is refused whole with %s", async (_, change, steps = tour) => {
      change();
      const { id, canPlan } = await observe({ app: "Notes" });
      service.requests.length = 0;
      const result = await invoke("desktop_press_plan", { observation: id, steps });
      expect(result).toMatchObject({ kind: "refused", code: "PlanNotAllowed" });
      expect(service.requests).toHaveLength(0);
      // The observation is not spent, so a single step can follow at once.
      expect(desktop.isLatest(id)).toBe(true);
      if (service.capabilities !== checks) expect(canPlan).toBeUndefined();
    });

    test("takes two to four steps", async () => {
      for (const count of [0, 1, 5])
        expect(await plan(Array.from({ length: count }, () => tour[0]!))).toMatchObject({
          code: "InvalidArguments",
        });
    });
  });

  describe("a sequence", () => {
    const tour = [turn(3, "North"), turn(6, "West"), turn(4, "South"), turn(5, "East")];
    beforeEach(() => {
      service.capabilities = [...checks, "mac.sequence.v1"];
      // An editor anywhere in the window rules a sequence out.
      service.elements = panel().slice(0, 7);
      service.sequence = ({ steps }) => {
        press(steps);
        return receipt("complete", 4);
      };
    });

    test("runs the whole plan in one request", async () => {
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: true,
        effect: "verified",
        plan: { verified: [1, 2, 3, 4] },
        observation: { window: { title: "East" } },
      });
      expect(service.actions()).toHaveLength(0);
      expect(sent("mac_appshot")).toHaveLength(1);
      const [request, another] = sent("mac_sequence");
      expect(another).toBeUndefined();
      // The shape of the service's own fixture, mac-sequence-v1.json.
      expect(request).toEqual({
        type: "mac_sequence",
        context: expect.objectContaining({ session_id: expect.any(String) }),
        plan: {
          window: { pid: 42, window_id: "7" },
          snapshot_id: expect.any(String),
          deadline_unix_ms: expect.any(Number),
          background_only: false,
          reversible_presses: ["North", "West", "South", "East"],
          steps: [
            { id: 1, element_index: 3, effect: { kind: "window_title", expected: "North" } },
            { id: 2, element_index: 6, effect: { kind: "window_title", expected: "West" } },
            { id: 3, element_index: 4, effect: { kind: "window_title", expected: "South" } },
            { id: 4, element_index: 5, effect: { kind: "window_title", expected: "East" } },
          ],
        },
      });
      const left = request!.plan.deadline_unix_ms - Date.now();
      expect(left).toBeLessThanOrEqual(5_000);
    });

    test("an uncertain press ends it, and that press stays withheld", async () => {
      service.sequence = ({ steps }) => {
        press(steps.slice(0, 1));
        return receipt("unknown", 1, true);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.plan).toEqual({ verified: [1], uncertain: [2], notPressed: [3, 4] });
      expect(service.actions()).toHaveLength(0);
      const { id } = await observe();
      expect(
        await invoke("desktop_element", { observation: id, element: 6, operation: "activate" }),
      ).toMatchObject({ code: "ButtonDeliveryUncertain" });
    });

    test.each<[string, Answer]>([
      ["a lost reply", "hang_up"],
      ["another answer", { type: "health" }],
      ["an error after dispatch", { type: "error", code: "Internal", message: "Private" }],
      ["steps in two places", { ...receipt("refused", 1), skipped: [1, 2, 3, 4] }],
      ["steps in no place", { ...receipt("refused", 1), skipped: [3, 4] }],
      ["complete without every step", { ...receipt("complete", 3) }],
      ["evidence without a write", { ...receipt("complete", 0), verified: [{ id: 1 }] }],
      ["unknown without a step", receipt("unknown", 2)],
    ])("leaves every step uncertain after %s", async (_, reply) => {
      service.sequence = () => reply;
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.plan).toEqual({ verified: [], uncertain: [1, 2, 3, 4] });
      expect(service.actions()).toHaveLength(0);
      expect(sent("mac_sequence")).toHaveLength(1);
    });

    test.each<[string, number, Answer]>([
      ["refused at once", 0, receipt("refused", 0)],
      ["refused half-way", 2, receipt("refused", 2)],
      ["out of time half-way", 1, receipt("deadline", 1)],
      ["turned away", 0, { type: "error", code: "DesktopBusy", message: "Private" }],
    ])("goes on with checked presses when %s", async (_, done, reply) => {
      service.sequence = ({ steps }) => {
        press(steps.slice(0, done));
        return reply;
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ effect: "verified", plan: { verified: [1, 2, 3, 4] } });
      expect(service.actions().map(({ element_index }) => element_index)).toEqual(
        [3, 6, 4, 5].slice(done),
      );
      expect(sent("mac_sequence")).toHaveLength(1);
    });

    test("a window that changed before any press is judged as strictly as ever", async () => {
      service.sequence = () => {
        named("South").state_flags.push("selected");
        return receipt("refused", 0);
      };
      expect(await plan(tour)).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(service.actions()).toHaveLength(0);
    });

    test.each([true, false])(
      "speech stops it before its next press (resumed %p)",
      async (resumed) => {
        const heard = Promise.withResolvers<boolean>();
        const held = Promise.withResolvers<void>();
        let holding = false;
        let epoch = 0;
        service.sequence = async ({ steps }, left) => {
          press(steps.slice(0, 1));
          holding = true;
          await left;
          return receipt("cancelled", 1);
        };
        const pending = plan(tour, {
          ready: async () => {
            if (!holding) return true;
            held.resolve();
            return heard.promise;
          },
          dispatchable: () => !holding,
          speechEpoch: () => epoch,
        });
        await held.promise;
        expect(service.actions()).toHaveLength(0);
        holding = false;
        epoch++;
        heard.resolve(resumed);
        const result = await pending;
        if (resumed) expect(result).toMatchObject({ plan: { verified: [1, 2, 3, 4] } });
        else expect(result).toEqual({ kind: "cancelled", dispatched: true });
        expect(service.actions()).toHaveLength(resumed ? 3 : 0);
      },
    );

    test("Stop closes it at once", async () => {
      const stop = new AbortController();
      const closed = Promise.withResolvers<void>();
      service.sequence = async (_, left) => {
        stop.abort();
        await left;
        closed.resolve();
        return "hang_up";
      };
      const { id } = await observe();
      expect(
        await invoke("desktop_press_plan", { observation: id, steps: tour }, stop.signal),
      ).toEqual({ kind: "cancelled", dispatched: true });
      await closed.promise;
      expect(service.actions()).toHaveLength(0);
    });

    test.each<[string, () => void, object[]?]>([
      ["a service without it", () => void (service.capabilities = checks)],
      ["an editor in the window", () => void service.elements.push(panel()[11]!)],
      ["a web page", () => void (service.elements[2]!.role = "document")],
      ["an incomplete tree", () => void (service.complete = false)],
      [
        "a step that expects something else",
        () => service.elements.push(...panel().slice(7, 9)),
        [turn(3, "North"), { element: 7, expect: { element: 8, value: "1" } }],
      ],
      ["a control that is no button", () => void (named("North").role = "checkbox")],
    ])("is not used for %s", async (_, change, steps = tour) => {
      change();
      service.elements.forEach((item, index) => (item.element_index = index));
      expect(await plan(steps)).toMatchObject({
        effect: "verified",
        plan: { verified: steps.map((__, index) => index + 1) },
      });
      expect(sent("mac_sequence")).toHaveLength(0);
      expect(service.actions()).toHaveLength(steps.length);
    });
  });
});
