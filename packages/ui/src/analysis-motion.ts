/**
 * Presentation motion for entering and leaving the Analysis console. Nothing here reads the
 * controller, the call or its audio: the console is already live underneath, and every animation
 * settles on the layout the page has anyway, so cancelling one at any point is always safe.
 */

const DURATION = 1_180;
/** Portrait edge as a share of the orb on the call, and of the dial in the console. */
const ORB_FACE = 0.82;
const DIAL_FACE = 0.742;

const LAND = "cubic-bezier(0.33, 1, 0.68, 1)";
const GLIDE = "cubic-bezier(0.37, 0, 0.63, 1)";

const VANISH: Keyframe[] = [{ opacity: 1 }, { opacity: 0 }];

type Box = { x: number; y: number; width: number; height: number };

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const easeOut = (t: number) => 1 - (1 - t) ** 3;

function visibleBox(element: Element | null | undefined): Box | null {
  if (!element) return null;
  if (element.checkVisibility?.({ visibilityProperty: true }) === false) return null;
  const { x, y, width, height } = element.getBoundingClientRect();
  const onScreen =
    width > 0 && height > 0 && x < innerWidth && y < innerHeight && x + width > 0 && y + height > 0;
  return onScreen ? { x, y, width, height } : null;
}

const callOrb = () => document.querySelector<HTMLElement>(".voice-stage .voice-orb");
const callControls = () =>
  document.querySelector<HTMLElement>("[data-halo-call-controls]") ??
  document.querySelector<HTMLElement>("#call-audio");

/** The user's own words as the open conversation shows them, when they are on screen. */
function spokenBubble(words: string): HTMLElement | null {
  const bubble = [
    ...document.querySelectorAll<HTMLElement>(".chat-row--user .chat-bubble"),
  ].findLast(({ textContent }) => textContent?.trim() === words);
  // A closed conversation keeps its bubbles, faded out.
  return bubble?.checkVisibility?.({ opacityProperty: true }) ? bubble : null;
}

/** An arc between the call's portrait and the dial, sampled because the path is not a CSS curve. */
function dialFlight(orb: Box, dial: Box): Keyframe[] {
  const size = (orb.width * ORB_FACE) / DIAL_FACE;
  const x = orb.x + orb.width / 2 - size / 2 - dial.x;
  const y = orb.y + orb.height / 2 - size / 2 - dial.y;
  const scale = size / dial.width;
  return Array.from({ length: 25 }, (_, index) => {
    const travel = easeOut(index / 24);
    const arc = Math.sin(travel * Math.PI);
    const left = x * (1 - travel) - 27 * arc;
    const top = y * (1 - travel) + 38 * arc;
    const zoom = scale + (1 - scale) * travel;
    return {
      transformOrigin: "0 0",
      transform: `translate(${left}px, ${top}px) scale(${zoom})`,
    };
  });
}

function shift(from: Box, to: Box): string {
  return `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width})`;
}

function timeline() {
  const running: Animation[] = [];
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup: Array<() => void> = [];
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    for (const animation of running) animation.cancel();
    for (const undo of cleanup) undo();
  };
  return {
    end,
    pause: () => {
      clearTimeout(timer);
      for (const animation of running) animation.pause();
    },
    onEnd: (undo: () => void) => cleanup.push(undo),
    run(
      target: Element | null | undefined,
      from: number,
      to: number,
      frames: Keyframe[],
      easing = LAND,
      fill: FillMode = "backwards",
    ) {
      if (!target) return;
      running.push(
        target.animate(frames, {
          delay: from * DURATION,
          duration: (to - from) * DURATION,
          easing,
          fill,
        }),
      );
    },
    start(until: number) {
      timer = setTimeout(end, until * DURATION);
      window.addEventListener("resize", end);
      cleanup.push(() => window.removeEventListener("resize", end));
    },
  };
}

const appear = (dx = 0, dy = 0): Keyframe[] => [
  { opacity: 0, transform: `translate(${dx}px, ${dy}px)` },
  { opacity: 1, transform: "none" },
];

