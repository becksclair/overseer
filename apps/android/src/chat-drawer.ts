type Detent = "closed" | "open" | "maximized";

const detents: readonly Detent[] = ["closed", "open", "maximized"];

export function snapDrawer(start: Detent, delta: number, heights: Record<Detent, number>): Detent {
  if (Math.abs(delta) < 20) return start;
  const height = heights[start] + delta;
  const candidates = detents.filter((point) =>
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
  content: HTMLElement,
  header: HTMLElement,
  onOpen: (open: boolean) => void,
) {
  let detent: Detent = "closed";
  let drag: { id: number; y: number; start: number; heights: Record<Detent, number> } | undefined;
  let suppressClick = false;

  function settle(next: Detent) {
    detent = next;
    const open = next !== "closed";
    panel.dataset.detent = next;
    panel.dataset.open = String(open);
    document.documentElement.dataset.drawer = next;
    grip.setAttribute("aria-expanded", String(open));
    grip.setAttribute(
      "aria-label",
      next === "closed" ? "Open chat" : next === "open" ? "Maximize chat" : "Close chat",
    );
    content.inert = !open;
    content.setAttribute("aria-hidden", String(!open));
    onOpen(open);
  }

  const measureDrawer = () => {
    const root = document.documentElement;
    const headerBottom = header.getBoundingClientRect().bottom;
    const viewportHeight = root.clientHeight;
    const maximized = viewportHeight - headerBottom;
    const open = Math.min(maximized, viewportHeight * 0.76);
    panel.style.setProperty("--header-bottom", headerBottom + "px");
    root.toggleAttribute("data-open-drawer-docked", open === maximized);
    return { open, maximized };
  };
  measureDrawer();
  // The WebView may supply its safe-area padding after the first layout.
  new ResizeObserver(measureDrawer).observe(header, { box: "border-box" });
  window.addEventListener("resize", measureDrawer);
  settle("closed");

  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag) return;
    const heights = { closed: grip.offsetHeight, ...measureDrawer() };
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
    // A docked open detent is already full height, so fade across the whole drag instead.
    const span = open < maximized ? maximized - open : maximized - closed;
    const dock = Math.max(0, 1 - (maximized - height) / Math.max(1, span));
    document.documentElement.style.setProperty("--drawer-dock", dock * 100 + "%");
  });
  function release(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return;
    const { y, heights } = drag;
    drag = undefined;
    document.documentElement.style.removeProperty("--drawer-dock");
    panel.style.removeProperty("height");
    delete panel.dataset.dragging;
    if (event.type === "pointerup" && suppressClick)
      settle(snapDrawer(detent, y - event.clientY, heights));
  }
  grip.addEventListener("pointerup", release);
  grip.addEventListener("lostpointercapture", release);
  grip.addEventListener("click", (event) => {
    if (!suppressClick || event.detail === 0) {
      settle(detents[(detents.indexOf(detent) + 1) % detents.length]!);
    }
    suppressClick = false;
  });
  grip.addEventListener("keydown", (event) => {
    const index = detents.indexOf(detent);
    const next =
      event.key === "ArrowUp"
        ? detents[index + 1]
        : event.key === "ArrowDown"
          ? detents[index - 1]
          : undefined;
    if (next) {
      event.preventDefault();
      settle(next);
    }
  });
  return {
    open() {
      if (detent === "closed") settle("open");
    },
  };
}
