import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { refreshEnhancedSelect } from "@overseer/ui/select-enhancer";

export type CallAudioState = {
  id: string;
  selection: string;
  routes: { id: string; label: string }[];
  interrupted: boolean;
};
type NativeCallAudio = {
  start(options: { id: string }): Promise<CallAudioState>;
  stop(options: { id: string }): Promise<void>;
  selectRoute(options: { id: string; route: string }): Promise<CallAudioState>;
  offerNotifications(): Promise<void>;
  addListener(
    event: "state",
    listener: (state: CallAudioState) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "ended",
    listener: (event: { id: string }) => void,
  ): Promise<PluginListenerHandle>;
};

const bridge = registerPlugin<NativeCallAudio>("CallAudio");

export function createCallAudioControls(
  options: {
    controls: HTMLElement;
    mute: HTMLButtonElement;
    route: HTMLSelectElement;
    microphone: () => MediaStream | undefined;
    setNativeInputEnabled: (enabled: boolean) => Promise<void>;
    playbackInterrupted: (interrupted: boolean) => void;
    ended: () => void;
    error: (error: unknown) => void;
  },
  native = bridge,
) {
  let id: string | undefined;
  let muted = false;
  let interrupted = false;
  let listeners: Promise<unknown> | undefined;

  function applyMute() {
    for (const track of options.microphone()?.getAudioTracks() ?? [])
      track.enabled = !muted && !interrupted;
    options.mute.textContent = muted ? "Unmute microphone" : "Mute microphone";
    options.mute.setAttribute("aria-pressed", String(muted));
  }

  function update(state: CallAudioState) {
    if (state.id !== id) return;
    if (interrupted !== state.interrupted) {
      interrupted = state.interrupted;
      options.playbackInterrupted(interrupted);
      applyMute();
    }
    options.route.replaceChildren(
      ...state.routes.map((route) => new Option(route.label, route.id)),
    );
    options.route.value = state.selection;
    refreshEnhancedSelect(options.route);
  }

  options.mute.addEventListener("click", () => {
    if (!id) return;
    muted = !muted;
    applyMute();
    void options.setNativeInputEnabled(!muted).catch(options.error);
  });
  options.route.addEventListener("change", () => {
    if (id)
      void native.selectRoute({ id, route: options.route.value }).then(update).catch(options.error);
  });

  async function stop() {
    const ending = id;
    id = undefined;
    options.controls.hidden = true;
    muted = false;
    interrupted = false;
    if (ending) await native.stop({ id: ending });
  }
  return {
    offerNotifications: () => native.offerNotifications(),
    applyMute,
    get inputEnabled() {
      return !muted;
    },
    showControls() {
      if (!id) return;
      options.controls.hidden = false;
      void native.offerNotifications().catch(options.error);
    },
    async start(starting: string = crypto.randomUUID()) {
      if (id) throw new Error("Call audio is already starting or active");
      id = starting;
      try {
        listeners ??= Promise.all([
          native.addListener("state", update),
          native.addListener("ended", (event) => {
            if (event.id === id) options.ended();
          }),
        ]);
        await listeners;
        if (starting !== id) throw new Error("Call ended while starting audio");
        const state = await native.start({ id: starting });
        if (starting !== id) throw new Error("Call ended while starting audio");
        update(state);
        applyMute();
      } catch (error) {
        if (starting === id) await stop();
        throw error;
      }
    },
    stop,
  };
}
