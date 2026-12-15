// Keep native scrolling, including keyboard navigation and inertia. Paint one
// thumb outside the panes so it cannot change their width or scroll extent.
export function installPanelScrollbar() {
  const thumb = document.createElement("div");
  thumb.className = "panel-scrollbar";
  thumb.setAttribute("aria-hidden", "true");
  document.body.append(thumb);
  const inset = 16;
  let panel: HTMLElement | undefined;
  let drag: { y: number; top: number; scale: number } | undefined;
  let timer: ReturnType<typeof setTimeout>;

  function hide() {
    clearTimeout(timer);
    thumb.classList.remove("visible");
    panel = undefined;
    drag = undefined;
  }

  function show(target: HTMLElement) {
    // A scroll queued by a focused link can arrive after switching panes.
    if (getComputedStyle(target).pointerEvents === "none") return;
    const range = target.scrollHeight - target.clientHeight;
    if (range <= 0) return hide();
    panel = target;
    const rect = panel.getBoundingClientRect();
    const track = rect.height - 2 * inset;
    const size = Math.max(28, (track * panel.clientHeight) / panel.scrollHeight);
    const travel = track - size;
    if (travel <= 0) return hide();
    thumb.style.height = size + "px";
    thumb.style.left = rect.right - 15 + "px";
    thumb.style.top = rect.top + inset + (travel * panel.scrollTop) / range + "px";
    thumb.classList.add("visible");
    clearTimeout(timer);
    if (!drag && !thumb.matches(":hover")) timer = setTimeout(hide, 900);
  }

  const panes = ".settings-panel, .devices-panel, .session-library";
  document.addEventListener(
    "scroll",
    (event) => {
      if (event.target instanceof HTMLElement && event.target.matches(panes)) show(event.target);
    },
    true,
  );
  document.addEventListener("pointermove", (event) => {
    if (drag || !(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>(panes);
    if (target && event.clientX >= target.getBoundingClientRect().right - 18) show(target);
  });
  document.addEventListener("overseer-panel-change", hide);
  document.addEventListener("transitionend", (event) => {
    // Scrolling during entry can leave a fixed thumb at an intermediate pane position.
    if (panel && event.target === panel && event.propertyName === "transform") show(panel);
  });
  window.addEventListener("resize", hide);

  thumb.addEventListener("pointerenter", () => clearTimeout(timer));
  thumb.addEventListener("pointerdown", (event) => {
    if (!panel || event.button !== 0) return;
    event.preventDefault();
    thumb.setPointerCapture(event.pointerId);
    clearTimeout(timer);
    const travel =
      panel.getBoundingClientRect().height - 2 * inset - thumb.getBoundingClientRect().height;
    drag = {
      y: event.clientY,
      top: panel.scrollTop,
      scale: (panel.scrollHeight - panel.clientHeight) / travel,
    };
  });
  thumb.addEventListener("pointermove", (event) => {
    if (panel && drag) panel.scrollTop = drag.top + (event.clientY - drag.y) * drag.scale;
  });
  thumb.addEventListener("lostpointercapture", () => {
    drag = undefined;
    if (panel) show(panel);
  });
  thumb.addEventListener("pointerleave", () => {
    if (panel && !drag) show(panel);
  });
  thumb.addEventListener("wheel", (event) => {
    if (panel && !event.ctrlKey) panel.scrollTop += event.deltaY;
  });
}
