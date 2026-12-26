import { mock } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

type NodeProps = Record<string, any>;
export type RenderedElement = React.ReactElement<NodeProps>;
type Update<T> = T | ((previous: T) => T);

export const isElement = (value: unknown): value is RenderedElement =>
  typeof value === "object" && value !== null && "type" in value && "props" in value;

export function* elementTree(node: unknown): Generator<RenderedElement> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elementTree(child);
    return;
  }
  if (!isElement(node)) return;
  yield node;
  yield* elementTree(node.props.children);
}

export function findElements(node: unknown, className: string): RenderedElement[] {
  return [...elementTree(node)].filter(({ props }) => {
    const value = props.className;
    return typeof value === "string" && value.split(/\s+/).includes(className);
  });
}

export function findElement(node: unknown, className: string): RenderedElement {
  const [element] = findElements(node, className);
  if (!element) throw new Error(`No element with class ${className}`);
  return element;
}

/** Let handlers that awaited a settled promise finish. */
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const reactInternals = (React as unknown as Record<string, { H: unknown }>)[
  // React 19 keeps the active hook dispatcher here and exposes no public test renderer to borrow.
  "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"
]!;

/**
 * Run a component's own state and handlers without a DOM. Only the rendering host is stubbed:
 * effects run only with `effects`, and never clean up. With `nested`, components inside it keep
 * state too, one set per type, except those in `whole`, which need more of React than this has.
 */
export function mountComponent<P extends object>(
  component: (props: P) => React.ReactNode,
  initialProps: P,
  {
    nested = false,
    effects = false,
    whole = [],
  }: { nested?: boolean; effects?: boolean; whole?: readonly unknown[] } = {},
) {
  let props = initialProps;
  let tree: React.ReactNode = null;
  let cells: unknown[] = [];
  let cursor = 0;
  let pending: (() => unknown)[] = [];
  const cellsByType = new Map<unknown, unknown[]>();

  const dispatcher = {
    useState<T>(initial: T | (() => T)): [T, (next: Update<T>) => void] {
      const own = cells;
      const slot = cursor++;
      if (!(slot in own)) {
        own[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      return [
        own[slot] as T,
        (next) => {
          own[slot] =
            typeof next === "function" ? (next as (previous: T) => T)(own[slot] as T) : next;
        },
      ];
    },
    useRef<T>(initial: T) {
      const slot = cursor++;
      if (!(slot in cells)) cells[slot] = { current: initial };
      return cells[slot] as { current: T };
    },
    useMemo<T>(make: () => T, deps: unknown[]): T {
      const slot = cursor++;
      const last = cells[slot] as { deps: unknown[]; value: T } | undefined;
      if (last && deps.every((value, index) => Object.is(value, last.deps[index])))
        return last.value;
      const value = make();
      cells[slot] = { deps, value };
      return value;
    },
    useCallback: <T>(handler: T, deps: unknown[]): T => dispatcher.useMemo(() => handler, deps),
    useSyncExternalStore<T>(watch: (changed: () => void) => () => void, read: () => T): T {
      const slot = cursor++;
      if (!(slot in cells)) cells[slot] = watch(() => {});
      return read();
    },
    useId: () => "component-under-test",
    useEffectEvent: <T>(handler: T) => handler,
    useLayoutEffect(run: () => unknown, deps?: unknown[]) {
      dispatcher.useEffect(run, deps);
    },
    useEffect(run: () => unknown, deps?: unknown[]) {
      if (!effects) return;
      const previous = cells[cursor] as unknown[] | undefined;
      cells[cursor++] = deps;
      if (!deps || !previous || deps.some((value, index) => !Object.is(value, previous[index]))) {
        pending.push(run);
      }
    },
  };

  const call = <Q>(type: (props: Q) => React.ReactNode, ownProps: Q): React.ReactNode => {
    const previous = { cells, cursor, hooks: reactInternals.H };
    if (!cellsByType.has(type)) cellsByType.set(type, []);
    cells = cellsByType.get(type)!;
    cursor = 0;
    reactInternals.H = dispatcher;
    try {
      const rendered = type(ownProps);
      return nested ? expand(rendered) : rendered;
    } finally {
      ({ cells, cursor } = previous);
      reactInternals.H = previous.hooks;
    }
  };

  const expand = (node: React.ReactNode): React.ReactNode => {
    if (Array.isArray(node)) return node.map(expand);
    if (!isElement(node)) return node;
    if (whole.includes(node.type)) return node;
    if (typeof node.type === "function") {
      if (node.type.prototype?.isReactComponent) {
        const type = node.type as new (props: NodeProps) => React.Component;
        return expand(new type(node.props).render());
      }
      return call(node.type as (props: NodeProps) => React.ReactNode, node.props);
    }
    if (!("children" in node.props)) return node;
    const children = node.props.children;
    return Array.isArray(children)
      ? React.cloneElement(node, {}, ...children.map(expand))
      : React.cloneElement(node, {}, expand(children));
  };

  const render = () => {
    tree = call(component, props);
    const due = pending;
    pending = [];
    for (const run of due) run();
  };
  render();

  return {
    tree: () => tree,
    markup: () => renderToStaticMarkup(tree),
    element: (className: string) => findElement(tree, className),
    elements: (className: string) => findElements(tree, className),
    hasElement: (className: string) => findElements(tree, className).length > 0,
    setProps(next: Partial<P>) {
      props = { ...props, ...next };
      render();
    },
    /** Call one of an element's handlers the way the browser would, then render again. */
    fire(element: string | RenderedElement, handler: string, event?: unknown) {
      const target = typeof element === "string" ? findElement(tree, element) : element;
      target.props[handler](event);
      render();
    },
    render,
    settle,
  };
}

/**
 * Record the roots an imperative `mount…` helper creates, since this package runs without a DOM.
 * Every `render()` and `unmount()` stays observable. Import the module under test after this.
 */
export function recordRoots() {
  type RecordedRoot = {
    nodes: RenderedElement[];
    unmounted: boolean;
    render(node: RenderedElement): void;
    unmount(): void;
  };
  let roots: RecordedRoot[] = [];
  mock.module("react-dom/client", () => ({
    createRoot() {
      const root: RecordedRoot = {
        nodes: [],
        unmounted: false,
        render(node) {
          root.nodes.push(node);
        },
        unmount() {
          root.unmounted = true;
        },
      };
      roots.push(root);
      return root;
    },
  }));

  const last = () => {
    const root = roots.at(-1);
    if (!root) throw new Error("The mount helper did not create a root");
    return root;
  };
  const lastElement = () => {
    const element = last().nodes.at(-1);
    if (!element) throw new Error("The mounted component never rendered");
    return element;
  };
  return {
    last,
    lastElement,
    count: () => roots.length,
    reset() {
      roots = [];
    },
  };
}
