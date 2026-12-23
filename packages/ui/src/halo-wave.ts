/**
 * The Halo work indicator: three irregular dotted swells with a soft afterglow, ported from the
 * approved interactive design. It is a custom element, so leaving the page always stops it.
 */

const TAG = "halo-wave";
const FRAME_MS = 1000 / 30;
const AFTERGLOW_SECONDS = 0.22;
/** The composed still shown with reduced motion. */
const STILL_SECONDS = 0.72;
const TAU = Math.PI * 2;

/** Written by Chat appearance in chat/preferences.tsx. */
const CHAT_PREFERENCES_KEY = "overseer.chatPreferences";

/** The "Thinking indicator" chat preference, on unless it was turned off. */
export function thinkingIndicatorEnabled(): boolean {
  try {
    return (
      JSON.parse(window.localStorage.getItem(CHAT_PREFERENCES_KEY) ?? "{}")?.thinking !== false
    );
  } catch {
    return true;
  }
}

export interface HaloWaveFrame {
  width: number;
  height: number;
  tint: string;
  core: string;
}

export interface HaloWaveTrail {
  afterglow?: Float32Array;
  paintedAt?: number;
}

const square = (value: number) => value * value;

/** One of the three swells at horizontal position `x`. Drift stays bounded so they keep weaving. */
function swell(x: number, t: number, k: number, scale: number) {
  const u = t - 0.43 * k;
  const phase = TAU * (1.82 * x - 0.366 * u) + 0.34 * Math.sin(1.33 * u - 4.1 * x + 0.49 * k);
  const clock =
    k === 0 ? 1.64 * u - 3.4 * x : k === 1 ? 1.33 * u + 3.1 * x + 0.78 : 1.04 * u - 4.7 * x + 1.79;
  const rise = 0.5 + 0.5 * Math.sin(clock + 0.85 * Math.sin(0.71 * u + 5 * x + 1.66 * k));
  const reach = 1.26 + 1.84 * rise + 0.38 * Math.sin(2.42 * u - 6.2 * x + 2.1 * k);
  const drift =
    1.1 * k + 0.43 * Math.sin((1.58 - 0.27 * k) * u + (k === 1 ? 4 : -3.8) * x + 2.3 * k);
  const fine = 0.36 * Math.sin(phase * 1.8 + 3.02 * k - 0.37 + 0.33 * u);
  const lift = 0.48 * Math.sin(6 * x - 0.86 * u + 1.32 * k);
  const value = reach * Math.sin(phase + drift) + fine + lift;
  const size = Math.abs(value);
  return (
    scale * (size > 3.1 ? Math.sign(value) * (3.1 + 0.85 * Math.tanh((size - 3.1) / 0.85)) : value)
  );
}

export function paintHaloWave(
  context: CanvasRenderingContext2D,
  trail: HaloWaveTrail,
  { width, height, tint, core }: HaloWaveFrame,
  t: number,
) {
  const rows = width < 40 ? 7 : 9;
  const columns = rows === 7 ? 18 : 24;
  const scale = rows === 7 ? 0.75 : 1;
  const dx = width / columns;
  const dy = height / rows;

  // Each dot fades from its recent peak, independent of the display refresh rate.
  if (trail.afterglow?.length !== columns * rows)
    trail.afterglow = new Float32Array(columns * rows);
  const afterglow = trail.afterglow;
  const decay =
    trail.paintedAt === undefined
      ? 0
      : Math.exp(-Math.max(0, t - trail.paintedAt) / AFTERGLOW_SECONDS);
  trail.paintedAt = t;

  context.clearRect(0, 0, width, height);
  for (let i = 0; i < columns; i++) {
    const x = (i + 0.5) / columns;
    // A continuous crest across the center, with wider, dimmer traces at the tips.
    const middle = Math.sin(Math.PI * x);
    const taper = middle ** 1.22;
    const edge = 0.14 + 0.86 * middle ** 1.18;
    const spread = 0.49 + 0.52 * (1 - middle) ** 1.4;
    const a = swell(x, t, 0, scale) * taper;
    const b = swell(x, t, 1, scale) * taper;
    const d = swell(x, t, 2, scale) * taper;
    const focus = 0.5 + 0.5 * Math.sin(7 * x - 2.38 * t + 0.49 * Math.sin(0.83 * t));
    const front = 0.5 + 0.5 * Math.sin(10.5 * x - 1.95 * t + 1);
    const third =
      0.49 + 0.24 * (0.5 + 0.5 * Math.sin(1.24 * t - 7.7 * x + 0.84 * Math.sin(0.73 * t)));

    for (let j = 0; j < rows; j++) {
      const y = j - (rows - 1) / 2;
      const index = i * rows + j;
      const one = Math.exp(-square(y - a) / spread) * (0.68 + 0.32 * front);
      const two = Math.exp(-square(y - b) / spread) * (1 - 0.32 * front);
      const three = Math.exp(-square(y - d) / (spread - 0.03)) * third;
      const peak = Math.max(one, two, three);
      const head = Math.min(1, peak + 0.13 * (one + two + three - peak)) * edge;
      const tail = afterglow[index]! * decay;
      afterglow[index] = Math.max(tail, head);
      const strength = head + 0.35 * tail * (1 - head);
      const fade = (0.11 + 0.89 * middle) * (1 - 0.32 * square(y / 4));

      context.beginPath();
      context.arc(
        (i + 0.5) * dx,
        (j + 0.5) * dy,
        Math.min(dx, dy) * (0.265 + 0.171 * strength),
        0,
        TAU,
      );
      context.globalAlpha = Math.min(1, 0.15 * fade + 1.12 * strength);
      context.fillStyle = tint;
      context.fill();
      if (head > 0.4) {
        context.globalAlpha =
          (head - 0.4) *
          (0.16 + 0.96 * focus) *
          middle *
          (0.5 + 0.5 * Math.max(one * front, two * (1 - front), three));
        context.fillStyle = core;
        context.fill();
      }
    }
  }
  context.globalAlpha = 1;
}

