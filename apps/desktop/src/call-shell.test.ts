import { describe, expect, test } from "bun:test";
import type { CallUsageRollup } from "@overseer/protocol";
import { formatCallTime, summarizeCallCost } from "@overseer/ui/call-cost";
import { FakeElement } from "@overseer/test-support";
import {
  carryTransform,
  createCallMeter,
  createCallMute,
  createLayoutCarrier,
} from "./call-shell.ts";

function muteFixture() {
  const button = new FakeElement();
  let tracks: Array<{ enabled: boolean }> = [];
  const mute = createCallMute({
    button: button as unknown as HTMLButtonElement,
    microphone: () => ({ getAudioTracks: () => tracks as MediaStreamTrack[] }),
  });
  return {
    mute,
    button,
    pressed: () => button.getAttribute("aria-pressed"),
    click: () => button.dispatch("click"),
    openMicrophone() {
      tracks = [{ enabled: true }];
      mute.apply();
      return tracks[0]!;
    },
  };
}

describe("microphone mute", () => {
  test("silences the microphone and says so, then opens it again", () => {
    const { mute, button, pressed, click, openMicrophone } = muteFixture();
    mute.setLive(true);
    const track = openMicrophone();
    expect(button.hidden).toBe(false);

    click();
    expect(track.enabled).toBe(false);
    expect(pressed()).toBe("true");
    expect(button.title).toBe("Unmute microphone");

    click();
    expect(track.enabled).toBe(true);
    expect(pressed()).toBe("false");
  });

  test("holds a mute chosen before the microphone opens", () => {
    const { mute, click, openMicrophone } = muteFixture();
    mute.setLive(true);
    click();
    expect(openMicrophone().enabled).toBe(false);
  });

  test("hanging up never reopens a muted microphone, and the next call starts unmuted", () => {
    const { mute, button, click, openMicrophone } = muteFixture();
    mute.setLive(true);
    const track = openMicrophone();
    click();

    mute.setLive(false);
    expect(track.enabled).toBe(false);
    expect(button.hidden).toBe(true);
    click();
    expect(mute.muted).toBe(false);

    mute.setLive(true);
    expect(openMicrophone().enabled).toBe(true);
  });
});

test("call time reads as a clock and grows into hours", () => {
  expect(formatCallTime(0)).toBe("00:00");
  expect(formatCallTime(374_900)).toBe("06:14");
  expect(formatCallTime(3_723_000)).toBe("1:02:03");
});

const cost = (totalCostUsd: number, reported: number, estimated: number, missing: number) =>
  summarizeCallCost({ totalCostUsd, costBasis: { reported, estimated, missing } });

describe("call cost", () => {
  test("marks what is estimated and what is left out", () => {
    expect(cost(0.18, 2, 0, 0)).toEqual({ short: "$0.18", full: "Cost so far $0.18" });
    expect(cost(0.18, 0, 2, 0)?.short).toBe("~$0.18");
    expect(cost(0.18, 1, 1, 1)).toEqual({
      short: "~$0.18+",
      full: "Estimated cost so far $0.18, not counting usage without a price",
    });
    expect(cost(0.004, 0, 1, 0)?.short).toBe("< $0.01");
    // A daemon that sends no basis has not said the amount is exact.
    expect(summarizeCallCost({ totalCostUsd: 0.18 })?.short).toBe("~$0.18");
  });

  test("never shows usage without a price as free", () => {
    expect(cost(0, 0, 0, 3)).toBeUndefined();
    expect(cost(Number.NaN, 1, 0, 0)).toBeUndefined();
  });
});

test("the meter runs for one call and carries nothing into the next", () => {
  let now = 1_000;
  let tick: (() => void) | undefined;
  const elements = {
    root: { hidden: true, title: "" },
    time: { textContent: "" },
    cost: { textContent: "", hidden: true },
    costLabel: { textContent: "" },
  };
  const meter = createCallMeter(elements, {
    now: () => now,
    every: (callback) => {
      tick = callback;
      return () => (tick = undefined);
    },
  });
  const rollup = {
    totalCostUsd: 0.18,
    costBasis: { reported: 1, estimated: 0, missing: 0 },
  } as CallUsageRollup;

  meter.setCost(rollup);
  expect(elements.cost.hidden).toBe(true);

  meter.start();
  now += 62_000;
  tick?.();
  meter.setCost(rollup);
  expect(elements.root.hidden).toBe(false);
  expect(elements.time.textContent).toBe("01:02");
  expect(elements.cost).toEqual({ textContent: "$0.18", hidden: false });
  expect(elements.root.title).toContain("Cost so far $0.18");

  meter.stop();
  expect(tick).toBeUndefined();
  expect(elements.root.hidden).toBe(true);

  meter.start();
  expect(elements.time.textContent).toBe("00:00");
  expect(elements.cost.hidden).toBe(true);
  expect(elements.costLabel.textContent).toBe("");
});

describe("carrying the portrait between layouts", () => {
  const full = { left: 100, top: 100, width: 200, height: 200 };
  const compact = { left: 10, top: 60, width: 50, height: 50 };

  test("starts an element from its old box", () => {
    expect(carryTransform(full, compact)).toBe("translate(165px, 115px) scale(4)");
    expect(carryTransform(full, full)).toBeUndefined();
    expect(carryTransform({ ...full, height: 0 }, compact)).toBeUndefined();
  });

  function movingElement() {
    const state = { layout: full, shown: undefined as typeof full | undefined };
    const starts: string[] = [];
    const element = {
      getBoundingClientRect: () => state.shown ?? state.layout,
      animate(frames: Array<{ transform: string }>) {
        starts.push(frames[0]!.transform);
        return { cancel: () => (state.shown = undefined), addEventListener() {} };
      },
    };
    return { state, starts, element: element as unknown as HTMLElement };
  }

  test("a reversal continues from the position on screen", () => {
    const { state, starts, element } = movingElement();
    const carry = createLayoutCarrier([element], { reduceMotion: () => false });
    carry(() => (state.layout = compact));

    const midway = { left: 50, top: 80, width: 100, height: 100 };
    state.shown = midway;
    carry(() => (state.layout = full));
    expect(starts).toEqual([carryTransform(full, compact)!, carryTransform(midway, full)!]);
  });

  test("reduced motion changes the layout without moving anything", () => {
    const { state, starts, element } = movingElement();
    createLayoutCarrier([element], { reduceMotion: () => true })(() => (state.layout = compact));
    expect(state.layout).toBe(compact);
    expect(starts).toEqual([]);
  });
});
