import { expect, test } from "bun:test";
import { type WatchState, watchView } from "./watch-settings.ts";

const state: WatchState = {
  phase: "idle",
  available: "19.47.0",
  watch: "Galaxy Watch8",
  installed: "19.46.0",
  isCurrent: false,
  isLooking: false,
  isOverWifi: false,
  isHotspot: false,
  isApart: false,
  isMissing: false,
  isWaiting: false,
  isWrongCode: false,
  percent: -1,
};
const taps = (changes: Partial<WatchState>) =>
  watchView({ ...state, ...changes }).taps.map(({ tap }) => tap);

test("a watch with an older version gets the update first", () => {
  expect(watchView(state).taps[0]).toEqual({ tap: "start", label: "Update watch app" });
  expect(watchView({ ...state, installed: undefined }).taps[0]).toEqual({
    tap: "start",
    label: "Install watch app",
  });
  expect(taps({ installed: "19.47.0", isCurrent: true })).toEqual(["look"]);
});

test("without a connected watch it can still go over Wi-Fi", () => {
  expect(taps({ watch: undefined, installed: undefined })).toEqual(["look", "start"]);
});

test("it only says that the watch has the version once the watch has reported it", () => {
  const unheard = watchView({ ...state, phase: "done", installed: undefined, isOverWifi: true });
  expect(unheard.tone).toBe("action");
  expect(unheard.detail).toContain("Open Overseer on the watch");

  const reported = watchView({ ...state, phase: "done", installed: "19.47.0", isCurrent: true });
  expect(reported.tone).toBe("ready");
  expect(reported.title).toBe("The watch has Overseer 19.47.0");
});

test("the network step names the network that the phone offers", () => {
  const wifi = watchView({ ...state, phase: "guide", step: "network" });
  const hotspot = watchView({ ...state, phase: "guide", step: "network", isHotspot: true });
  expect(wifi.title).toContain("same Wi-Fi");
  expect(hotspot.title).toContain("this phone's hotspot");
  expect(hotspot.taps.map(({ tap }) => tap)).toContain("openHotspotSettings");
});

test("a watch that is not found on a Wi-Fi may be looked for there again", () => {
  expect(taps({ phase: "guide", step: "hotspot", isApart: true })).toEqual([
    "openHotspotSettings",
    "back",
    "cancel",
  ]);
  expect(taps({ phase: "guide", step: "hotspot" })).toEqual(["openHotspotSettings", "cancel"]);
});

test("nothing offers to stop once the watch installs", () => {
  expect(taps({ phase: "sending", percent: 40 })).toEqual(["cancel"]);
  expect(taps({ phase: "installing" })).toEqual([]);
});

test("a failure passes on what the watch said", () => {
  expect(
    watchView({ ...state, phase: "failed", reason: "refused", detail: "Failure [X]" }).detail,
  ).toContain("Failure [X]");
});
