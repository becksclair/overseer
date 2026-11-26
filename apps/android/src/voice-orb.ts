import { VoiceOrb, type VoiceOrbAudioBands, type VoiceOrbState } from "@overseer/ui";

export function createAndroidVoiceOrb(host: HTMLElement, onVisibilityChange: () => void) {
  let renderer: VoiceOrb | undefined;
  let state: VoiceOrbState = { phase: "inactive", activity: "idle" };
  let inView = false;
  let coveredByDrawer = false;
  let mountFrame: number | undefined;

  const shouldDraw = () =>
    inView && !coveredByDrawer && !document.hidden && state.activity !== "idle";

  function refresh() {
    if (!shouldDraw()) {
      if (mountFrame !== undefined) cancelAnimationFrame(mountFrame);
      mountFrame = undefined;
      if (renderer?.element.isConnected) {
        renderer.dispose();
        onVisibilityChange();
      }
    } else if (renderer?.element.isConnected) {
      renderer.setState(state);
    } else if (mountFrame === undefined) {
      // Start the network and audio requests before compiling the shader on the first call.
      mountFrame = requestAnimationFrame(() => {
        mountFrame = undefined;
        if (!shouldDraw()) return;
        renderer ??= new VoiceOrb({ size: 260, label: "Overseer voice activity" });
        renderer.mount(host).setState(state);
        onVisibilityChange();
      });
    }
  }

  new IntersectionObserver((entries) => {
    inView = entries.at(-1)?.isIntersecting ?? false;
    refresh();
  }).observe(host);
  document.addEventListener("visibilitychange", refresh);

  return {
    get visible() {
      return renderer?.element.isConnected ?? false;
    },
    setDrawerOpen(open: boolean) {
      coveredByDrawer = open;
      refresh();
    },
    setState(next: VoiceOrbState) {
      state = next;
      refresh();
    },
    setAudioBands(levels: VoiceOrbAudioBands | null) {
      renderer?.setAudioBands(levels);
    },
  };
}
