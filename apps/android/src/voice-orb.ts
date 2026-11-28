import { VoiceOrb, type VoiceOrbAudioBands, type VoiceOrbState } from "@overseer/ui";

const STANDBY_IDLE_PAUSE_MS = 45_000;

export function createAndroidVoiceOrb(host: HTMLElement, onVisibilityChange: () => void) {
  let renderer: VoiceOrb | undefined;
  let state: VoiceOrbState = { phase: "active", activity: "idle" };
  let inView = false;
  let coveredByDrawer = false;
  let windowFocused = document.hasFocus?.() ?? true;
  let standbyPaused = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let mountFrame: number | undefined;

  const shouldMount = () => inView && !coveredByDrawer && !document.hidden;
  const shouldAnimate = () =>
    shouldMount() && windowFocused && (!standbyPaused || state.activity !== "idle");

  function clearIdleTimer() {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function scheduleStandbyPause() {
    clearIdleTimer();
    if (standbyPaused || state.activity !== "idle" || !shouldMount() || !windowFocused) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (state.activity === "idle") {
        standbyPaused = true;
        refresh();
      }
    }, STANDBY_IDLE_PAUSE_MS);
  }

  function wakeStandby() {
    const wasPaused = standbyPaused;
    standbyPaused = false;
    scheduleStandbyPause();
    if (wasPaused) refresh();
  }

  function effectiveState(): VoiceOrbState {
    if (!shouldAnimate()) return { ...state, reduceMotion: true };
    return state;
  }

  function refresh() {
    document.documentElement.dataset.ambientPaused = shouldAnimate() ? "false" : "true";
    if (!shouldMount()) {
      clearIdleTimer();
      if (mountFrame !== undefined) cancelAnimationFrame(mountFrame);
      mountFrame = undefined;
      if (renderer?.element.isConnected) {
        renderer.dispose();
        onVisibilityChange();
      }
    } else if (renderer?.element.isConnected) {
      renderer.setState(effectiveState());
      scheduleStandbyPause();
    } else if (mountFrame === undefined) {
      // Start the network and audio requests before compiling the shader on the first call.
      mountFrame = requestAnimationFrame(() => {
        mountFrame = undefined;
        if (!shouldMount()) return;
        renderer ??= new VoiceOrb({
          size: 260,
          label: "Overseer voice activity",
          maxPixelRatio: 1.5,
        });
        renderer.mount(host).setState(effectiveState());
        scheduleStandbyPause();
        onVisibilityChange();
      });
    }
  }

  new IntersectionObserver((entries) => {
    inView = entries.at(-1)?.isIntersecting ?? false;
    refresh();
  }).observe(host);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) standbyPaused = false;
    refresh();
  });
  window.addEventListener("blur", () => {
    windowFocused = false;
    refresh();
  });
  window.addEventListener("focus", () => {
    windowFocused = true;
    standbyPaused = false;
    refresh();
  });
  for (const eventName of ["pointerdown", "keydown"] as const) {
    window.addEventListener(eventName, wakeStandby, { passive: true });
  }

  return {
    get visible() {
      return renderer?.element.isConnected ?? false;
    },
    setDrawerOpen(open: boolean) {
      coveredByDrawer = open;
      if (!open) standbyPaused = false;
      refresh();
    },
    setState(next: VoiceOrbState) {
      state = next;
      if (next.activity !== "idle") standbyPaused = false;
      refresh();
    },
    setAudioBands(levels: VoiceOrbAudioBands | null) {
      renderer?.setAudioBands(levels);
    },
  };
}
