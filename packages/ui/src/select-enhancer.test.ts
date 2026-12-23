import { afterEach, describe, expect, mock, test } from "bun:test";

class FakeClassList {
  readonly values = new Set<string>();

  add(...names: string[]) {
    for (const name of names) this.values.add(name);
  }
}

class FakeMount {
  className = "";
}

class FakeLabel {
  htmlFor = "";
  readonly classList = new FakeClassList();
}

class FakeSelect {
  readonly dataset: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly events: Event[] = [];
  readonly listeners = new Map<string, Set<EventListener>>();
  tabIndex = 0;
  id = "settings";
  value = "one";
  disabled = false;
  options: Array<{ value: string; label: string; disabled: boolean }> = [
    { value: "one", label: "One", disabled: false },
  ];
  readonly attributes = new Map<string, string>();
  readonly inserted: FakeMount[] = [];

  constructor(readonly label: FakeLabel | null = new FakeLabel()) {}

  closest(selector: string) {
    return selector === "label" ? this.label : null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  after(node: FakeMount) {
    this.inserted.push(node);
  }

  dispatchEvent(event: Event) {
    this.events.push(event);
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }

  addEventListener(type: string, listener: EventListener) {
    const listeners = this.listeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }
}

class FakeDocument {
  readonly createdMounts: FakeMount[] = [];

  createElement(tagName: string) {
    if (tagName !== "span") throw new Error(`Unexpected element: ${tagName}`);
    const mount = new FakeMount();
    this.createdMounts.push(mount);
    return mount;
  }
}

class FakeRoot {
  selector = "";

  constructor(private readonly selects: FakeSelect[]) {}

