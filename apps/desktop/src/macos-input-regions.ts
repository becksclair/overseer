import type {
  InputRectangle,
  InputRegionController,
  InputRegionResult,
} from "electron-wayland-clickthrough";

const MAX_RECTANGLES = 16;

/** The parts of an Electron BrowserWindow the macOS controller drives. */
export interface MacBubbleWindow {
  getContentBounds(): { x: number; y: number; width: number; height: number };
  isDestroyed(): boolean;
  isVisible(): boolean;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward: boolean }): void;
  on(event: "show", listener: () => void): unknown;
  removeListener(event: "show", listener: () => void): unknown;
}

/**
 * macOS click-through for the voice bubble. The window ignores the mouse (forwarding moves) except
 * while the pointer is over one of its input regions, so only those controls take clicks and the
 * rest of the transparent window passes input to whatever is behind it. Regions are in window
 * content coordinates, like the Wayland controller's.
 */
export function createMacInputRegionController(
  window: MacBubbleWindow,
  options: { cursor: () => { x: number; y: number }; pollMs?: number },
): InputRegionController {
  let regions: InputRectangle[] = [];
  let tracking = false;
  let interactive: boolean | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  let disposed = false;
  let lastResult: InputRegionResult | null = null;

  const setInteractive = (next: boolean) => {
    if (next === interactive || window.isDestroyed()) return;
    interactive = next;
    window.setIgnoreMouseEvents(!next, { forward: true });
  };
  const track = () => {
    if (!tracking || window.isDestroyed()) return;
    if (!window.isVisible()) return setInteractive(false);
    const pointer = options.cursor();
    const bounds = window.getContentBounds();
    const x = pointer.x - bounds.x;
    const y = pointer.y - bounds.y;
    setInteractive(
      regions.some(
        (region) =>
          x >= region.x &&
          x < region.x + region.width &&
          y >= region.y &&
          y < region.y + region.height,
      ),
    );
  };
  // Showing the window resets Electron's mouse handling; re-apply the current state.
  const onShow = () => {
    interactive = undefined;
    track();
  };
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    tracking = false;
    window.removeListener("show", onShow);
  };
  const finish = (result: InputRegionResult) => (lastResult = result);

  return {
    async set(rectangles) {
      if (disposed) return finish({ status: "disposed", disposed: true });
      if (
        rectangles.length > MAX_RECTANGLES ||
        !rectangles.every((region) =>
          [region.x, region.y, region.width, region.height].every(Number.isFinite),
        )
      )
        return finish({ status: "invalid", reason: "input regions are malformed" });
      regions = rectangles.map(({ x, y, width, height }) => ({ x, y, width, height }));
      generation += 1;
      if (!tracking) {
        tracking = true;
        window.on("show", onShow);
        timer = setInterval(track, options.pollMs ?? 33);
        timer.unref?.();
      }
      interactive = undefined;
      track();
      return finish({
        status: "submitted",
        backend: "native-electron",
        generation,
        rectCount: regions.length,
      });
    },
    async restore() {
      if (disposed) return finish({ status: "disposed", disposed: true });
      stop();
      regions = [];
      interactive = undefined;
      if (!window.isDestroyed()) window.setIgnoreMouseEvents(false);
      return finish({ status: "restored", backend: "native-electron", generation });
    },
    async dispose() {
      stop();
      disposed = true;
      return finish({ status: "disposed", disposed: true });
    },
    diagnostics() {
      return {
        backend: "native-electron",
        bootstrapStatus: "ready",
        capabilities: {
          maxRectangles: MAX_RECTANGLES,
          emptyRegion: true,
          restore: true,
          observedRouting: false,
        },
        disposed,
        generation,
        identified: true,
        lastError: null,
        lastResult,
      };
    },
  };
}
