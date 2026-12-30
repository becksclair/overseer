import { expect, test } from "bun:test";
import { createCallAudioControls, type CallAudioState } from "./call-audio.ts";

function setup(select?: (id: string, route: string) => Promise<CallAudioState>) {
  const mute = Object.assign(new EventTarget(), { setAttribute() {}, textContent: "" });
  const controls = { hidden: true };
  const nativeInput: boolean[] = [];
  const ended: string[] = [];
  const stops: string[] = [];
  const launched: string[] = [];
  const notifications: string[] = [];
  const outputs: (CallAudioState | undefined)[] = [];
  let id = "";
  let onState!: (event: CallAudioState) => void;
  let onEnd!: (event: { id: string }) => void;
  const state = (interrupted: boolean): CallAudioState => ({
    id,
    interrupted,
    routes: [{ id: "phone", label: "Speaker" }],
    selection: "phone",
  });

  const audio = createCallAudioControls(
    {
      controls: controls as HTMLElement,
      mute: mute as unknown as HTMLButtonElement,
      renderOutput: (output) => outputs.push(output),
      setNativeInputEnabled: async (enabled) => {
        nativeInput.push(enabled);
      },
      ended: () => ended.push(id),
      error: (error) => {
        throw error;
      },
    },
    {
      async addListener(
        event: "state" | "ended",
        listener: ((e: CallAudioState) => void) | ((e: { id: string }) => void),
      ) {
        if (event === "state") onState = listener;
        else onEnd = listener as typeof onEnd;
        return { remove: async () => {} };
      },
      async start(request) {
        id = request.id;
        return state(false);
      },
      async takeOver(request) {
        if (request.id === "gone") throw new Error("Voice call ended.");
        id = request.id;
        return {
          ...state(false),
          mediaId: "media",
          inputEnabled: false,
          connectionEpoch: 1,
          connectedForMs: 42_000,
        };
      },
      async selectRoute(request) {
        if (!select) throw new Error("Unexpected route selection");
        return select(request.id, request.route);
      },
      async offerNotifications() {
        notifications.push(id);
      },
      async stop(request) {
        stops.push(request.id);
        return { pendingPlayback: request.playAfterCall === true };
      },
      async playAfterCall(request) {
        launched.push(request.id);
      },
    },
  );

  return {
    audio,
    mute,
    controls,
    nativeInput,
    ended,
    stops,
    launched,
    notifications,
    outputs,
    state,
    onState: (event: CallAudioState) => onState(event),
    onEnd: (event: { id: string }) => onEnd(event),
  };
}

test("interruptions respect user mute and late native callbacks cannot affect the next call", async () => {
  const { audio, mute, controls, nativeInput, ended, stops, notifications, state, onState, onEnd } =
    setup();
  await audio.start("media-call");
  expect(state(false).id).toBe("media-call");
  expect(controls.hidden).toBe(true);
  expect(notifications).toEqual([]);
  audio.showControls();
  expect(notifications).toEqual(["media-call"]);
  expect(controls.hidden).toBe(false);
  const first = state(false).id;
  mute.dispatchEvent(new Event("click"));
  expect(audio.inputEnabled).toBe(false);
  onState(state(true));
  onState(state(false));
  expect(audio.inputEnabled).toBe(false);
  mute.dispatchEvent(new Event("click"));
  expect(audio.inputEnabled).toBe(true);
  await audio.stop();
  expect(controls.hidden).toBe(true);
  expect(stops).toEqual([first]);
  expect(nativeInput).toEqual([false, true]);

  await audio.start();
  onEnd({ id: first });
  onState({ ...state(true), id: first });
  expect(ended).toEqual([]);
  expect(audio.inputEnabled).toBe(true);
  const second = state(false).id;
  onEnd({ id: second });
  expect(ended).toEqual([second]);
  await audio.stop();
  audio.showControls();
  expect(notifications).toEqual(["media-call"]);
});

test("the picker follows native routes, confirms selection, and drops replies after hangup", async () => {
  const requests: { id: string; route: string }[] = [];
  let confirm!: (state: CallAudioState) => void;
  const { audio, onState, state, outputs } = setup((id, route) => {
    requests.push({ id, route });
    return new Promise((resolve) => {
      confirm = resolve;
    });
  });
  await audio.start("first");
  expect(outputs).toEqual([]);
  audio.showControls();
  expect(outputs.at(-1)).toEqual(state(false));

  const connected = state(false);
  connected.routes.push({ id: "bluetooth:7", label: "Headphones" });
  onState(connected);
  expect(outputs.at(-1)).toEqual(connected);

  const switching = audio.selectRoute("bluetooth:7");
  expect(requests).toEqual([{ id: "first", route: "bluetooth:7" }]);
  expect(outputs.at(-1)?.selection).toBe("phone");
  confirm({ ...connected, selection: "bluetooth:7" });
  await switching;
  expect(outputs.at(-1)?.selection).toBe("bluetooth:7");
  const pending = audio.selectRoute("phone");
  audio.hideControls();
  onState(connected);
  expect(outputs.at(-1)).toBeUndefined();
  await audio.stop();

  await audio.start("second");
  audio.showControls();
  confirm(connected);
  await pending;
  expect(outputs.at(-1)).toEqual(state(false));
  await audio.stop();
});

test("normal hangup can finish pending playback after teardown, an interrupted call discards it", async () => {
  const { audio, launched } = setup();
  await audio.start("first");
  const play = await audio.stop(true);
  expect(launched).toEqual([]);
  await play?.();
  expect(launched).toEqual(["first"]);
  await audio.start("second");
  expect(await audio.stop()).toBeUndefined();
});

test("assistant-launched calls can show controls without prompting for notifications", async () => {
  const { audio, controls, notifications } = setup();
  await audio.start("assist-call");
  audio.showControls(true);
  expect(controls.hidden).toBe(false);
  expect(notifications).toEqual([]);
  await audio.stop();
});

test("a call that already runs keeps the owner's mute, and one that ended meanwhile is left alone", async () => {
  const { audio, mute, nativeInput, stops } = setup();
  await expect(audio.takeOver("gone")).rejects.toThrow("Voice call ended.");
  expect(stops).toEqual([]);

  const running = await audio.takeOver("from-the-button");
  expect(running).toMatchObject({ mediaId: "media", connectedForMs: 42_000 });
  expect(audio.inputEnabled).toBe(false);
  expect(nativeInput).not.toContain(true);
  mute.dispatchEvent(new Event("click"));
  expect(audio.inputEnabled).toBe(true);

  await audio.stop();
  expect(stops).toEqual(["from-the-button"]);
});
