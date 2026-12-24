const EDITED = ".panel :is(input, textarea)";
/** How long the page has to stand still before the field is left where it is. */
const SETTLED_MS = 300;
const LIMIT_MS = 2_000;

/**
 * Keeps the settings field being edited above the iPad keyboard. The keyboard shortens the page, and
 * WebKit goes on scrolling it after `resize`, so one scroll at that moment can be undone. A touch
 * hands the page back to the owner. Once they scroll, a keyboard that changes height later leaves
 * the page alone until they choose a field again, which may be the one that still has focus.
 */
export function keepFocusedFieldVisible() {
  let frame = 0;
  let scrolled = false;
  const stop = () => cancelAnimationFrame(frame);

  addEventListener("resize", () => {
    stop();
    if (scrolled) return;
    const started = performance.now();
    let movedAt = started;
    let position: number | undefined;
    const check = () => {
      const field = document.activeElement;
      if (!field?.matches(EDITED)) return;
      field.scrollIntoView({ block: "nearest" });

      const now = performance.now();
      const { top } = field.getBoundingClientRect();
      if (top !== position) movedAt = now;
      position = top;
      if (now - movedAt < SETTLED_MS && now - started < LIMIT_MS)
        frame = requestAnimationFrame(check);
    };
    check();
  });
  addEventListener("focusin", () => {
    scrolled = false;
  });
  addEventListener("click", ({ target }) => {
    if (target === document.activeElement) scrolled = false;
  });
  const options = { capture: true, passive: true };
  for (const touch of ["pointerdown", "touchstart"]) addEventListener(touch, stop, options);
  for (const scroll of ["touchmove", "wheel"])
    addEventListener(
      scroll,
      () => {
        scrolled = true;
        stop();
      },
      options,
    );
}
