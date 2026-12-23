type Detent = "closed" | "open" | "maximized";

/**
 * `sheet` is the idle drawer with its composer peek. `call` is the phone sheet during a call: a
 * closed grip or a full conversation under the compact call header. `split` keeps the conversation
 * beside the call, so it has no grip or detents.
 */
export type DrawerMode = "sheet" | "call" | "split";
export type DrawerAttention = "question" | "review";

const detents: readonly Detent[] = ["closed", "open", "maximized"];
const callDetents: readonly Detent[] = ["closed", "open"];
const attentionLabels: Record<DrawerAttention, string> = {
  question: "Answer question",
  review: "Review request",
};

export function snapDrawer(
  start: Detent,
  delta: number,
  heights: Record<Detent, number>,
  points: readonly Detent[] = detents,
): Detent {
  if (Math.abs(delta) < 20) return start;
  const height = heights[start] + delta;
  const candidates = points.filter((point) =>
    delta > 0 ? heights[point] > heights[start] : heights[point] < heights[start],
  );
  return candidates.reduce<Detent>(
    (nearest, point) =>
      Math.abs(heights[point] - height) < Math.abs(heights[nearest] - height) ? point : nearest,
    candidates[0] ?? start,
  );
}

export function mountChatDrawer(
  panel: HTMLElement,
  grip: HTMLButtonElement,
  feed: HTMLElement,
  header: HTMLElement,
  onOpen: (open: boolean) => void,
  options: {
    /** The visible words on the closed call grip. */
    label?: HTMLElement;
    /** Height of the compact call header above an open call drawer. */
    callHeadHeight?: () => number;
    /** Runs a call drawer change, so the call field can animate from its previous layout. */
    animateCall?: (apply: () => void) => void;
  } = {},
) {
  let mode: DrawerMode = "sheet";
  let detent: Detent = "closed";
  let attention: DrawerAttention | undefined;
  let closedHeight = 0;
  let drag: { id: number; y: number; start: number; heights: Record<Detent, number> } | undefined;
  let suppressClick = false;

  const points = () => (mode === "call" ? callDetents : detents);

  const isHeightTransitioning = () =>
    panel.getAnimations?.().some((animation) => animation.playState === "running") ?? false;

  const syncClosedHeight = () => {
    if (
      mode !== "split" &&
      detent === "closed" &&
      !panel.style.height &&
      panel.offsetHeight > 0 &&
      !isHeightTransitioning()
    ) {
      closedHeight = panel.offsetHeight;
    }
  };

  const measureClosedHeight = () => {
    syncClosedHeight();
    if (closedHeight > 0) return closedHeight;
    if (mode === "call") return grip.offsetHeight;
    const composer = panel.querySelector<HTMLElement>(".task-form");
    return Math.max(grip.offsetHeight, grip.offsetHeight + (composer?.offsetHeight ?? 0) + 12);
  };

  function renderGrip() {
    const open = detent !== "closed";
    grip.setAttribute("aria-expanded", String(open));
    if (options.label)
      options.label.textContent = attention ? attentionLabels[attention] : "Conversation";
    if (mode === "sheet")
      grip.setAttribute(
        "aria-label",
        detent === "closed" ? "Open chat" : detent === "open" ? "Maximize chat" : "Close chat",
      );
    else if (open) grip.setAttribute("aria-label", "Close conversation");
    else
      grip.setAttribute(
        "aria-label",
        attention ? `${attentionLabels[attention]}, open conversation` : "Open conversation",
      );
  }

  function apply() {
    const visible = mode === "split" || detent !== "closed";
    panel.dataset.mode = mode;
    panel.dataset.detent = mode === "split" ? "split" : detent;
    panel.dataset.open = String(visible);
    document.documentElement.dataset.drawer = mode === "split" ? "split" : detent;
    renderGrip();
    feed.inert = !visible;
    feed.setAttribute("aria-hidden", String(!visible));
    onOpen(visible);
  }

  function settle(next: Detent) {
    const changed = next !== detent;
    const hidesFocus =
      changed && mode === "call" && next === "closed" && panel.contains(document.activeElement);
    detent = next;
    if (changed && mode === "call" && options.animateCall) options.animateCall(apply);
    else apply();
    // The closed call grip hides the composer, so focus must not stay inside it.
    if (hidesFocus) grip.focus({ preventScroll: true });
  }

  const measureDrawer = () => {
    const root = document.documentElement;
    const headerBottom = header.getBoundingClientRect().bottom;
    const viewportHeight = root.clientHeight;
    const maximized = viewportHeight - headerBottom;
    const open =
      mode === "call"
        ? maximized - (options.callHeadHeight?.() ?? 0)
        : Math.min(maximized, viewportHeight * 0.76);
    panel.style.setProperty("--header-bottom", headerBottom + "px");
    root.toggleAttribute("data-open-drawer-docked", mode === "sheet" && open === maximized);
    return { open, maximized: mode === "call" ? open : maximized };
  };
  measureDrawer();
  // The WebView may supply its safe-area padding after the first layout.
  new ResizeObserver(measureDrawer).observe(header, { box: "border-box" });
  new ResizeObserver(syncClosedHeight).observe(panel, { box: "border-box" });
  panel.addEventListener("transitionend", syncClosedHeight);
  window.addEventListener("resize", measureDrawer);
  settle("closed");

  function endDrag() {
    drag = undefined;
    document.documentElement.style.removeProperty("--drawer-dock");
    panel.style.removeProperty("height");
    delete panel.dataset.dragging;
  }

  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag || mode === "split") return;
    const heights = { closed: measureClosedHeight(), ...measureDrawer() };
    drag = { id: event.pointerId, y: event.clientY, start: panel.offsetHeight, heights };
    suppressClick = false;
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    const delta = drag.y - event.clientY;
    if (!suppressClick && Math.abs(delta) < 5) return;
    suppressClick = true;
    panel.dataset.dragging = "true";
    const { closed, open, maximized } = drag.heights;
    const height = Math.max(closed, Math.min(maximized, drag.start + delta));
    panel.style.height = height + "px";
    if (mode === "call") return;
    // A docked open detent is already full height, so fade across the whole drag instead.
    const span = open < maximized ? maximized - open : maximized - closed;
    const dock = Math.max(0, 1 - (maximized - height) / Math.max(1, span));
    document.documentElement.style.setProperty("--drawer-dock", dock * 100 + "%");
  });
  function release(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return;
    const { y, heights } = drag;
    endDrag();
    if (event.type === "pointerup" && suppressClick)
      settle(snapDrawer(detent, y - event.clientY, heights, points()));
  }
  grip.addEventListener("pointerup", release);
  grip.addEventListener("lostpointercapture", release);
  grip.addEventListener("click", (event) => {
    if (!suppressClick || event.detail === 0) {
      const order = points();
      settle(order[(order.indexOf(detent) + 1) % order.length]!);
    }
    suppressClick = false;
  });
  grip.addEventListener("keydown", (event) => {
    const order = points();
    const index = order.indexOf(detent);
    const next =
      event.key === "ArrowUp"
        ? order[index + 1]
        : event.key === "ArrowDown"
          ? order[index - 1]
          : undefined;
    if (next) {
      event.preventDefault();
      settle(next);
    }
  });
  return {
    get mode() {
      return mode;
    },
    /** An explicit request to read or write in the conversation. */
    open() {
      if (mode === "split") detent = "open";
      else if (detent === "closed") settle("open");
    },
    close() {
      if (mode !== "split" && detent !== "closed") settle("closed");
    },
    /** Something arrived. A live call keeps its field and points to it from the grip instead. */
    reveal() {
      if (mode === "sheet" && detent === "closed") settle("open");
    },
    setAttention(next: DrawerAttention | undefined) {
      if (attention === next) return;
      attention = next;
      if (next) panel.dataset.attention = next;
      else delete panel.dataset.attention;
      renderGrip();
    },
    /** `startCall` closes the drawer once, whichever layout the call begins in. */
    setMode(next: DrawerMode, startCall = false) {
      if (next === mode && !startCall) {
        measureDrawer();
        return;
      }
      endDrag();
      const leavingSplit = mode === "split" && next === "call";
      mode = next;
      closedHeight = 0;
      if (startCall) detent = "closed";
      else if (leavingSplit && panel.contains(document.activeElement)) detent = "open";
      else if (next !== "sheet" && detent === "maximized") detent = "open";
      measureDrawer();
      const hidesFocus =
        mode === "call" && detent === "closed" && panel.contains(document.activeElement);
      apply();
      if (hidesFocus) grip.focus({ preventScroll: true });
    },
  };
}
