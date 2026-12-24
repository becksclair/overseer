const EDITED = ".panel :is(input, textarea)";
/** How long the page has to stand still before the field is left where it is. */
const SETTLED_MS = 300;
const LIMIT_MS = 2_000;

/**
 * Keeps the settings field being edited above the iPad keyboard. The keyboard shortens the page, and
 * WebKit goes on scrolling it after `resize`, so one scroll at that moment can be undone. A touch
 * hands the page back to the owner.
 */
export function keepFocusedFieldVisible() {
  let frame = 0;
  const stop = () => cancelAnimationFrame(frame);

  addEventListener("resize", () => {
    stop();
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
  for (const touch of ["pointerdown", "touchstart", "wheel"])
    addEventListener(touch, stop, { capture: true, passive: true });
}
