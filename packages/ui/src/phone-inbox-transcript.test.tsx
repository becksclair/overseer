import type { PhoneInboxItem, PhoneLineTranscriptEntry } from "@overseer/protocol";
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PhoneInboxItemCard, type PhoneInboxItemCardProps } from "./phone-inbox.tsx";

const FUTURE = "2099-01-01T00:00:00.000Z";

function makeTranscript(count: number): PhoneLineTranscriptEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `turn-${index + 1}`,
    role: index % 2 === 0 ? ("caller" as const) : ("assistant" as const),
    text: `Turn ${index + 1} placeholder.`,
    createdAt: "2026-12-19T10:01:00.000Z",
    sequence: index + 1,
  }));
}

function makeItem(entries: PhoneLineTranscriptEntry[]): PhoneInboxItem {
  return {
    itemId: "inbox-long-transcript",
    kind: "call_summary",
    priority: "normal",
    state: "unread",
    errandId: "errand-long",
    callSessionId: "call-long",
    sessionId: "session-long",
    title: "Taller Norte — confirmed",
    summary: "Confirmed.",
    lockScreenSummary: "Phone errand confirmed",
    scrubbedTranscript: entries,
    actions: [],
    deepLink: "overseer://phone-inbox/inbox-long-transcript",
    createdAt: "2026-12-19T10:01:00.000Z",
    updatedAt: "2026-12-19T10:01:10.000Z",
    expiresAt: FUTURE,
    dedupeKey: "phone-inbox:long",
  };
}

type NodeProps = Record<string, any>;
type Node = React.ReactElement<NodeProps>;

const isElement = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && "props" in value;

function* elements(node: unknown): Generator<Node> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
    return;
  }
  if (!isElement(node)) return;
  yield node;
  yield* elements(node.props.children);
}

function hasClass(node: Node, className: string): boolean {
  const value = node.props.className;
  return typeof value === "string" && value.split(/\s+/).includes(className);
}

function findElement(node: unknown, className: string): Node {
  for (const element of elements(node)) {
    if (hasClass(element, className)) return element;
  }
  throw new Error(`No element with class ${className}`);
}

function findElements(node: unknown, className: string): Node[] {
  const found: Node[] = [];
  for (const element of elements(node)) {
    if (hasClass(element, className)) found.push(element);
  }
  return found;
}

const reactInternals = (React as unknown as Record<string, { H: unknown }>)[
  "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"
]!;

function createItemHarness(item: PhoneInboxItem) {
  let props: PhoneInboxItemCardProps = { item };
  const cellsByType = new Map<unknown, unknown[]>();
  let activeCells: unknown[] = [];
  let cursor = 0;
  let tree: React.ReactNode = null;

  const dispatcher = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void] {
      const cells = activeCells;
      const slot = cursor++;
      if (!(slot in cells)) {
        cells[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const set = (next: T | ((previous: T) => T)) => {
        cells[slot] =
          typeof next === "function" ? (next as (previous: T) => T)(cells[slot] as T) : next;
      };
      return [cells[slot] as T, set];
    },
    useRef<T>(initial: T) {
      const cells = activeCells;
      const slot = cursor++;
      if (!(slot in cells)) cells[slot] = { current: initial };
      return cells[slot] as { current: T };
    },
    useId() {
      return "phone-inbox-transcript-test";
    },
    useEffect() {
      // Static expiration effects are not needed for transcript reveal checks.
    },
  };

  const expand = (node: React.ReactNode): React.ReactNode => {
    if (Array.isArray(node)) return node.map((child) => expand(child));
    if (!isElement(node)) return node;
    if (typeof node.type === "function") {
      const component = node.type as (componentProps: NodeProps) => React.ReactNode;
      if (!cellsByType.has(component)) cellsByType.set(component, []);
      const previousCells = activeCells;
      const previousCursor = cursor;
      const previousHook = reactInternals.H;
      activeCells = cellsByType.get(component)!;
      cursor = 0;
      reactInternals.H = dispatcher;
      try {
        return expand(component(node.props));
      } finally {
        reactInternals.H = previousHook;
        activeCells = previousCells;
        cursor = previousCursor;
      }
    }
    if ("children" in node.props) {
      return Array.isArray(node.props.children)
        ? React.cloneElement(
            node,
            {},
            ...node.props.children.map((child: unknown) => expand(child as React.ReactNode)),
          )
        : React.cloneElement(node, {}, expand(node.props.children));
    }
    return node;
  };

  const render = () => {
    tree = expand(React.createElement(PhoneInboxItemCard, props));
  };

  render();

  const harness = {
    markup: () => renderToStaticMarkup(tree),
    element: (className: string) => findElement(tree, className),
    elements: (className: string) => findElements(tree, className),
    pressEarlier() {
      harness.element("phone-inbox__transcript-earlier").props.onClick();
      render();
    },
    setProps(next: Partial<PhoneInboxItemCardProps>) {
      props = { ...props, ...next };
      render();
    },
    render,
  };

  return harness;
}

