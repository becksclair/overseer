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

export interface BubbleLayout {
  compact: boolean;
  snapshotVisible: boolean;
  /** The "Camera on" row is showing. */
  cameraVisible?: boolean;
  /** The "Analysis mode" row is showing. */
  analysisVisible?: boolean;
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
  setLayout(next: Partial<BubbleLayout>, workArea?: BubbleBounds): void;
  setMainWindowFocused(focused: boolean): void;
  setRegions(rectangles: readonly InputRectangle[]): Promise<InputRegionResult>;
  dispose(): Promise<InputRegionResult>;
  active(): boolean;
  visible(): boolean;
  layout(): BubbleLayout;
  /** Whether the bubble can show "Camera on" as soon as the main window is out of the way. */
  canShowCamera(): boolean;
}

export const BUBBLE_WIDTH = 451;
export const BUBBLE_HEIGHT = 374;
export const BUBBLE_MARGIN = 24;

export const COMPACT_BUBBLE_WIDTH = 312;
export const COMPACT_BUBBLE_HEIGHT = 48;
export const COMPACT_BUBBLE_SNAPSHOT_HEIGHT = 84;
/** Height of each extra row (snapshot or camera) under the compact bar. */
export const COMPACT_BUBBLE_ROW_HEIGHT = COMPACT_BUBBLE_SNAPSHOT_HEIGHT - COMPACT_BUBBLE_HEIGHT;
export const COMPACT_BUBBLE_MARGIN = 12;

export function resolveBubbleBounds(workArea: BubbleBounds, layout: BubbleLayout): BubbleBounds {
  if (!layout.compact) {
    return {
      x: workArea.x + workArea.width - BUBBLE_WIDTH - BUBBLE_MARGIN,
      y: workArea.y + workArea.height - BUBBLE_HEIGHT - BUBBLE_MARGIN,
      width: BUBBLE_WIDTH,
      height: BUBBLE_HEIGHT,
    };
  }
  const width = Math.min(COMPACT_BUBBLE_WIDTH, Math.max(1, workArea.width));
  const rows =
    Number(layout.snapshotVisible) +
    Number(Boolean(layout.cameraVisible)) +
    Number(Boolean(layout.analysisVisible));
  const targetHeight = COMPACT_BUBBLE_HEIGHT + rows * COMPACT_BUBBLE_ROW_HEIGHT;
  const height = Math.min(targetHeight, Math.max(1, workArea.height));
  return {
    x: Math.max(workArea.x, workArea.x + workArea.width - width - COMPACT_BUBBLE_MARGIN),
    y: Math.max(workArea.y, workArea.y + workArea.height - height - COMPACT_BUBBLE_MARGIN),
    width,
    height,
  };
}

