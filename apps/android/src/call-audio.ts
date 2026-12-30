import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export type CallAudioState = {
  id: string;
  interrupted: boolean;
  routes: { id: string; label: string }[];
  selection: string;
};
/** A call that already runs when the app begins to show it. */
export type RunningCallAudio = CallAudioState & {
  mediaId: string;
  inputEnabled: boolean;
  connectionEpoch: number;
  connectedForMs: number;
};
type NativeCallAudio = {
  start(options: { id: string }): Promise<CallAudioState>;
  /** Waits until the call that the assistant button started is up. */
  takeOver(options: { id: string }): Promise<RunningCallAudio>;
  selectRoute(options: { id: string; route: string }): Promise<CallAudioState>;
  stop(options: {
    id: string;
    playAfterCall?: boolean;
  }): Promise<{ pendingPlayback: boolean } | void>;
  playAfterCall(options: { id: string }): Promise<void>;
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

const bridge = registerPlugin<
  NativeCallAudio & {
    setOutputMenuOpen(options: { id: string; open: boolean }): Promise<void>;
  }
>("CallAudio");

export function setOutputMenuOpen(id: string, open: boolean) {
  return bridge.setOutputMenuOpen({ id, open });
}

export function createCallAudioControls(
  options: {
    controls: HTMLElement;
    mute: HTMLButtonElement;
    renderOutput: (state?: CallAudioState) => void;
    setNativeInputEnabled: (enabled: boolean) => Promise<void>;
    ended: () => void;
    error: (error: unknown) => void;
  },
  native: NativeCallAudio = bridge,
) {
  let id: string | undefined;
  let latestState: CallAudioState | undefined;
  let muted = false;
  let listeners: Promise<unknown> | undefined;

  function applyMute() {
    options.mute.setAttribute("aria-pressed", String(muted));
  }

  function update(state: CallAudioState) {
    if (state.id !== id) return;
    latestState = state;
    if (!options.controls.hidden) options.renderOutput(state);
  }

  options.mute.addEventListener("click", () => {
    if (!id) return;
    muted = !muted;
    applyMute();
    void options.setNativeInputEnabled(!muted).catch(options.error);
  });

  function hideControls() {
    options.controls.hidden = true;
    options.renderOutput();
  }

  async function stop(playAfterCall = false) {
    const ending = id;
    id = undefined;
    latestState = undefined;
    hideControls();
    muted = false;
    if (ending) {
      const result = await native.stop({ id: ending, ...(playAfterCall ? { playAfterCall } : {}) });
      if (result?.pendingPlayback) return () => native.playAfterCall({ id: ending });
    }
  }
  async function begin<State extends CallAudioState>(
    starting: string,
    open: (options: { id: string }) => Promise<State>,
    isOurs = true,
  ): Promise<State> {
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
      const state = await open({ id: starting });
      if (starting !== id) throw new Error("Call ended while starting audio");
      update(state);
      return state;
    } catch (error) {
      if (starting === id) {
        if (isOurs) await stop();
        else id = undefined;
      }
      throw error;
    }
  }

  return {
    offerNotifications: () => native.offerNotifications(),
    get inputEnabled() {
      return !muted;
    },
    async selectRoute(route: string) {
      const selecting = id;
      if (!selecting || options.controls.hidden) return;
      try {
        update(await native.selectRoute({ id: selecting, route }));
      } catch (error) {
        if (selecting === id && !options.controls.hidden) options.error(error);
      }
    },
    hideControls,
    showControls(skipNotificationOffer = false) {
      if (!id) return;
      options.controls.hidden = false;
      options.renderOutput(latestState);
      if (!skipNotificationOffer) void native.offerNotifications().catch(options.error);
    },
    async start(starting: string = crypto.randomUUID()) {
      await begin(starting, native.start);
      applyMute();
    },
    /** Goes on with a call that runs outside the app. If that fails, the call is none of ours. */
    async takeOver(running: string) {
      const state = await begin(running, native.takeOver, false);
      muted = !state.inputEnabled;
      applyMute();
      return state;
    },
    stop,
  };
}
