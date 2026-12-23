import { useLayoutEffect, useRef, type RefObject } from "react";

/** Marks every animation started here, so that they can be found and stopped together. */
export const WORKSPACE_MOTION = "workspace-motion";
const GLIDE = "cubic-bezier(0.2, 0.8, 0.23, 1)";

let reduced: MediaQueryList | undefined;

function stop(animations: Animation[]) {
  for (const animation of animations) if (animation.id === WORKSPACE_MOTION) animation.cancel();
}

function motionAllowed(): boolean {
  if (!reduced) {
    reduced = matchMedia("(prefers-reduced-motion: reduce)");
    reduced.addEventListener("change", ({ matches }) => {
      if (matches) stop(document.getAnimations());
    });
  }
  return !reduced.matches;
}

/**
 * Animates from the first keyframe to the element's own resting style, replacing any motion still
 * running there. Nothing outlives the animation, so interrupting it leaves the element at rest.
 */
export function animatePane(
  element: Element | null | undefined,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
) {
  if (!element) return;
  stop(element.getAnimations({ subtree: Boolean(options.pseudoElement) }));
  if (!motionAllowed()) return;
  element.animate(frames, {
    id: WORKSPACE_MOTION,
    easing: GLIDE,
    fill: "backwards",
    ...options,
  });
}

export function revealPane(element: Element | null | undefined, x: number, y: number, delay = 0) {
  animatePane(
    element,
    [
      { opacity: 0.35, translate: `${x}px ${y}px` },
      { opacity: 1, translate: "0px 0px" },
    ],
    { duration: 205, delay },
  );
}

const markOffset = (button: HTMLElement) =>
  parseFloat(getComputedStyle(button, "::before").translate.split(" ")[1] ?? "") || 0;

/** Where the selected background is drawn now, including partway through a move. */
export function selectionTop(button: HTMLElement): number {
  return button.getBoundingClientRect().top + markOffset(button);
}

/** Slides the selected background to `button` from where it was drawn before. */
export function moveSelection(button: HTMLElement, from: number) {
  stop(button.getAnimations({ subtree: true }));
  const distance = from - button.getBoundingClientRect().top;
  if (!distance) return;
  animatePane(button, [{ translate: `0px ${distance}px` }, { translate: "0px 0px" }], {
    duration: 195,
    pseudoElement: "::before",
  });
}

/** Runs `play` when a value replaces an earlier one, but not when the first value arrives. */
export function useValueChange(value: string | undefined, play: () => void) {
  const shown = useRef(value);
  useLayoutEffect(() => {
    const previous = shown.current;
    shown.current = value;
    if (previous !== undefined && value !== undefined && previous !== value) play();
    // Only the value decides when to play.
  }, [value]);
}

export function useRevealedValue<E extends HTMLElement>(value: string): RefObject<E | null> {
  const element = useRef<E>(null);
  useValueChange(value, () => revealPane(element.current, 0, 4));
  return element;
}
