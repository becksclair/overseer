type Detent = "closed" | "open";

/**
 * `sheet` is a phone: a closed grip, or a full conversation under the compact call header. `split`
 * keeps the conversation beside the call, so it has no grip or detents.
 */
export type DrawerMode = "sheet" | "split";
export type DrawerAttention = "question" | "review";

const attentionLabels: Record<DrawerAttention, string> = {
  question: "Answer question",
  review: "Review request",
};

export function snapDrawer(start: Detent, delta: number): Detent {
  if (Math.abs(delta) < 20) return start;
  return delta > 0 ? "open" : "closed";
}

export function mountChatDrawer(
  panel: HTMLElement,
  grip: HTMLButtonElement,
  feed: HTMLElement,
  header: HTMLElement,
  onOpen: (open: boolean) => void,
  options: {
    /** The visible words on the closed grip. */
    label?: HTMLElement;
    /** Height of the compact call header above an open drawer. */
    callHeadHeight?: () => number;
    /** Runs a drawer change, so the call field can animate from its previous layout. */
    animateCall?: (apply: () => void) => void;
    /** A live call keeps its field when something arrives. */
    inCall?: () => boolean;
  } = {},
) {
  let mode: DrawerMode = "sheet";
  let detent: Detent = "closed";
  let attention: DrawerAttention | undefined;
  let closedHeight = 0;
  let drag: { id: number; y: number; start: number; closed: number; open: number } | undefined;
  let suppressClick = false;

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
    return closedHeight > 0 ? closedHeight : grip.offsetHeight;
  };

  function renderGrip() {
    const open = detent !== "closed";
    grip.setAttribute("aria-expanded", String(open));
    if (options.label)
      options.label.textContent = attention ? attentionLabels[attention] : "Conversation";
    if (open) grip.setAttribute("aria-label", "Close conversation");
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
      changed && mode === "sheet" && next === "closed" && panel.contains(document.activeElement);
    detent = next;
    if (changed && mode === "sheet" && options.animateCall) options.animateCall(apply);
    else apply();
    if (hidesFocus) grip.focus({ preventScroll: true });
  }

  const measureDrawer = () => {
    const root = document.documentElement;
    const headerBottom = header.getBoundingClientRect().bottom;
    const viewportHeight = root.clientHeight;
    panel.style.setProperty("--header-bottom", headerBottom + "px");
    return viewportHeight - headerBottom - (options.callHeadHeight?.() ?? 0);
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
    panel.style.removeProperty("height");
    delete panel.dataset.dragging;
  }

  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag || mode === "split") return;
    drag = {
      id: event.pointerId,
      y: event.clientY,
      start: panel.offsetHeight,
      closed: measureClosedHeight(),
      open: measureDrawer(),
    };
    suppressClick = false;
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    const delta = drag.y - event.clientY;
    if (!suppressClick && Math.abs(delta) < 5) return;
    suppressClick = true;
    panel.dataset.dragging = "true";
    const height = Math.max(drag.closed, Math.min(drag.open, drag.start + delta));
    panel.style.height = height + "px";
  });
  function release(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return;
    const { y } = drag;
    endDrag();
    if (event.type === "pointerup" && suppressClick) settle(snapDrawer(detent, y - event.clientY));
  }
  grip.addEventListener("pointerup", release);
  grip.addEventListener("lostpointercapture", release);
  grip.addEventListener("click", (event) => {
    if (!suppressClick || event.detail === 0) settle(detent === "closed" ? "open" : "closed");
    suppressClick = false;
  });
  grip.addEventListener("keydown", (event) => {
    const next =
      event.key === "ArrowUp" ? "open" : event.key === "ArrowDown" ? "closed" : undefined;
    if (next && next !== detent) {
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
      if (mode === "sheet" && detent === "closed" && !options.inCall?.()) settle("open");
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
      const leavingSplit = mode === "split" && next === "sheet";
      mode = next;
      closedHeight = 0;
      if (startCall) detent = "closed";
      else if (leavingSplit && panel.contains(document.activeElement)) detent = "open";
      measureDrawer();
      const hidesFocus =
        mode === "sheet" && detent === "closed" && panel.contains(document.activeElement);
      apply();
      if (hidesFocus) grip.focus({ preventScroll: true });
    },
  };
}