/** Carry the portrait, the spoken words and the call controls into the console as it draws. */
export function playAnalysisEnter(shell: HTMLElement): () => void {
  if (reducedMotion() || !shell.animate) return () => {};
  const { run, start, pause, end, onEnd } = timeline();
  const one = (selector: string) => shell.querySelector<HTMLElement>(selector);
  const all = (selector: string) => [...shell.querySelectorAll<HTMLElement>(selector)];
  const fade: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];

  shell.dataset.motion = "enter";
  onEnd(() => delete shell.dataset.motion);

  run(one(".ac-veil"), 0.06, 0.4, fade, GLIDE);
  run(one(".ac-bar"), 0.08, 0.42, fade, GLIDE);
  run(one(".ac-stats"), 0.08, 0.42, [{ borderColor: "transparent" }, {}], GLIDE);

  const dial = one(".ac-stats .ac-dial");
  const dialBox = visibleBox(dial);
  const orb = callOrb();
  const orbBox = visibleBox(orb);
  if (dial && dialBox && orbBox) {
    run(dial, 0.045, 0.67, dialFlight(orbBox, dialBox), "linear");
    // The dial already shows the same face in the same place, so the original can step aside.
    run(orb, 0, 0.08, VANISH, "linear", "forwards");
    run(dial.querySelector(".ac-dial__face"), 0, 0.08, fade, "linear");
  } else {
    run(dial, 0.3, 0.6, fade);
  }
  run(one(".ac-stats .ac-dial__ring"), 0.26, 0.67, [
    { opacity: 0, transform: "rotate(60deg)" },
    { opacity: 1, transform: "none" },
  ]);

  run(one(".ac-identity__text"), 0.35, 0.64, appear(10));
  all(".ac-metric").forEach((metric, index) =>
    run(metric, 0.3 + 0.037 * index, 0.56 + 0.037 * index, appear(18)),
  );

  run(one(".ac-rail"), 0.35, 0.64, fade);
  all(".ac-turn").forEach((turn, index) => {
    const wait = 0.024 * Math.min(index, 8);
    run(turn, 0.35 + wait, 0.61 + wait, appear(-24));
  });

  const words = one(".ac-spoken__words");
  const wordsBox = visibleBox(words);
  const bubble =
    shell.dataset.layout !== "phone" && wordsBox && spokenBubble(words!.textContent!.trim());
  const bubbleBox = bubble ? visibleBox(bubble) : null;
  if (bubble && bubbleBox && wordsBox) {
    const from = getComputedStyle(bubble);
    const x = bubbleBox.x + parseFloat(from.paddingLeft) - wordsBox.x;
    const y = bubbleBox.y + parseFloat(from.paddingTop) - wordsBox.y;
    const zoom = parseFloat(from.fontSize) / parseFloat(getComputedStyle(words!).fontSize);
    run(
      words,
      0.09,
      0.63,
      [
        {
          transformOrigin: "0 0",
          transform: `translate(${x}px, ${y}px) scale(${zoom})`,
          color: from.color,
        },
        { transformOrigin: "0 0", transform: "none" },
      ],
      GLIDE,
    );
    run(bubble, 0, 0.08, VANISH, "linear", "forwards");
  } else {
    run(words, 0.52, 0.71, fade, GLIDE);
  }
  for (const label of all(".ac-spoken > .ac-eyebrow")) run(label, 0.5, 0.75, fade);
  run(one(".ac-spoken__reply"), 0.5, 0.75, appear(0, 9));
  run(one(".ac-lenses"), 0.5, 0.75, fade);

  run(one(".ac-panel"), 0.45, 0.72, fade);
  all(".ac-col").forEach((column, index) =>
    run(column, 0.55 + 0.094 * index, 0.77 + 0.094 * index, [
      { opacity: 0, transform: "translateX(-12px) scale(0.96)" },
      { opacity: 1, transform: "none" },
    ]),
  );
  run(
    one(".ac-links"),
    0.6,
    0.91,
    [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }],
    "linear",
  );

  run(one(".ac-strip"), 0.72, 1, appear(0, 8));
  run(one(".ac-inspector"), 0.72, 1, shell.dataset.layout === "phone" ? appear(0, 35) : appear(35));

  run(one(".ac-dock"), 0.3, 0.6, [{ borderColor: "transparent" }, {}], GLIDE);
  for (const side of all(".ac-dock__side")) run(side, 0.3, 0.6, fade);
  const keys = one(".ac-keys");
  const keysBox = visibleBox(keys);
  const controls = callControls();
  const controlsBox = visibleBox(controls);
  if (keys && keysBox && controlsBox) {
    run(
      keys,
      0.08,
      0.56,
      [
        { transformOrigin: "0 0", transform: shift(controlsBox, keysBox) },
        { transformOrigin: "0 0", transform: "none" },
      ],
      GLIDE,
    );
    run(controls, 0, 0.08, VANISH, "linear", "forwards");
  }

  start(1);
  // Keep the pressed target under the pointer. Settling on pointerdown can move a
  // button before pointerup, so the browser sends its click to a different element.
  const hold = () => {
    pause();
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("blur", end);
  };
  shell.addEventListener("pointerdown", hold, { capture: true });
  shell.addEventListener("keydown", end, { capture: true });
  onEnd(() => {
    shell.removeEventListener("pointerdown", hold, { capture: true });
    window.removeEventListener("pointerup", end, true);
    window.removeEventListener("pointercancel", end, true);
    window.removeEventListener("blur", end);
    shell.removeEventListener("keydown", end, { capture: true });
  });
  return end;
}

