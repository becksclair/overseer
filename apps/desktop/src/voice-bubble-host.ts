import type {
  InputRectangle,
  InputRegionController,
  InputRegionResult,
} from "electron-wayland-clickthrough";

export interface BubbleBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BubbleWindow {
  hide(): void;
  isDestroyed(): boolean;
  setBounds(bounds: BubbleBounds): void;
  setFocusable(focusable: boolean): void;
  show(): void;
  showInactive(): void;
}

export interface VoiceBubbleHost {
  enter(
    workArea: BubbleBounds,
    mainWindowFocused: boolean,
  ): Promise<{ available: boolean; reason?: string }>;
  exit(): Promise<{ available: boolean; reason?: string }>;
  hide(): { available: boolean; reason?: string };
  show(): { available: boolean; reason?: string };
  setMainWindowFocused(focused: boolean): void;
  setRegions(rectangles: readonly InputRectangle[]): Promise<InputRegionResult>;
  dispose(): Promise<InputRegionResult>;
  active(): boolean;
  visible(): boolean;
}

const BUBBLE_WIDTH = 451;
const BUBBLE_HEIGHT = 374;
const BUBBLE_MARGIN = 24;

function unavailable(reason: string) {
  return { available: false, reason };
}

export function createVoiceBubbleHost(
  window: BubbleWindow,
  controller: InputRegionController,
): VoiceBubbleHost {
  let bubbleActive = false;
  let explicitlyHidden = false;
  let mainWindowFocused = true;
  let bubbleVisible = false;
  let regionsReady = false;
  let regionOperation: Promise<void> = Promise.resolve();

  function enqueueRegionOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = regionOperation.then(operation, operation);
    regionOperation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function syncVisibility() {
    if (
      window.isDestroyed() ||
      !bubbleActive ||
      !regionsReady ||
      explicitlyHidden ||
      mainWindowFocused
    ) {
      if (!window.isDestroyed()) {
        window.setFocusable(false);
        window.hide();
      }
      bubbleVisible = false;
      return;
    }
    window.setFocusable(false);
    window.showInactive();
    bubbleVisible = true;
  }

  async function enter(workArea: BubbleBounds, focused: boolean) {
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    const diagnostics = controller.diagnostics();
    if (diagnostics.bootstrapStatus !== "ready")
      return unavailable(diagnostics.lastError ?? "Wayland input regions are unavailable");
    mainWindowFocused = focused;
    explicitlyHidden = false;
    regionsReady = false;
    window.setBounds({
      x: workArea.x + workArea.width - BUBBLE_WIDTH - BUBBLE_MARGIN,
      y: workArea.y + workArea.height - BUBBLE_HEIGHT - BUBBLE_MARGIN,
      width: BUBBLE_WIDTH,
      height: BUBBLE_HEIGHT,
    });
    bubbleActive = true;
    syncVisibility();
    return { available: true };
  }

  async function exit() {
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    bubbleActive = false;
    regionsReady = false;
    explicitlyHidden = false;
    window.setFocusable(false);
    window.hide();
    bubbleVisible = false;
    const restored = await enqueueRegionOperation(() => controller.restore());
    if (restored.status !== "restored")
      return unavailable(restored.reason ?? `input restore ${restored.status}`);
    return { available: true };
  }

  function hide() {
    if (!bubbleActive) return unavailable("voice bubble is not active");
    explicitlyHidden = true;
    window.setFocusable(false);
    window.hide();
    bubbleVisible = false;
    return { available: true };
  }

  function show() {
    if (!bubbleActive) return unavailable("voice bubble is not active");
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    if (!regionsReady) return unavailable("voice bubble input regions are not ready");
    explicitlyHidden = false;
    window.setFocusable(true);
    window.show();
    bubbleVisible = true;
    return { available: true };
  }

  function setMainWindowFocused(focused: boolean) {
    mainWindowFocused = focused;
    syncVisibility();
  }

  function setRegions(rectangles: readonly InputRectangle[]) {
    return enqueueRegionOperation(async () => {
      if (!bubbleActive)
        return {
          status: "invalid" as const,
          reason: "voice bubble is not active",
        };
      const result = await controller.set(rectangles);
      regionsReady = result.status === "submitted";
      syncVisibility();
      return result;
    });
  }

  function dispose() {
    bubbleActive = false;
    regionsReady = false;
    if (!window.isDestroyed()) {
      window.setFocusable(false);
      window.hide();
    }
    bubbleVisible = false;
    return enqueueRegionOperation(() => controller.dispose());
  }

  return {
    enter,
    exit,
    hide,
    show,
    setMainWindowFocused,
    setRegions,
    dispose,
    active: () => bubbleActive,
    visible: () => bubbleVisible,
  };
}
