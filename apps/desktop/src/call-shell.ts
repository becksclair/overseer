/**
 * The pieces of the Halo call shell that hold their own state: the microphone mute, the call time
 * and cost, and the movement that carries the portrait between the full and compact layouts.
 */
import type { CallUsageRollup } from "@overseer/protocol";

type MuteButton = Pick<HTMLButtonElement, "hidden" | "title" | "setAttribute" | "addEventListener">;

/** Mutes the owner's microphone for one call. The next call always starts unmuted. */
export function createCallMute(options: {
  button: MuteButton;
  microphone(): Pick<MediaStream, "getAudioTracks"> | undefined;
  onChange?(muted: boolean): void;
}) {
  const { button } = options;
  let live = false;
  let muted = false;

  function apply() {
    // A disabled track sends silence, so capture, analysis swaps and reconnects need no rewiring.
    // A call that is hanging up keeps its tracks as they are: a muted microphone never reopens.
    if (live)
      for (const track of options.microphone()?.getAudioTracks() ?? []) track.enabled = !muted;
    button.hidden = !live;
    button.setAttribute("aria-pressed", String(muted));
    button.title = muted ? "Unmute microphone" : "Mute microphone";
    options.onChange?.(muted);
  }

  button.addEventListener("click", () => {
    if (!live) return;
    muted = !muted;
    apply();
  });

  return {
    /** Also call this when the microphone opens, so a mute chosen while connecting holds. */
    apply,
    setLive(next: boolean) {
      if (next !== live) muted = false;
      live = next;
      apply();
    },
    get muted() {
      return muted;
    },
  };
}

const pad = (value: number) => String(value).padStart(2, "0");

export function formatCallTime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const rest = `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** The running cost in the width of a title bar, and in full for a screen reader and tooltip. */
export function summarizeCallCost(rollup: Pick<CallUsageRollup, "totalCostUsd" | "costBasis">) {
  const { totalCostUsd: amount, costBasis: basis } = rollup;
  if (!Number.isFinite(amount)) return undefined;
  if (basis?.missing && !basis.reported && !basis.estimated) return undefined;

  const value = amount > 0 && amount < 0.01 ? "< $0.01" : usd.format(amount);
  const estimated = !basis || basis.estimated > 0;
  return {
    short: `${estimated && amount >= 0.01 ? "~" : ""}${value}${basis?.missing ? "+" : ""}`,
    full: `${estimated ? "Estimated cost" : "Cost"} so far ${value}${
      basis?.missing ? ", not counting usage without a price" : ""
    }`,
  };
}

interface MeterElements {
  root: Pick<HTMLElement, "hidden" | "title">;
  time: Pick<HTMLElement, "textContent">;
  cost: Pick<HTMLElement, "textContent" | "hidden">;
  costLabel: Pick<HTMLElement, "textContent">;
}

/** Shows how long the call has run and what it has cost. A missing cost stays missing. */
export function createCallMeter(
  elements: MeterElements,
  clock = {
    now: () => performance.now(),
    every: (callback: () => void, ms: number) => {
      const timer = setInterval(callback, ms);
      return () => clearInterval(timer);
    },
  },
) {
  const { root, time, cost, costLabel } = elements;
  let startedAt = 0;
  let stopClock: (() => void) | undefined;

  function showCost(summary: ReturnType<typeof summarizeCallCost>) {
    cost.hidden = !summary;
    cost.textContent = summary?.short ?? "";
    costLabel.textContent = summary ? `${summary.full}. ` : "";
    root.title = summary ? `${summary.full} · Open usage & cost` : "Open usage & cost";
  }
  const tick = () => {
    time.textContent = formatCallTime(clock.now() - startedAt);
  };

  return {
    start() {
      stopClock?.();
      startedAt = clock.now();
      showCost(undefined);
      tick();
      root.hidden = false;
      stopClock = clock.every(tick, 1000);
    },
    setCost(rollup: CallUsageRollup) {
      if (stopClock) showCost(summarizeCallCost(rollup));
    },
    stop() {
      stopClock?.();
      stopClock = undefined;
      root.hidden = true;
    },
  };
}

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where an element has to start so that it appears not to have moved from its old box. */
export function carryTransform(before: Box, after: Box): string | undefined {
  if (!before.height || !after.height) return undefined;
  const x = before.left + before.width / 2 - (after.left + after.width / 2);
  const y = before.top + before.height / 2 - (after.top + after.height / 2);
  const scale = before.height / after.height;
  if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(scale - 1) < 0.005) return undefined;
  return `translate(${x}px, ${y}px) scale(${scale})`;
}

/**
 * Carries elements from where they are now to where a layout change puts them. A newer change picks
 * up from the position on screen, so reversing the drawer halfway never jumps.
 */
export function createLayoutCarrier(
  elements: readonly HTMLElement[],
  options: { reduceMotion(): boolean; durationMs?: number },
) {
  const active = new Map<HTMLElement, Animation>();
  return (change: () => void) => {
    const before = elements.map((element) => element.getBoundingClientRect());
    for (const animation of active.values()) animation.cancel();
    active.clear();
    change();
    if (options.reduceMotion()) return;

    const moves = elements.map((element, index) =>
      carryTransform(before[index]!, element.getBoundingClientRect()),
    );
    elements.forEach((element, index) => {
      if (!moves[index]) return;
      const animation = element.animate([{ transform: moves[index] }, { transform: "none" }], {
        duration: options.durationMs ?? 360,
        easing: "cubic-bezier(0.2, 0.85, 0.2, 1)",
      });
      active.set(element, animation);
      animation.addEventListener("finish", () => {
        if (active.get(element) === animation) active.delete(element);
      });
    });
  };
}
