/** Ends a wait for something that never comes, so that it gets a name. It judges no speed. */
export const HANGS_MS = 120_000;

/**
 * Gives the page another size and waits until the app has taken it over. The app moves its views in
 * its own `resize` handler, so a position read before that belongs to the old layout.
 */
export async function resizeTo(page, size) {
  await page.evaluate(({ width, height }) => {
    window.qaResized = false;
    const taken = () => {
      if (window.innerWidth !== width || window.innerHeight !== height) return;
      window.removeEventListener("resize", taken);
      // The handlers of the app run in this frame, and what observes their layout in the next.
      requestAnimationFrame(() => requestAnimationFrame(() => (window.qaResized = true)));
    };
    window.addEventListener("resize", taken);
    taken();
  }, size);
  await page.setViewportSize(size);
  await page.waitForFunction(() => window.qaResized);
}