function sameBounds(left: BubbleBounds | undefined, right: BubbleBounds): boolean {
  return (
    left !== undefined &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function unavailable(reason: string) {
  return { available: false, reason };
}

export interface VoiceBubbleHostOptions {
  /**
   * Wayland compositors create `xdg_toplevel` only while a window is mapped and destroy it on hide,
   * so region submission must defer while hidden and re-apply as soon as the bubble maps.
   */
  requiresMappedSurface?: boolean;
}

export function createVoiceBubbleHost(
  window: BubbleWindow,
  controller: InputRegionController,
  /** The camera is on and nothing could show it any more, so it has to go off. */
  onCameraUnseen: (reason: "user" | "indicator-lost") => void = () => {},
  options: VoiceBubbleHostOptions = {},
): VoiceBubbleHost {
  const requiresMappedSurface = Boolean(options.requiresMappedSurface);
  let bubbleActive = false;
  let explicitlyHidden = false;
  let mainWindowFocused = true;
  let bubbleVisible = false;
  let regionsReady = false;
  let compact = false;
  let snapshotVisible = false;
  let cameraVisible = false;
  let analysisVisible = false;
  let lastWorkArea: BubbleBounds | undefined;
  let appliedBounds: BubbleBounds | undefined;
  let lastRectangles: InputRectangle[] | undefined;
  let deferredGeneration = 0;
  let regionOperation: Promise<void> = Promise.resolve();

  const canShowCamera = () => bubbleActive && regionsReady && !window.isDestroyed();
  const checkCamera = () => {
    if (cameraVisible && !canShowCamera()) onCameraUnseen("indicator-lost");
  };

  function enqueueRegionOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = regionOperation.then(operation, operation);
    regionOperation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function applyBounds(workArea: BubbleBounds) {
    const nextBounds = resolveBubbleBounds(workArea, {
      compact,
      snapshotVisible,
      cameraVisible,
      analysisVisible,
    });
    if (sameBounds(appliedBounds, nextBounds)) return;
    appliedBounds = nextBounds;
    window.setBounds(nextBounds);
  }

  function scheduleMappedRegions() {
    if (!requiresMappedSurface || !lastRectangles || lastRectangles.length === 0) return;
    const rectangles = lastRectangles;
    void enqueueRegionOperation(async () => {
      if (!bubbleActive || !bubbleVisible || window.isDestroyed()) return;
      const result = await controller.set(rectangles);
      if (!bubbleActive || !bubbleVisible || window.isDestroyed()) return;
      if (result.status === "superseded") return;
      if (result.status === "submitted") {
        regionsReady = true;
        return;
      }
      regionsReady = false;
      bubbleVisible = false;
      window.setFocusable(false);
      window.hide();
      checkCamera();
    });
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
    const wasVisible = bubbleVisible;
    window.setFocusable(false);
    window.showInactive();
    bubbleVisible = true;
    if (requiresMappedSurface && !wasVisible) scheduleMappedRegions();
  }

  async function enter(workArea: BubbleBounds, focused: boolean) {
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    const diagnostics = controller.diagnostics();
    if (diagnostics.bootstrapStatus !== "ready")
      return unavailable(diagnostics.lastError ?? "Wayland input regions are unavailable");
    mainWindowFocused = focused;
    explicitlyHidden = false;
    regionsReady = false;
    lastRectangles = undefined;
    lastWorkArea = { ...workArea };
    appliedBounds = undefined;
    applyBounds(lastWorkArea);
    bubbleActive = true;
    syncVisibility();
    return { available: true };
  }

  async function exit() {
    const wasVisible = bubbleVisible;
    bubbleActive = false;
    regionsReady = false;
    lastRectangles = undefined;
    checkCamera();
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    explicitlyHidden = false;
    lastWorkArea = undefined;
    appliedBounds = undefined;
    if (requiresMappedSurface && wasVisible) {
      const restored = await enqueueRegionOperation(() => controller.restore());
      if (!window.isDestroyed()) {
        window.setFocusable(false);
        window.hide();
      }
      bubbleVisible = false;
      if (restored.status !== "restored" && restored.status !== "unavailable")
        return unavailable(restored.reason ?? `input restore ${restored.status}`);
      return { available: true };
    }
    window.setFocusable(false);
    window.hide();
    bubbleVisible = false;
    const restored = await enqueueRegionOperation(() => controller.restore());
    if (requiresMappedSurface && !wasVisible && restored.status === "unavailable")
      return { available: true };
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
    if (cameraVisible) onCameraUnseen("user");
    return { available: true };
  }

  function show() {
    if (!bubbleActive) return unavailable("voice bubble is not active");
    if (window.isDestroyed()) return unavailable("voice bubble window is destroyed");
    if (!regionsReady) return unavailable("voice bubble input regions are not ready");
    const wasVisible = bubbleVisible;
    explicitlyHidden = false;
    window.setFocusable(true);
    window.show();
    bubbleVisible = true;
    if (requiresMappedSurface && !wasVisible) scheduleMappedRegions();
    return { available: true };
  }

  function setLayout(next: Partial<BubbleLayout>, workArea?: BubbleBounds) {
    if (next.compact !== undefined) compact = next.compact;
    if (next.snapshotVisible !== undefined) snapshotVisible = next.snapshotVisible;
    if (next.analysisVisible !== undefined) analysisVisible = next.analysisVisible;
    if (next.cameraVisible !== undefined) {
      // A live camera always has an indicator, even if the bubble was hidden before it came on.
      const cameOn = next.cameraVisible && !cameraVisible;
      cameraVisible = next.cameraVisible;
      if (cameOn && explicitlyHidden) {
        explicitlyHidden = false;
        syncVisibility();
      }
    }
    if (workArea) lastWorkArea = { ...workArea };
    if (!bubbleActive || window.isDestroyed() || !lastWorkArea) return;
    applyBounds(lastWorkArea);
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
      if (requiresMappedSurface) {
        if (rectangles.length === 0) {
          lastRectangles = undefined;
          regionsReady = false;
          syncVisibility();
          checkCamera();
          return { status: "invalid" as const, reason: "at least one input rectangle is required" };
        }
        lastRectangles = rectangles.map(({ x, y, width, height }) => ({ x, y, width, height }));
        if (explicitlyHidden || mainWindowFocused) {
          // Surface is intentionally unmapped on Wayland; remember regions and apply on map.
          regionsReady = true;
          deferredGeneration += 1;
          syncVisibility();
          checkCamera();
          return {
            status: "submitted" as const,
            backend: "wayland-proxy" as const,
            generation: deferredGeneration,
            rectCount: rectangles.length,
          };
        }
        if (!bubbleVisible && !window.isDestroyed()) {
          window.setFocusable(false);
          window.showInactive();
          bubbleVisible = true;
        }
        const result = await controller.set(rectangles);
        if (result.status === "superseded") return result;
        regionsReady = result.status === "submitted";
        if (!regionsReady && !window.isDestroyed()) {
          window.setFocusable(false);
          window.hide();
          bubbleVisible = false;
        }
        checkCamera();
        return result;
      }
      const result = await controller.set(rectangles);
      regionsReady = result.status === "submitted";
      syncVisibility();
      checkCamera();
      return result;
    });
  }

  function dispose() {
    bubbleActive = false;
    regionsReady = false;
    lastRectangles = undefined;
    checkCamera();
    lastWorkArea = undefined;
    appliedBounds = undefined;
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
    setLayout,
    setMainWindowFocused,
    setRegions,
    dispose,
    active: () => bubbleActive,
    visible: () => bubbleVisible,
    layout: () => ({ compact, snapshotVisible, cameraVisible, analysisVisible }),
    canShowCamera,
  };
}
