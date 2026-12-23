/**
 * The Halo work label for the call and the text-only timeline: one wave that stays put while the
 * words roll over beneath it. Timing and travel follow the approved interactive design.
 */
import { createHaloWave, thinkingIndicatorEnabled } from "./halo-wave.ts";

const LEAVE_MS = 210;
const LEAVE_EASING = "cubic-bezier(.31,.08,.56,.81)";
/** The next label starts this long after the old one begins to leave. */
const ENTER_DELAY_MS = 165;
const ENTER_ACTIVE_MS = 300;
const ENTER_SETTLED_MS = 235;
const SETTLE_EASING = "cubic-bezier(.18,.78,.26,1)";
/** A taller label wrapped, so it travels less. */
const WRAPPED_HEIGHT = 28;

/** The floating bubble has neither class and keeps its own bars. */
export function usesHaloWorkLabel(element: HTMLElement) {
  return element.classList.contains("work-status") || element.classList.contains("chat-thinking");
}

function canMove(element: HTMLElement) {
  return (
    typeof element.animate === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    thinkingIndicatorEnabled()
  );
}

const pose = (y: number, tilt: number) =>
  `perspective(180px) translateY(${y}px) rotateX(${tilt}deg)`;

/** Where and how a caption looks now. One still waiting for its turn is invisible and just goes. */
function measureLeaving(caption: HTMLElement) {
  const label = caption.querySelector<HTMLElement>(".work-label");
  if (!label) return;
  const style = getComputedStyle(label);
  const opacity = Number(style.opacity);
  if (opacity <= 0.04) return;
  return { caption, label, opacity, color: style.color, box: label.getBoundingClientRect() };
}

export function renderHaloWorkLabel(
  element: HTMLElement,
  shown: HTMLElement | null,
  text: string,
  busy: boolean,
  wasBusy: boolean,
) {
  element.classList.add("halo-work");
  // A newer label wins over one that is still on its way out.
  element.querySelector(".work-caption[aria-hidden]")?.remove();

  // Questions, failures and completions that do not end running work swap in place.
  const moving = (busy || wasBusy) && (shown?.textContent ?? "") !== text && canMove(element);
  // Measured before anything below changes the layout.
  const leaving = moving && shown ? measureLeaving(shown) : undefined;
  let wave = element.querySelector<HTMLElement>(".halo-wave");
  const waveBox = moving ? wave?.getBoundingClientRect() : undefined;

  if (busy && !wave) {
    wave = createHaloWave();
    element.prepend(wave);
  } else if (!busy) {
    wave?.remove();
    wave = null;
  }

  if (leaving) leaving.caption.setAttribute("aria-hidden", "true");
  else shown?.remove();

  let label: HTMLElement | undefined;
  if (text) {
    const caption = document.createElement("span");
    caption.className = "work-caption";
    label = document.createElement("span");
    label.className = "work-label";
    label.textContent = text;
    caption.append(label);
    element.append(caption);
  }
  if (!moving) return;

  if (leaving) {
    const { caption, label: old, box, opacity, color } = leaving;
    // Freeze it where it was: the block around it may have just changed shape or color.
    const surface = element.getBoundingClientRect();
    caption.style.left = `${box.left - surface.left}px`;
    caption.style.top = `${box.top - surface.top}px`;
    caption.style.width = `${box.width + 0.25}px`;
    old.style.color = color;
    const travel = box.height > WRAPPED_HEIGHT ? 7 : 11;
    const exit = old.animate(
      [
        { opacity, transform: pose(0, 0) },
        { offset: 0.5, opacity: opacity * 0.34 },
        { opacity: 0, transform: pose(-travel, 26) },
      ],
      { duration: LEAVE_MS, easing: LEAVE_EASING, fill: "forwards" },
    );
    const discard = () => caption.remove();
    exit.addEventListener("finish", discard);
    exit.addEventListener("cancel", discard);
  }

  const delay = leaving ? ENTER_DELAY_MS : 0;
  if (wave) {
    const next = wave.getBoundingClientRect();
    if (!waveBox) {
      wave.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 220,
        delay,
        easing: SETTLE_EASING,
        fill: "backwards",
      });
    } else if (waveBox.left !== next.left || waveBox.top !== next.top) {
      const dx = waveBox.left - next.left;
      wave.animate(
        [{ transform: `translate(${dx}px, ${waveBox.top - next.top}px)` }, { transform: "none" }],
        { duration: 295, delay: dx < 0 ? 0 : 120, easing: SETTLE_EASING, fill: "backwards" },
      );
    }
  }
  if (label) {
    const lift = label.getBoundingClientRect().height > WRAPPED_HEIGHT ? 5 : 9;
    label.animate(
      [
        { opacity: 0, transform: pose(lift, -29) },
        { offset: 0.55, opacity: 0.32 },
        { offset: 0.88, opacity: 0.73 },
        { opacity: 1, transform: pose(0, 0) },
      ],
      {
        duration: busy ? ENTER_ACTIVE_MS : ENTER_SETTLED_MS,
        delay,
        easing: SETTLE_EASING,
        fill: "backwards",
      },
    );
  }
}
