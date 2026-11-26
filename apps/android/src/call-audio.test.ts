import { expect, test } from "bun:test";
import { createCallAudioControls, type CallAudioState } from "./call-audio.ts";

test("interruptions respect user mute and late native callbacks cannot affect the next call", async () => {
  const mute = Object.assign(new EventTarget(), { setAttribute() {}, textContent: "" });
  const route = Object.assign(new EventTarget(), { replaceChildren() {}, value: "" });
  const controls = { hidden: true };
  const track = { enabled: true };
  const playback: boolean[] = [];
  const nativeInput: boolean[] = [];
  const ended: string[] = [];
  const stops: string[] = [];
  const notifications: string[] = [];
  let id = "";
  let onState!: (event: CallAudioState) => void;
  let onEnd!: (event: { id: string }) => void;
  const state = (interrupted: boolean): CallAudioState => ({
    id,
    interrupted,
    routes: [],
    selection: "auto",
  });

  const audio = createCallAudioControls(
    {
      controls: controls as HTMLElement,
      mute: mute as unknown as HTMLButtonElement,
      route: route as unknown as HTMLSelectElement,
      microphone: () => ({ getAudioTracks: () => [track] }) as unknown as MediaStream,
      setNativeInputEnabled: async (enabled) => {
        nativeInput.push(enabled);
      },
      playbackInterrupted: (held) => playback.push(held),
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
      async selectRoute() {
        return state(false);
      },
      async offerNotifications() {
        notifications.push(id);
      },
      async stop(request) {
        stops.push(request.id);
      },
    },
  );

  await audio.start("media-call");
  expect(id).toBe("media-call");
  expect(controls.hidden).toBe(true);
  expect(notifications).toEqual([]);
  audio.showControls();
  expect(notifications).toEqual(["media-call"]);
  expect(controls.hidden).toBe(false);
  const first = id;
  mute.dispatchEvent(new Event("click"));
  expect(track.enabled).toBe(false);
  onState(state(true));
  onState(state(false));
  expect(playback).toEqual([true, false]);
  expect(track.enabled).toBe(false);
  mute.dispatchEvent(new Event("click"));
  expect(track.enabled).toBe(true);
  onState(state(true));
  expect(track.enabled).toBe(false);
  onState(state(false));
  expect(track.enabled).toBe(true);
  await audio.stop();
  expect(controls.hidden).toBe(true);
  expect(stops).toEqual([first]);
  expect(nativeInput).toEqual([false, true]);

  await audio.start();
  onEnd({ id: first });
  onState({ ...state(true), id: first });
  expect(ended).toEqual([]);
  expect(track.enabled).toBe(true);
  onEnd({ id });
  expect(ended).toEqual([id]);
  await audio.stop();
  audio.showControls();
  expect(notifications).toEqual(["media-call"]);
});