describe("phone inbox long transcript reveal", () => {
  test("initially renders a bounded latest window including the final correction", () => {
    const entries = makeTranscript(250);
    entries[247] = {
      ...entries[247]!,
      text: "Corrección final: confirmación REF-9942, total 52,50 €.",
    };
    entries[248] = {
      ...entries[248]!,
      text: "Confirmado, anoto referencia REF-9942 y total 52,50 €.",
    };
    const longText = "🚲 café ".repeat(1000);
    entries[249] = { ...entries[249]!, text: longText };

    const harness = createItemHarness(makeItem(entries));
    const html = harness.markup();

    expect(html).toContain("Scrubbed transcript (250)");
    expect(html).toContain("Corrección final: confirmación REF-9942, total 52,50 €.");
    expect(html).toContain("Confirmado, anoto referencia REF-9942 y total 52,50 €.");
    expect(html).toContain(longText.trim());
    expect(html).not.toContain("Turn 1 placeholder.");
    expect(html).not.toContain("Turn 100 placeholder.");
    expect(harness.elements("phone-inbox__turn").length).toBeLessThan(250);
    expect(harness.elements("phone-inbox__turn").length).toBeGreaterThan(0);
    expect(harness.markup()).toContain("Showing latest");
    expect(harness.element("phone-inbox__transcript-earlier").props.children).toBeDefined();
  });

  test("progressively reveals earlier entries in bounded batches until all are visible", () => {
    const entries = makeTranscript(250);
    const harness = createItemHarness(makeItem(entries));
    const initialCount = harness.elements("phone-inbox__turn").length;
    expect(initialCount).toBeLessThan(250);
    expect(initialCount).toBeGreaterThan(0);
    expect(harness.markup()).not.toContain("Turn 1 placeholder.");
    expect(harness.markup()).toContain("Turn 250 placeholder.");

    harness.pressEarlier();
    const secondCount = harness.elements("phone-inbox__turn").length;
    expect(secondCount).toBeGreaterThan(initialCount);
    expect(secondCount).toBeLessThan(250);
    expect(secondCount - initialCount).toBe(initialCount);

    let previousCount = secondCount;
    while (harness.elements("phone-inbox__transcript-earlier").length > 0) {
      harness.pressEarlier();
      const currentCount = harness.elements("phone-inbox__turn").length;
      expect(currentCount).toBeGreaterThan(previousCount);
      expect(currentCount - previousCount).toBeLessThanOrEqual(initialCount);
      previousCount = currentCount;
      if (previousCount > 1000) throw new Error("Reveal loop did not converge");
    }

    expect(harness.elements("phone-inbox__turn").length).toBe(250);
    expect(harness.markup()).toContain("Turn 1 placeholder.");
    expect(harness.markup()).toContain("Turn 250 placeholder.");
    expect(harness.elements("phone-inbox__transcript-earlier").length).toBe(0);
  });
});