const FRAMES = ".ac-metric, .ac-turn, .ac-node, .ac-inspector, .ac-plot, .ac-strip";

/**
 * Fold the console back into the call. The private record leaves the page before this starts, so
 * what moves is an empty instrument: outlines, the dial and the control icons, with no text in it.
 */
export function playAnalysisExit(shell: HTMLElement): () => void {
  if (reducedMotion() || !shell.animate) return () => {};
  const { run, start, end, onEnd } = timeline();
  const add = (className: string, box?: Box) => {
    const element = document.createElement("div");
    element.className = className;
    if (box) {
      element.style.left = `${box.x}px`;
      element.style.top = `${box.y}px`;
      element.style.width = `${box.width}px`;
      element.style.height = `${box.height}px`;
    }
    ghost.append(element);
    return element;
  };
  const carry = (source: Element, box: Box) => {
    const holder = add("ac-ghost__part", box);
    const copy = source.cloneNode(true) as Element;
    for (const text of copy.querySelectorAll("text")) text.remove();
    for (const element of [copy, ...copy.querySelectorAll("*")])
      for (const name of ["aria-label", "title", "id"]) element.removeAttribute(name);
    holder.append(copy);
    return holder;
  };

  const ghost = document.createElement("div");
  ghost.className = "ac-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  onEnd(() => ghost.remove());

  run(add("ac-veil"), 0.08, 0.46, VANISH, GLIDE, "both");
  for (const element of [...shell.querySelectorAll(FRAMES)].slice(0, 48)) {
    const box = visibleBox(element);
    if (!box) continue;
    const early = 0.16 * (1 - Math.min(1, box.x / innerWidth));
    run(
      add("ac-ghost__frame", box),
      early,
      early + 0.22,
      [{ opacity: 0.8 }, { opacity: 0, transform: "translateX(14px)" }],
      GLIDE,
      "both",
    );
  }

  const dial = shell.querySelector(".ac-stats .ac-dial");
  const dialBox = visibleBox(dial);
  const orb = callOrb();
  const orbBox = visibleBox(orb);
  if (dial && dialBox) {
    const copy = carry(dial, dialBox);
    if (orb && orbBox) {
      run(copy, 0.06, 0.68, dialFlight(orbBox, dialBox).toReversed(), "linear", "both");
      run(copy.querySelector(".ac-dial__face"), 0.68, 0.82, VANISH, GLIDE, "both");
      run(orb, 0, 0.8, [{ opacity: 0 }, { opacity: 0, offset: 0.8 }, { opacity: 1 }], "linear");
    } else {
      run(copy, 0, 0.3, VANISH, GLIDE, "both");
    }
    run(
      copy.querySelector(".ac-dial__ring"),
      0.3,
      0.6,
      [
        { opacity: 1, transform: "none" },
        { opacity: 0, transform: "rotate(60deg)" },
      ],
      GLIDE,
      "both",
    );
  }

  const keys = shell.querySelector(".ac-keys");
  const keysBox = visibleBox(keys);
  const controls = callControls();
  const controlsBox = visibleBox(controls);
  if (keys && keysBox) {
    const copy = carry(keys, keysBox);
    if (controlsBox) {
      run(
        copy,
        0.06,
        0.54,
        [
          { transformOrigin: "0 0", transform: "none" },
          { transformOrigin: "0 0", transform: shift(controlsBox, keysBox) },
        ],
        GLIDE,
        "both",
      );
      run(
        controls,
        0,
        0.62,
        [{ opacity: 0 }, { opacity: 0, offset: 0.86 }, { opacity: 1 }],
        "linear",
      );
    }
    run(copy.firstElementChild, 0.4, 0.62, VANISH, GLIDE, "both");
  }

  document.body.append(ghost);
  start(0.84);
  return end;
}