  querySelectorAll<T>(selector: string) {
    this.selector = selector;
    return this.selects as T[];
  }
}

const createdRoots: FakeMount[] = [];
const renderedElements: unknown[] = [];

mock.module("react-dom/client", () => ({
  createRoot(mount: FakeMount) {
    createdRoots.push(mount);
    return {
      render(element: unknown) {
        renderedElements.push(element);
      },
    };
  },
}));

const { EMPTY_SELECT_OPTION_VALUE, decodeRadixSelectValue, encodeRadixSelectValue } =
  await import("./select-field.tsx");
const {
  enhanceNativeSelect,
  enhanceNativeSelects,
  observeNativeSelect,
  readNativeSelectState,
  refreshEnhancedSelect,
  selectKind,
} = await import("./select-enhancer.tsx");

const runtime = globalThis as unknown as Record<string, unknown>;
let originalDocument: unknown;
let originalMutationObserver: unknown;

afterEach(() => {
  createdRoots.length = 0;
  renderedElements.length = 0;
  if (originalDocument === undefined) {
    delete runtime.document;
  } else {
    runtime.document = originalDocument;
  }
  originalDocument = undefined;
  if (originalMutationObserver === undefined) {
    delete runtime.MutationObserver;
  } else {
    runtime.MutationObserver = originalMutationObserver;
  }
  originalMutationObserver = undefined;
});

describe("native select enhancement", () => {
  test("hides the source, mounts one root, and associates its label with the trigger", () => {
    const document = new FakeDocument();
    const select = new FakeSelect();
    originalDocument = runtime.document;
    runtime.document = document;

    enhanceNativeSelect(select as unknown as HTMLSelectElement);

    expect(select.classList.values).toEqual(new Set(["ui-native-select-source"]));
    expect(select.tabIndex).toBe(-1);
    expect(select.getAttribute("aria-hidden")).toBe("true");
    expect(select.label?.htmlFor).toBe("settings-trigger");
    expect(select.label?.classList.values).toEqual(new Set(["ui-select-field"]));
    expect(document.createdMounts).toHaveLength(1);
    expect(document.createdMounts[0]?.className).toBe("ui-select-mount");
    expect(select.inserted).toEqual(document.createdMounts);
    expect(createdRoots).toEqual(document.createdMounts);
    expect(renderedElements).toHaveLength(1);
    expect((renderedElements[0] as { props: { triggerId: string } }).props.triggerId).toBe(
      "settings-trigger",
    );
  });

  test("chooses a presentation from the settings ID, unless the select names its own", () => {
    const kindOf = (id: string, declared?: string) => {
      const select = new FakeSelect();
      select.id = id;
      if (declared) select.dataset.selectKind = declared;
      return selectKind(select as unknown as HTMLSelectElement);
    };

    expect(kindOf("settings-voice")).toBe("voice");
    expect(kindOf("settings-phone-outbound-voice")).toBe("voice");
    expect(kindOf("settings-phone-inbound-persona")).toBe("persona");
    expect(kindOf("settings-speech-eagerness")).toBe("pacing");
    expect(kindOf("settings-phone-audio-backend")).toBe("list");
    expect(kindOf("", "voice")).toBe("voice");
    expect(kindOf("settings-voice", "list")).toBe("list");
    expect(kindOf("settings-voice", "unknown")).toBe("voice");
  });

  test("is idempotent when an already enhanced source is visited again", () => {
    const document = new FakeDocument();
    const select = new FakeSelect();
    originalDocument = runtime.document;
    runtime.document = document;

    enhanceNativeSelect(select as unknown as HTMLSelectElement);
    enhanceNativeSelect(select as unknown as HTMLSelectElement);

    expect(document.createdMounts).toHaveLength(1);
    expect(createdRoots).toHaveLength(1);
    expect(renderedElements).toHaveLength(1);
  });

  test("enhances each native select returned by a root", () => {
    const document = new FakeDocument();
    const selects = [new FakeSelect(), new FakeSelect()];
    const root = new FakeRoot(selects);
    originalDocument = runtime.document;
    runtime.document = document;

    enhanceNativeSelects(root as unknown as ParentNode);

    expect(root.selector).toBe("select");
    expect(document.createdMounts).toHaveLength(2);
    expect(createdRoots).toHaveLength(2);
    expect(renderedElements).toHaveLength(2);
    expect(selects.every((select) => select.dataset.enhancedSelect === "true")).toBe(true);
  });

  test("refresh dispatches the private refresh event", () => {
    const select = new FakeSelect();

    refreshEnhancedSelect(select as unknown as HTMLSelectElement);

    expect(select.events).toHaveLength(1);
    expect(select.events[0]?.type).toBe("overseer-select-refresh");
  });

  test("the mounted observer refreshes source state and removes its listeners on cleanup", () => {
    const select = new FakeSelect();
    let disconnected = false;
    originalMutationObserver = runtime.MutationObserver;
    runtime.MutationObserver = class {
      observe() {}
      disconnect() {
        disconnected = true;
      }
    };
    const states: unknown[] = [];
    const cleanup = observeNativeSelect(select as unknown as HTMLSelectElement, (state) =>
      states.push(state),
    );
    expect(select.listeners.get("overseer-select-refresh")?.size).toBe(1);

    select.value = "two";
    select.disabled = true;
    select.options = [
      { value: "one", label: "One", disabled: false },
      { value: "two", label: "Two", disabled: false },
    ];
    refreshEnhancedSelect(select as unknown as HTMLSelectElement);

    expect(states).toEqual([
      {
        value: "two",
        disabled: true,
        options: [
          { value: "one", label: "One", disabled: false },
          { value: "two", label: "Two", disabled: false },
        ],
      },
    ]);
    cleanup();
    expect(disconnected).toBe(true);
    expect(select.listeners.get("overseer-select-refresh")?.size).toBe(0);
    expect(select.listeners.get("change")?.size).toBe(0);
  });

  test("preserves empty-string native option selection and encodes/decodes safely for Radix Select", () => {
    const select = new FakeSelect();
    select.value = "";
    select.options = [
      { value: "", label: "None", disabled: false },
      { value: "dev-1", label: "Galaxy S26 Ultra", disabled: false },
    ];

    expect(readNativeSelectState(select as unknown as HTMLSelectElement)).toEqual({
      value: "",
      disabled: false,
      options: [
        { value: "", label: "None", disabled: false },
        { value: "dev-1", label: "Galaxy S26 Ultra", disabled: false },
      ],
    });
    expect(encodeRadixSelectValue("")).toBe(EMPTY_SELECT_OPTION_VALUE);
    expect(encodeRadixSelectValue("")).not.toBe("");
    expect(decodeRadixSelectValue(EMPTY_SELECT_OPTION_VALUE)).toBe("");
    expect(encodeRadixSelectValue("dev-1")).toBe("dev-1");
    expect(decodeRadixSelectValue("dev-1")).toBe("dev-1");

    select.value = "missing";
    expect(readNativeSelectState(select as unknown as HTMLSelectElement).value).toBeUndefined();
  });
});