function defineHaloWave() {
  if (customElements.get(TAG)) return;
  customElements.define(
    TAG,
    class extends HTMLElement {
      private readonly canvas = document.createElement("canvas");
      private readonly reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
      private readonly scheme = matchMedia("(prefers-color-scheme: dark)");
      private readonly observer = new ResizeObserver(() => this.reset());
      private trail: HaloWaveTrail = {};
      private frame = 0;
      private painted = 0;

      connectedCallback() {
        if (!this.canvas.parentNode) this.append(this.canvas);
        this.reducedMotion.addEventListener("change", this.reset);
        this.scheme.addEventListener("change", this.reset);
        document.addEventListener("visibilitychange", this.reset);
        window.addEventListener(CHAT_PREFERENCES_KEY, this.applyPreference);
        window.addEventListener("storage", this.applyPreference);
        this.observer.observe(this);
        this.hidden = !thinkingIndicatorEnabled();
        this.reset();
      }

      disconnectedCallback() {
        this.reducedMotion.removeEventListener("change", this.reset);
        this.scheme.removeEventListener("change", this.reset);
        document.removeEventListener("visibilitychange", this.reset);
        window.removeEventListener(CHAT_PREFERENCES_KEY, this.applyPreference);
        window.removeEventListener("storage", this.applyPreference);
        this.observer.disconnect();
        cancelAnimationFrame(this.frame);
      }

      private applyPreference = () => {
        const hidden = !thinkingIndicatorEnabled();
        if (this.hidden === hidden) return;
        this.hidden = hidden;
        this.reset();
      };

      /** Restarts at the current size and colors, or stays stopped while nobody can see it. */
      private reset = () => {
        cancelAnimationFrame(this.frame);
        const width = this.clientWidth;
        const height = this.clientHeight;
        const context = this.canvas.getContext("2d");
        if (!context || !this.isConnected || document.hidden || this.hidden || !width) return;
        const ratio = Math.max(2, Math.min(3, devicePixelRatio));
        this.canvas.width = Math.round(width * ratio);
        this.canvas.height = Math.round(height * ratio);
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        this.trail = {};

        const style = getComputedStyle(this);
        const paint = (now: number, seconds: number) => {
          this.painted = now;
          const core = style.getPropertyValue("--halo-wave-core").trim() || "#fff3f7";
          paintHaloWave(context, this.trail, { width, height, tint: style.color, core }, seconds);
        };
        const still = this.reducedMotion.matches;
        const now = performance.now();
        // The shared clock keeps the phase when the wave is rebuilt.
        paint(now, still ? STILL_SECONDS : now / 1000);
        if (still) return;
        const loop = (time: number) => {
          if (time - this.painted >= FRAME_MS - 1) paint(time, time / 1000);
          this.frame = requestAnimationFrame(loop);
        };
        this.frame = requestAnimationFrame(loop);
      };
    },
  );
}

export function createHaloWave(): HTMLElement {
  defineHaloWave();
  const wave = document.createElement(TAG);
  wave.className = "halo-wave";
  wave.setAttribute("aria-hidden", "true");
  return wave;
}
