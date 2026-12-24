import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Json,
  boxAt,
  element,
  expectAction,
  invoke,
  observe,
  pixel,
  service,
  useSkyDesktop,
} from "./sky-desktop-fixture.ts";

useSkyDesktop();

const size = { width: 1440, height: 792 };
const sheetPicture = await pixel.resize(size.width, size.height).webp({ quality: 10 }).bytes();

describe("the name field of a native save sheet", () => {
  const name = "quarterly-signal-map.excalidraw";
  const editable = ["focus", "set_value", "showmenu", "confirm"];
  const pressable = ["click", "focus", "activate"];
  let parts: Record<string, Json>;

  beforeEach(() => {
    service.size = size;
    service.screen = Buffer.from(sheetPicture);
    service.act = ({ value, text }) => void (parts.field!.value = value ?? text);
  });

  /** Adds a control in tree order. Its parent is named, so a later change cannot misplace it. */
  function add(key: string, parent: string | null, role: string, label: string, extra: Json = {}) {
    parts[key] = element(service.elements.length, role, label, {
      parent_index: parent && parts[parent]!.element_index,
      ...extra,
    });
    service.elements.push(parts[key]);
  }

  /** The control boxes come from an observed Brave sheet. The page behind it is synthetic. */
  function compact() {
    parts = {};
    service.elements = [];
    add("window", null, "window", "Drawing", boxAt(0, 0, 1440, 792));
    add("page", "window", "document", "Drawing", boxAt(0, 88, 1440, 704));
    add("pageText", "page", "text", "Behind the sheet", boxAt(560, 340, 300, 20));
    add("sheet", "window", "dialog", "save", boxAt(535, 291, 370, 210));
    add("whereLabel", "sheet", "text", "Where:", boxAt(574, 415, 54, 18));
    const where = { value: "Downloads", semantic_actions: pressable };
    add("where", "sheet", "combo_box", "Where:", { ...where, ...boxAt(634, 411, 200, 26) });
    add("expand", "sheet", "button", "", {
      ...boxAt(840, 411, 26, 26),
      semantic_actions: [...pressable, "expand"],
    });
    add("message", "sheet", "text", "", boxAt(554, 310, 181, 18));
    add("label", "sheet", "text", "Save As:", boxAt(574, 342, 54, 18));
    add("field", "sheet", "text", "ax_role=AXTextField", {
      ...boxAt(634, 338, 232, 26),
      value: "signal-dash-flow.excalidraw",
      state_flags: ["ax", "enabled", "focused"],
      semantic_actions: editable,
    });
    add("tagsLabel", "sheet", "text", "Tags:", boxAt(574, 378, 54, 18));
    add("tags", "sheet", "text", "", { ...boxAt(634, 374, 232, 27), semantic_actions: editable });
    add("cancel", "sheet", "button", "Cancel", {
      ...boxAt(728, 456, 76, 26),
      semantic_actions: pressable,
    });
    add("save", "sheet", "button", "Save", {
      ...boxAt(810, 456, 76, 26),
      semantic_actions: pressable,
    });
  }

  const move = (key: string, ...place: Parameters<typeof boxAt>) =>
    Object.assign(parts[key]!, boxAt(...place));

  function expanded() {
    compact();
    move("sheet", 320, 120, 800, 600);
    move("message", 340, 132, 181, 18);
    move("cancel", 944, 680, 76, 26);
    move("save", 1026, 680, 76, 26);
    add("split", "sheet", "pane", "", boxAt(320, 450, 800, 220));
    add("sidebar", "split", "tree", "Sidebar", boxAt(320, 450, 160, 220));
    add("favorite", "sidebar", "text", "Documents", boxAt(340, 460, 120, 18));
    add("files", "split", "table", "Files", boxAt(480, 490, 640, 180));
    add("file", "files", "text", "", { value: "old.excalidraw", ...boxAt(500, 500, 300, 18) });
    add("search", "split", "text", "Search", {
      ...boxAt(900, 455, 200, 26),
      semantic_actions: editable,
    });
    add("folder", "sheet", "button", "New Folder", {
      ...boxAt(340, 680, 100, 26),
      semantic_actions: pressable,
    });
  }

  /** The service's own words for each part, where the sheet's parts have identifiers. */
  const described = {
    sheet: "ax_role=AXSheet identifier=save-panel",
    label: "ax_role=AXStaticText identifier=nameFieldLabel",
    field: "ax_role=AXTextField identifier=saveAsNameTextField",
    cancel: "ax_role=AXButton identifier=CancelButton",
    save: "ax_role=AXButton identifier=OKButton",
  };

  /** The labels, text and boxes that Sky CUA 0.12.14 reported for a native sheet over a page. */
  function identified() {
    compact();
    for (const [key, description] of Object.entries(described))
      parts[key]!.description = description;
    const old = "signal-dash-flow.excalidraw";
    Object.assign(parts.field!, { name: null, value: old, text: { content: old } });
    service.act = ({ value, text }) => {
      const content = value ?? text;
      Object.assign(parts.field!, { value: content, text: { content, truncated: false } });
    };
  }

  async function set(key = "field", value = name) {
    const { id } = await observe();
    return expectAction(
      await invoke("desktop_set_value", {
        observation: id,
        element: parts[key]!.element_index,
        value,
      }),
    );
  }
  async function type(text = name) {
    const { id } = await observe();
    return expectAction(await invoke("desktop_type_text", { observation: id, text }));
  }

  /** Leaves only what is behind the sheet. */
  function dismiss() {
    service.elements = service.elements.slice(0, parts.sheet!.element_index);
  }
  async function press(args: object = {}, tool = "desktop_click", key = "save") {
    const { id } = await observe();
    const target = parts[key]!.element_index;
    return invoke(tool, { observation: id, element: target, ...args });
  }
  const pressOpen = (args: object = {}, tool = "desktop_click") => press(args, tool, "open");

  describe.each([
    ["compact", compact],
    ["expanded", expanded],
    ["identified", identified],
  ])("%s", (_kind, open) => {
    beforeEach(open);

    test("a set name is marked", async () => {
      expect((await set()).proof).toEqual({ kind: "value", observed: name, fileNameField: true });
    });

    test("a typed name that replaced the old one is marked", async () => {
      expect((await type()).proof).toEqual({ kind: "text", observed: name, fileNameField: true });
    });

    test("no other field is marked", async () => {
      for (const key of ["tags", ...(parts.search ? ["search"] : [])]) {
        service.act = ({ value, text }) => void (parts[key]!.value = value ?? text);
        expect((await set(key)).proof).toEqual({ kind: "value", observed: name });
        parts[key]!.value = null;
        parts.field!.state_flags = ["ax", "enabled"];
        parts[key]!.state_flags = ["ax", "enabled", "focused"];
        expect((await type()).proof).toEqual({ kind: "text", observed: name });
      }
    });
  });

  test("a set name is marked while a page button behind the sheet reports the focus", async () => {
    identified();
    add("pageButton", "page", "button", "Export", {
      ...boxAt(200, 600, 80, 30),
      state_flags: ["ax", "enabled", "focused"],
      semantic_actions: pressable,
    });
    expect((await set()).proof).toEqual({ kind: "value", observed: name, fileNameField: true });
    // Typing goes wherever the focus is, so two holders leave it unclear.
    expect((await type("other.excalidraw")).proof).toEqual({
      kind: "text",
      observed: "other.excalidraw",
    });
  });

  describe.each(Object.entries(described))("the description of the %s", (key, right) => {
    const [role, identifier] = right.split(" ");
    const wrong: [string, Json][] = [
      ["another identifier", { description: `${role} identifier=other` }],
      ["a longer identifier", { description: `${right}2` }],
      ["an empty identifier", { description: `${role} identifier=` }],
      ["another role", { description: `ax_role=AXGroup ${identifier}` }],
      ["only another role", { description: "ax_role=AXGroup" }],
      ["only the identifier", { description: identifier }],
      ["the reverse order", { description: `${identifier} ${role}` }],
      ["other letter case", { description: right.toLowerCase() }],
      ["a subrole", { description: `${role} subrole=AXSecureTextField ${identifier}` }],
      ["a placeholder", { description: `placeholder=Password ${right}` }],
      ["text before it", { description: `Password ${right}` }],
      ["text after it", { description: `${right} Password` }],
      ["a second line", { description: `${right}\n` }],
      ["its place taken by the name", { name: right, description: null }],
      ["the same words as the name", { name: right }],
      ...Object.entries(described)
        .filter(([other]) => other !== key)
        .map(([other, description]): [string, Json] => [`that of the ${other}`, { description }]),
    ];

    test.each(wrong)("does not count with %s", async (_what, change) => {
      identified();
      Object.assign(parts[key]!, change);
      for (const act of [set, type]) {
        Object.assign(parts.field!, { value: "old.txt", text: { content: "old.txt" } });
        const { effect, proof } = await act();
        expect(effect).toBe("verified");
        expect(proof).toEqual({ kind: act === set ? "value" : "text", observed: name });
      }
    });

    test("must count before and after", async () => {
      identified();
      const act = service.act;
      service.act = (...action) => {
        parts[key]!.description = `${role} identifier=other`;
        return act(...action);
      };
      expect((await set()).proof).toEqual({ kind: "value", observed: name });
    });
  });

  test.each(["label", "cancel", "save"] as const)(
    "a second %s with another identifier leaves the sheet unclear",
    async (key) => {
      identified();
      const { role, name: label } = parts[key]!;
      add("twin", "sheet", role, label, {
        ...boxAt(574, 440, 54, 18),
        description: described[key].replace(/=\w+$/u, "=other"),
      });
      expect((await set()).proof).toEqual({ kind: "value", observed: name });
    },
  );

  test.each([
    ["cut", { truncated: true }],
    ["withheld", { content_suppressed: true }],
    ["different", { content: "other.txt" }],
  ])("an identified field with %s text is not marked", async (_what, text) => {
    identified();
    parts.field!.text = { ...parts.field!.text, ...text };
    expect((await set()).proof?.fileNameField).toBeUndefined();
  });

  /** A row that loads above a part moves every later control down by one. */
  function shift(above: string) {
    const at = parts[above]!.element_index as number;
    const later = service.elements.slice(at);
    for (const part of service.elements)
      if (part.parent_index != null && part.parent_index >= at) part.parent_index += 1;
    for (const part of later) part.element_index += 1;
    const row = element(at, "text", "Drawings", {
      parent_index: parts.sheet!.element_index,
      ...boxAt(545, 470, 60, 18),
    });
    service.elements.splice(at, 0, row);
  }

  test("a set name keeps its receipt when a row loads above the field", async () => {
    identified();
    const act = service.act;
    service.act = (...action) => {
      shift("label");
      return act(...action);
    };
    const { effect, proof } = await set();
    expect(effect).toBe("verified");
    expect(proof).toEqual({ kind: "value", observed: name, fileNameField: true });
  });

  test("a shifted field has no receipt when two controls could be it, or none", async () => {
    identified();
    const act = service.act;
    service.act = (...action) => {
      shift("label");
      add("twin", "sheet", "text", parts.field!.name, { ...parts.field!, value: action[0].value });
      return act(...action);
    };
    expect((await set()).proof).toBeUndefined();
    identified();
    service.act = (...action) => {
      shift("label");
      Object.assign(parts.field!, boxAt(634, 360, 232, 26));
      return act(...action);
    };
    expect((await set()).proof).toBeUndefined();
  });

  test("an empty name can be filled while Save is still disabled", async () => {
    compact();
    parts.field!.value = "";
    parts.save!.state_flags = ["ax"];
    service.act = ({ text }) => {
      parts.field!.value = text;
      parts.save!.state_flags = ["ax", "enabled"];
    };
    expect((await type()).proof?.fileNameField).toBe(true);
  });

  test("a long name stays marked although its shown proof is cut", async () => {
    compact();
    const long = `${"a".repeat(240)}.txt`;
    const { proof } = await set("field", long);
    expect(proof).toEqual({
      kind: "value",
      observed: `${"a".repeat(200)}…`,
      fileNameField: true,
    });
  });

  /** Each leaves the action itself verified, so only the mark is lost. */
  const unproven: [string, () => void][] = [
    ["no sheet", () => (parts.sheet!.role = "pane")],
    ["another sheet", () => (parts.sheet!.name = "export settings")],
    ["a sheet outside a window", () => (parts.window!.role = "pane")],
    ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
    [
      "a document in the sheet",
      () => {
        parts.message!.role = "document";
        parts.field!.parent_index = parts.message!.element_index;
      },
    ],
    ["a missing parent", () => (parts.field!.parent_index = null)],
    ["a forward parent", () => (parts.field!.parent_index = parts.save!.element_index)],
    ["a cyclic parent", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
    ["no label", () => (parts.label!.name = null)],
    ["another label", () => (parts.label!.name = "Password:")],
    ["a longer label", () => (parts.label!.name = "Save As: password")],
    ["a label with other text", () => (parts.label!.value = "Password:")],
    ["an editable label", () => (parts.label!.semantic_actions = editable)],
    ["a page label", () => (parts.label!.parent_index = parts.page!.element_index)],
    ["a contradictory label", () => (parts.label!.description = "Password:")],
    ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
    ["a hidden label", () => parts.label!.state_flags.push("hidden")],
    ["a label above", () => Object.assign(parts.label!, boxAt(634, 316, 54, 18))],
    ["a label on the next row", () => Object.assign(parts.label!, boxAt(574, 354, 54, 18))],
    ["a label on the right", () => Object.assign(parts.label!, boxAt(870, 342, 30, 18))],
    ["a distant label", () => Object.assign(parts.label!, boxAt(540, 342, 54, 18))],
    ["two labels", () => add("twin", "sheet", "text", "Save As:", boxAt(574, 440, 54, 18))],
    [
      "a second text on the row",
      () => add("other", "sheet", "text", "Tags:", boxAt(600, 342, 20, 18)),
    ],
    ["a field that names itself", () => (parts.field!.name = "Password")],
    ["a field described otherwise", () => (parts.field!.description = "Tags")],
    ["a secure field", () => (parts.field!.name = "ax_role=AXSecureTextField")],
    ["another role", () => (parts.field!.role = "combo_box")],
    ["a hidden field", () => parts.field!.state_flags.push("hidden")],
    ["an invisible field", () => parts.field!.state_flags.push("invisible")],
    ["an offscreen field", () => parts.field!.state_flags.push("offscreen")],
    ["a disabled field", () => (parts.field!.state_flags = ["ax", "focused"])],
    ["a field without a box", () => (parts.field!.bounds = null)],
    ["a cut-off field", () => (service.size = { ...size, width: 800 })],
    ["a field that cannot be set", () => (parts.field!.semantic_actions = ["focus"])],
    ["truncated text", () => (parts.field!.text = { truncated: true })],
    ["no Save button", () => (parts.save!.name = "Upload")],
    ["a disabled Save button", () => (parts.save!.state_flags = ["ax"])],
    ["two Save buttons", () => add("twin", "sheet", "button", "Save", boxAt(640, 456, 76, 26))],
    ["a disabled Cancel button", () => (parts.cancel!.state_flags = ["ax"])],
    ["no Cancel button", () => (parts.cancel!.role = "text")],
    ["a page's buttons", () => (parts.save!.parent_index = parts.page!.element_index)],
  ];

  test.each(unproven)("%s is not marked", async (what, change) => {
    compact();
    change();
    if (what === "a cut-off field")
      service.screen = Buffer.from(await pixel.resize(800, 792).webp({ quality: 10 }).bytes());
    for (const act of [set, type]) {
      parts.field!.value = "old.txt";
      const { effect, proof } = await act();
      expect(effect).toBe("verified");
      expect(proof).toEqual({ kind: act === set ? "value" : "text", observed: name });
    }
  });

  test.each([
    ["the sheet", () => (parts.sheet!.name = "open")],
    ["the label", () => (parts.label!.name = "Tags:")],
    ["the Save button", () => (parts.save!.name = "Send")],
  ])("%s must match before and after", async (_what, change) => {
    compact();
    service.act = ({ value }) => {
      parts.field!.value = value;
      change();
    };
    expect((await set()).proof).toEqual({ kind: "value", observed: name });

    // The sheet that is right now was something else when the action was chosen.
    compact();
    const right = structuredClone(service.elements);
    change();
    service.act = ({ value }) => {
      right[parts.field!.element_index]!.value = value;
      service.elements = right;
    };
    expect((await set()).proof?.fileNameField).toBeUndefined();
  });

  test("a moved sheet is another sheet", async () => {
    compact();
    service.act = ({ value }) => {
      parts.field!.value = value;
      parts.sheet!.bounds = { ...parts.sheet!.bounds, x: 500 };
    };
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test("typing needs one clear focus", async () => {
    for (const key of ["tags", "pageText", "save"]) {
      compact();
      parts[key]!.state_flags.push("focused");
      expect((await type()).proof).toEqual({ kind: "text", observed: name });
    }
    compact();
    // Containers of the focused field can report the focus as well.
    for (const key of ["window", "sheet"]) parts[key]!.state_flags.push("focused");
    expect((await type()).proof?.fileNameField).toBe(true);
  });

  test("only the whole name counts", async () => {
    compact();
    service.act = ({ text }) => void (parts.field!.value += text);
    expect(await type(" copy")).toMatchObject({ effect: "verified" });
    expect((await type(" copy")).proof?.fileNameField).toBeUndefined();

    // These are equal enough for the action's own proof.
    service.act = () => void (parts.field!.value = "cafe\u0301");
    expect((await set("field", "caf\u00e9")).proof).toEqual({
      kind: "value",
      observed: "cafe\u0301",
    });
    service.act = () => {
      parts.field!.value = "35";
      parts.field!.numeric_value = { current: 35 };
    };
    expect((await set("field", "35.0")).proof).toEqual({ kind: "value", observed: "35" });
  });

  test.each(["", "two\nlines", "tab\tbed"])("%j is not a file name", async (value) => {
    compact();
    expect((await set("field", value)).proof).toEqual({ kind: "value", observed: value });
  });

  test("a contradictory readback is not marked", async () => {
    compact();
    service.act = ({ value }) => void (parts.field!.text = { content: value });
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test.each([
    ["mismatched", () => (parts.field!.value = "other.txt")],
    ["missing", () => (parts.field!.value = null)],
    ["withheld", () => (parts.field!.text = { content_suppressed: true })],
    ["protected", () => parts.field!.state_flags.push("password")],
  ])("a %s readback proves nothing", async (_what, change) => {
    for (const act of [set, type]) {
      compact();
      service.act = () => void change();
      expect((await act()).proof).toBeUndefined();
    }
  });

  test("an incomplete tree is not marked", async () => {
    compact();
    service.complete = false;
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test("other actions in the sheet are not marked", async () => {
    compact();
    parts.field!.state_flags = ["ax", "enabled"];
    service.act = () => void parts.field!.state_flags.push("focused");
    const { id } = await observe();
    const focus = { observation: id, element: parts.field!.element_index, operation: "focus" };
    expect(expectAction(await invoke("desktop_element", focus)).proof).toEqual({
      kind: "state",
      observed: "focused",
    });
  });

  describe("a dismissed panel", () => {
    beforeEach(() => {
      identified();
      service.act = () => void dismiss();
    });

    test.each<[string, string, object]>([
      ["a click", "desktop_click", {}],
      ["an explicit single left click", "desktop_click", { button: "left", clicks: 1 }],
      ["an activation", "desktop_element", { operation: "activate" }],
      ["a press", "desktop_element", { operation: "perform", action: "AXPress" }],
    ])("is reported after %s on Save, and proves nothing", async (_what, tool, args) => {
      parts.field!.value = "private-name.png";
      parts.field!.text = { content: "private-name.png" };
      const result = expectAction(await press(args, tool));
      const { observation, ...rest } = result;
      expect(rest).toEqual({
        kind: "action",
        action: result.action,
        completed: true,
        effect: "changed",
        filePanelSubmitted: "save",
      });
      expect(observation!.elements.some(({ role }) => role === "dialog")).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/private-name|OKButton|save-panel/u);
    });

    test("an alert it opens is quoted, and one that was already there is not", async () => {
      const question = "“Budget” already exists. Do you want to replace it?";
      service.act = () => {
        if (parts.alert) return;
        add("alert", "sheet", "dialog", "ax_role=AXSheet", boxAt(600, 320, 240, 160));
        add("question", "alert", "text", question, boxAt(610, 330, 200, 20));
        add("detail", "alert", "text", "Replacing it overwrites it.", boxAt(610, 350, 200, 20));
        add("replace", "alert", "button", "Replace", {
          ...boxAt(700, 440, 76, 26),
          semantic_actions: pressable,
        });
      };
      const asked = expectAction(await press());
      expect(asked.alertShown).toBe(`${question} Replacing it overwrites it.`);
      expect(asked).not.toHaveProperty("filePanelSubmitted");
      const again = await invoke("desktop_press_key", {
        observation: asked.observation!.id,
        key: "Tab",
      });
      expect(expectAction(again)).not.toHaveProperty("alertShown");
    });

    test("is reported after a native press", async () => {
      service.capabilities = [...service.capabilities, "mac.press"];
      const result = await press({ operation: "activate" }, "desktop_element");
      expect(service.actions()).toEqual([
        { kind: "press", element_index: parts.save!.element_index },
      ]);
      expect(expectAction(result).filePanelSubmitted).toBe("save");
    });

    test("is reported in the larger panel, over a page button at the same point", async () => {
      expanded();
      for (const [key, description] of Object.entries(described))
        parts[key]!.description = description;
      add("pageButton", "page", "button", "Export", {
        ...boxAt(1000, 670, 200, 60),
        semantic_actions: pressable,
      });
      expect(expectAction(await press()).filePanelSubmitted).toBe("save");
    });

    test.each<[string, string, object, string]>([
      ["a point", "desktop_click", { x: 848, y: 469 }, "save"],
      ["a right click", "desktop_click", { button: "right" }, "save"],
      ["a double click", "desktop_click", { clicks: 2 }, "save"],
      ["Return", "desktop_press_key", { key: "Return" }, "save"],
      ["a focus", "desktop_element", { operation: "focus" }, "save"],
      ["another action", "desktop_element", { operation: "perform", action: "AXShowMenu" }, "save"],
      ["Cancel", "desktop_click", {}, "cancel"],
      ["an activated Cancel", "desktop_element", { operation: "activate" }, "cancel"],
      ["the name field", "desktop_click", {}, "field"],
      ["the sheet", "desktop_click", {}, "sheet"],
    ])("is not reported after %s", async (_what, tool, args, key) => {
      const { id } = await observe();
      const aim = "x" in args || "key" in args ? {} : { element: parts[key]!.element_index };
      const result = expectAction(await invoke(tool, { observation: id, ...aim, ...args }));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => void]>([
      ["a hidden Save", () => parts.save!.state_flags.push("hidden")],
      ["an invisible Save", () => parts.save!.state_flags.push("invisible")],
      ["a secure Save", () => parts.save!.state_flags.push("password")],
      ["a disabled Save", () => (parts.save!.state_flags = ["ax"])],
      [
        "a disabled Save without a name",
        () => {
          parts.save!.state_flags = ["ax"];
          Object.assign(parts.field!, { value: "", text: { content: "" } });
        },
      ],
      ["a Save without a press", () => (parts.save!.semantic_actions = ["focus"])],
      ["an unidentified Save", () => (parts.save!.description = null)],
      ["another Save", () => (parts.save!.description = "ax_role=AXButton identifier=other")],
      ["an unidentified sheet", () => (parts.sheet!.description = null)],
      ["another sheet", () => (parts.sheet!.description = "ax_role=AXSheet identifier=other")],
      ["a Replace button", () => (parts.save!.name = "Replace")],
      ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
      ["a secure field", () => parts.field!.state_flags.push("password")],
      ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
      ["a page's Save", () => (parts.save!.parent_index = parts.page!.element_index)],
      ["a cyclic sheet", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
      ["two Save buttons", () => add("twin", "sheet", "button", "Save", boxAt(640, 456, 76, 26))],
      [
        "another button at the same point",
        () => add("cover", "sheet", "button", "Options", boxAt(800, 450, 100, 40)),
      ],
      [
        "a second sheet",
        () => add("second", "window", "dialog", "save", boxAt(535, 291, 370, 210)),
      ],
      ["a nested sheet", () => add("nested", "sheet", "dialog", "", boxAt(600, 320, 200, 100))],
      [
        "the sheet of an Open panel",
        () => {
          Object.assign(parts.sheet!, {
            name: "open",
            description: "ax_role=AXSheet identifier=open-panel",
          });
        },
      ],
      ["a partial tree", () => (service.complete = false)],
      ["a hidden window", () => (service.windows[0]!.hidden = true)],
    ])("is not reported with %s before", async (_what, change) => {
      change();
      service.act = () => {
        dismiss();
        service.complete = true;
        service.windows[0]!.hidden = false;
      };
      const result = expectAction(await press({}, "desktop_click"));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["the same sheet", () => parts.save!.state_flags.push("focused")],
      [
        "a Replace confirmation",
        () => {
          add("confirm", "sheet", "dialog", "", boxAt(600, 320, 200, 100));
          add("replace", "confirm", "button", "Replace", boxAt(620, 380, 76, 26));
        },
      ],
      [
        "another dialog",
        () => {
          dismiss();
          add("alert", "window", "dialog", "", boxAt(600, 320, 200, 100));
        },
      ],
      [
        "a dialog in the page",
        () => {
          dismiss();
          add("pageDialog", "page", "dialog", "Export", boxAt(600, 320, 200, 100));
        },
      ],
      ["a partial tree", () => (dismiss(), (service.complete = false))],
      ["an empty tree", () => (service.elements = [])],
      ["no window", () => (service.windows = service.windows.slice(1))],
      ["a hidden window", () => (dismiss(), (service.windows[0]!.hidden = true))],
      ["a failed window list", () => (dismiss(), service.windows.push({ window_id: 9 }))],
      ["a failed readback", () => (dismiss(), (service.capture = () => "hang_up"))],
      ["a reused window id", () => (dismiss(), (service.windows[0]!.app_id = "com.example.Other"))],
    ])("is not reported with %s afterwards", async (_what, change) => {
      service.act = () => void change();
      expect(expectAction(await press())).not.toHaveProperty("filePanelSubmitted");
    });

    test.each([
      ["a page button", "page", "button", "Save"],
      ["a text", "sheet", "text", "Save"],
      ["a button with another label", "sheet", "button", "Options"],
    ])("is not reported for %s that resembles Save", async (_what, parent, role, label) => {
      add("twin", parent, role, label, {
        ...boxAt(560, 456, 76, 26),
        description: described.save,
        semantic_actions: pressable,
      });
      const closed = service.elements.slice(parts.sheet!.element_index);
      expect(expectAction(await press({}, "desktop_click", "twin"))).not.toHaveProperty(
        "filePanelSubmitted",
      );

      // The panel itself is sound, so only the choice of button made the difference.
      service.elements = [...service.elements, ...closed];
      expect(expectAction(await press()).filePanelSubmitted).toBe("save");
    });

    test("is not reported when delivery is uncertain", async () => {
      service.act = () => {
        dismiss();
        return "hang_up";
      };
      const result = expectAction(await press());
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test("is not reported for a spent observation or a sheet that left before input", async () => {
      const { id } = await observe();
      const save = { observation: id, element: parts.save!.element_index };
      await observe();
      expect(await invoke("desktop_click", save)).toMatchObject({ code: "StaleObservation" });

      const { id: current } = await observe();
      dismiss();
      service.newest = "";
      const refused = await invoke("desktop_click", { ...save, observation: current });
      expect(refused).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(refused).not.toHaveProperty("filePanelSubmitted");
    });

    test("does not loosen the guard on repeated presses", async () => {
      service.act = () => void (parts.save!.state_flags = ["ax", "enabled", "focused"]);
      const first = expectAction(await press());
      expect(first.buttonStillVisible).toBe(true);
      expect(first).not.toHaveProperty("filePanelSubmitted");
      expect(await press()).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
    });
  });

  describe("a dismissed Open panel", () => {
    /** The sheet and both buttons as Sky CUA 0.12.14 reported them. The rest is synthetic. */
    beforeEach(async () => {
      service.size = { width: 1440, height: 791 };
      service.screen = Buffer.from(await pixel.resize(1440, 791).webp({ quality: 10 }).bytes());
      parts = {};
      service.elements = [];
      add("window", null, "window", "Drawing", {
        ...boxAt(0, 0, 1440, 791),
        description: "ax_role=AXWindow subrole=AXStandardWindow",
      });
      add("page", "window", "document", "Drawing", boxAt(0, 88, 1440, 703));
      add("sheet", "window", "dialog", "open", {
        ...boxAt(280, 171, 880, 448),
        description: "ax_role=AXSheet identifier=open-panel",
        state_flags: [],
      });
      add("files", "sheet", "table", "Files", boxAt(440, 220, 720, 340));
      add("file", "files", "text", "private-name.png", {
        ...boxAt(460, 240, 300, 18),
        state_flags: ["enabled", "selected"],
      });
      add("cancel", "sheet", "button", "Cancel", {
        ...boxAt(983, 574, 76, 26),
        description: described.cancel,
        state_flags: ["enabled"],
        semantic_actions: ["click"],
      });
      add("open", "sheet", "button", "Open", {
        ...boxAt(1065, 574, 76, 26),
        description: described.save,
        state_flags: ["enabled"],
        semantic_actions: ["click"],
      });
      service.act = () => void dismiss();
    });

    test.each<[string, string, object]>([
      ["a click", "desktop_click", {}],
      ["an activation", "desktop_element", { operation: "activate" }],
      ["a press", "desktop_element", { operation: "perform", action: "AXPress" }],
    ])("is reported after %s on Open, and proves nothing", async (_what, tool, args) => {
      const result = expectAction(await pressOpen(args, tool));
      const { observation, ...rest } = result;
      expect(rest).toEqual({
        kind: "action",
        action: result.action,
        completed: true,
        effect: "changed",
        filePanelSubmitted: "open",
      });
      expect(observation!.elements.some(({ role }) => role === "dialog")).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/private-name|OKButton|open-panel/u);
    });

    test("is reported whatever its fields hold, and over a page button", async () => {
      add("search", "sheet", "text", "Search", {
        ...boxAt(900, 185, 200, 26),
        value: "private-name",
        semantic_actions: editable,
      });
      add("pageButton", "page", "button", "Open", {
        ...boxAt(1000, 560, 200, 60),
        semantic_actions: pressable,
      });
      expect(expectAction(await pressOpen()).filePanelSubmitted).toBe("open");
    });

    test.each<[string, string, object, string]>([
      ["a point", "desktop_click", { x: 1103, y: 587 }, "open"],
      ["a right click", "desktop_click", { button: "right" }, "open"],
      ["a double click", "desktop_click", { clicks: 2 }, "open"],
      ["Return", "desktop_press_key", { key: "Return" }, "open"],
      ["a focus", "desktop_element", { operation: "focus" }, "open"],
      ["Cancel", "desktop_click", {}, "cancel"],
      ["an activated Cancel", "desktop_element", { operation: "activate" }, "cancel"],
      ["a file", "desktop_click", {}, "file"],
      ["the sheet", "desktop_click", {}, "sheet"],
    ])("is not reported after %s", async (_what, tool, args, key) => {
      const { id } = await observe();
      const aim = "x" in args || "key" in args ? {} : { element: parts[key]!.element_index };
      const result = expectAction(await invoke(tool, { observation: id, ...aim, ...args }));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["nothing selected, so a disabled Open", () => (parts.open!.state_flags = [])],
      ["a hidden Open", () => parts.open!.state_flags.push("hidden")],
      ["a protected Open", () => parts.open!.state_flags.push("password")],
      ["an Open without a press", () => (parts.open!.semantic_actions = ["focus"])],
      ["an unidentified Open", () => (parts.open!.description = null)],
      ["another Open", () => (parts.open!.description = "ax_role=AXButton identifier=other")],
      ["a Save button", () => (parts.open!.name = "Save")],
      ["an unnamed Open", () => (parts.open!.name = "")],
      ["an Open with a value", () => (parts.open!.value = "1")],
      ["an Open with withheld text", () => (parts.open!.text = { content_suppressed: true })],
      [
        "an Open deeper in the sheet",
        () => (parts.open!.parent_index = parts.files!.element_index),
      ],
      ["a page's Open", () => (parts.open!.parent_index = parts.page!.element_index)],
      ["an Open outside the sheet", () => Object.assign(parts.open!, boxAt(1200, 574, 76, 26))],
      ["a disabled Cancel", () => (parts.cancel!.state_flags = [])],
      ["a hidden Cancel", () => parts.cancel!.state_flags.push("hidden")],
      ["an unidentified Cancel", () => (parts.cancel!.description = null)],
      ["a Cancel at the same point", () => (parts.cancel!.bounds = parts.open!.bounds)],
      ["two Open buttons", () => add("twin", "sheet", "button", "Open", boxAt(700, 574, 76, 26))],
      [
        "two buttons with Open's identifier",
        () =>
          add("twin", "sheet", "button", "Options", {
            ...boxAt(700, 574, 76, 26),
            description: described.save,
          }),
      ],
      [
        "two Cancel buttons",
        () =>
          add("twin", "sheet", "button", "Cancel", {
            ...boxAt(700, 574, 76, 26),
            description: described.cancel,
          }),
      ],
      [
        "a button over Open",
        () => add("cover", "sheet", "button", "Options", boxAt(1060, 570, 90, 40)),
      ],
      ["an unidentified sheet", () => (parts.sheet!.description = null)],
      ["another sheet", () => (parts.sheet!.description = "ax_role=AXSheet identifier=other")],
      ["the sheet of a Save panel", () => (parts.sheet!.description = described.sheet)],
      ["a sheet with another name", () => (parts.sheet!.name = "Choose")],
      ["a sheet with a value", () => (parts.sheet!.value = "open")],
      ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
      [
        "a sheet cut off by the image",
        () => Object.assign(parts.sheet!, boxAt(280, 400, 880, 448)),
      ],
      ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
      ["a sheet without a window", () => (parts.sheet!.parent_index = null)],
      ["a cyclic sheet", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
      ["a second sheet", () => add("second", "window", "dialog", "", boxAt(535, 291, 370, 210))],
      ["a nested sheet", () => add("nested", "sheet", "dialog", "", boxAt(600, 320, 200, 100))],
      ["an unidentified window", () => (parts.window!.description = null)],
      [
        "a window of another kind",
        () => (parts.window!.description = "ax_role=AXWindow subrole=AXDialog"),
      ],
      ["a concealed window", () => parts.window!.state_flags.push("invisible")],
      ["a partial tree", () => (service.complete = false)],
      ["a hidden window", () => (service.windows[0]!.hidden = true)],
    ])("is not reported with %s before", async (_what, change) => {
      change();
      service.act = () => {
        dismiss();
        service.complete = true;
        service.windows[0]!.hidden = false;
      };
      const result = expectAction(await pressOpen());
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["the same sheet", () => parts.open!.state_flags.push("focused")],
      [
        "a confirmation",
        () => {
          add("confirm", "sheet", "dialog", "", boxAt(600, 320, 200, 100));
          add("replace", "confirm", "button", "Open", boxAt(620, 380, 76, 26));
        },
      ],
      [
        "another dialog",
        () => {
          dismiss();
          add("alert", "window", "dialog", "", boxAt(600, 320, 200, 100));
        },
      ],
      ["a partial tree", () => (dismiss(), (service.complete = false))],
      ["an empty tree", () => (service.elements = [])],
      ["no window", () => (service.windows = service.windows.slice(1))],
      ["a hidden window", () => (dismiss(), (service.windows[0]!.hidden = true))],
      ["a failed window list", () => (dismiss(), service.windows.push({ window_id: 9 }))],
      ["a failed readback", () => (dismiss(), (service.capture = () => "hang_up"))],
      ["a reused window id", () => (dismiss(), (service.windows[0]!.app_id = "com.example.Other"))],
    ])("is not reported with %s afterwards", async (_what, change) => {
      service.act = () => void change();
      expect(expectAction(await pressOpen())).not.toHaveProperty("filePanelSubmitted");
    });

    test("is not reported when delivery is uncertain", async () => {
      service.act = () => {
        dismiss();
        return "hang_up";
      };
      const result = expectAction(await pressOpen());
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });
  });
});
