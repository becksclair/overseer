const DURATION = 1_180;
const ORB_FACE = 0.82;
const DIAL_FACE = 0.742;

const LAND = "cubic-bezier(0.33, 1, 0.68, 1)";
const GLIDE = "cubic-bezier(0.37, 0, 0.63, 1)";
const SETTLE = "cubic-bezier(0.2, 0.8, 0.23, 1)";

const VANISH: Keyframe[] = [{ opacity: 1 }, { opacity: 0 }];
// A delayed fade must not leave an invisible button live during its delay.
const HIDDEN = { opacity: 0, visibility: "hidden" };
const FADE: Keyframe[] = [HIDDEN, { opacity: 1, visibility: "visible" }];
const KEYS_LANDED = 0.54;
const FACE_LANDED = 0.955;

/** Marks the short selection animations, so a change of motion preference can stop them. */
const SELECTION = "analysis-selection";

type Box = { x: number; y: number; width: number; height: number };

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)");
const still = (element: Element) => calm().matches || !element.animate;
const easeOut = (t: number) => 1 - (1 - t) ** 3;

function boxOf(element: Element): Box {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

const within = (from: number, to: number, start: number, end: number) =>
  [Math.max(from, start), Math.min(to, end)] as const;

/** The part of an element that its scrolling and clipping ancestors leave on screen. */
function visiblePart(element: Element): Box | null {
  if (element.checkVisibility?.({ visibilityProperty: true }) === false) return null;
  const box = boxOf(element);
  let [left, top, right, bottom] = [0, 0, innerWidth, innerHeight];
  for (
    let parent = element.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const clip = boxOf(parent);
    if (overflowX !== "visible") [left, right] = within(left, right, clip.x, clip.x + clip.width);
    if (overflowY !== "visible") [top, bottom] = within(top, bottom, clip.y, clip.y + clip.height);
  }
  [left, right] = within(left, right, box.x, box.x + box.width);
  [top, bottom] = within(top, bottom, box.y, box.y + box.height);
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

/** An element's whole box, when at least half of it can be seen. */
function visibleBox(element: Element | null | undefined): Box | null {
  const part = element && visiblePart(element);
  if (!part) return null;
  const box = boxOf(element);
  return part.width * part.height >= (box.width * box.height) / 2 ? box : null;
}

const callOrb = () => document.querySelector<HTMLElement>(".voice-stage .voice-orb");

/**
 * Match each console control to the one it mirrors in the call. Both rows start with the microphone
 * and finish with End call. Either row can hold a control the other lacks, which has no partner.
 */
function pairCallKeys(shell: HTMLElement) {
  const round = [
    ...document.querySelectorAll<HTMLElement>(
      ".voice-stage :is(.voice-controls, .halo-controls) button",
    ),
  ].flatMap((element) => {
    const box = visibleBox(element);
    return box && Math.abs(box.width - box.height) < 2 ? [{ element, box }] : [];
  });
  const keys = [...shell.querySelectorAll<HTMLElement>(".ac-key")];
  return keys.flatMap((key, index) => {
    const box = visibleBox(key);
    const call =
      index === keys.length - 1 ? round.at(-1) : index < round.length - 1 ? round[index] : null;
    return box ? [{ key, box, call }] : [];
  });
}

const tint = (element: Element): Keyframe => {
  const { color, borderColor, backgroundColor } = getComputedStyle(element);
  return { color, borderColor, backgroundColor };
};

/** Parts of the call that step aside. The orb and the controls travel instead. */
const callPage = () =>
  [
    [".page-header", -6],
    [".voice-stage #call-meter", -6],
    [".voice-stage .halo-name", 15],
    [".voice-stage .voice-caption", 15],
    [".thread-feed", 15],
  ].flatMap(([selector, y]) => {
    const element = document.querySelector<HTMLElement>(String(selector));
    return element ? [{ element, away: { ...HIDDEN, translate: `0px ${y}px` } }] : [];
  });

const oneLine = (text: string | null) => text?.replace(/\s+/g, " ").trim();

function spokenBubble(words: HTMLElement): HTMLElement | undefined {
  const text = oneLine(words.textContent);
  return [...document.querySelectorAll<HTMLElement>(".chat-row--user .chat-bubble")].findLast(
    (bubble) =>
      oneLine(bubble.textContent) === text &&
      bubble.checkVisibility?.({ opacityProperty: true }) &&
      visibleBox(bubble),
  );
}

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

const travel = (from: Box, to: Box): Keyframe[] => [
  {
    transformOrigin: "0 0",
    transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width})`,
  },
  { transformOrigin: "0 0", transform: "none" },
];

/** One transition, timed by its first frame, so a slow start cannot cut the end short. */
function timeline(host: HTMLElement) {
  const clock = host.animate(null, DURATION);
  const running = [clock];
  const cleanup: Array<() => void> = [];
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    for (const animation of running) animation.cancel();
    for (const undo of cleanup) undo();
  };
  const listen = (target: EventTarget, type: string, listener: EventListener, capture = true) => {
    target.addEventListener(type, listener, capture);
    cleanup.push(() => target.removeEventListener(type, listener, capture));
  };
  // Hold a pressed control where it is until its click has been delivered. A browser picks the
  // click's target after pointerup, so settling any sooner can send it to a different element.
  const hold = (event: Event) => {
    clearTimeout(timer);
    // WebKit's compositor can be ahead of currentTime, and pause() takes effect
    // next frame. Pin the actual transform without capturing a drag away.
    const key = event.target instanceof Element ? event.target.closest(".ac-key") : null;
    if (key) {
      const { transform } = getComputedStyle(key);
      if (transform !== "none")
        running.push(key.animate([{ transform }, { transform }], { fill: "both" }));
    }
    for (const animation of running) animation.pause();
  };
  const finishAfterInput = (delay = 0) => {
    clearTimeout(timer);
    timer = setTimeout(end, delay);
  };

  return {
    end,
    onEnd: (undo: () => void) => cleanup.push(undo),
    /** How far the transition got, from 0 to 1. A finished one reports 1. */
    progress: () => (ended ? 1 : Number(clock.currentTime ?? 0) / DURATION),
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
    start(at: number) {
      for (const animation of running) animation.currentTime = at * DURATION;
      clock.onfinish = end;
      listen(window, "pointerdown", hold);
      listen(window, "pointerup", () => finishAfterInput(300));
      // Collapse and Escape may reverse this flight. Give the handler the
      // current position before discarding the animation.
      listen(window, "click", () => finishAfterInput());
      listen(window, "pointercancel", end);
      listen(window, "keydown", () => finishAfterInput());
      listen(window, "resize", end);
      // Capturing would also hear the console lose focus as it closes.
      listen(window, "blur", end, false);
      listen(calm(), "change", end);
    },
  };
}

const appear = (dx = 0, dy = 0): Keyframe[] => [
  { ...HIDDEN, transform: `translate(${dx}px, ${dy}px)` },
  { opacity: 1, transform: "none" },
];

const entries = new WeakMap<HTMLElement, ReturnType<typeof timeline>>();

/**
 * Carry the portrait, the spoken words and the call controls into the console as it draws. Pass how
 * far in to start when this reverses an exit that was still on its way out.
 */
export function playAnalysisEnter(shell: HTMLElement, from = 0): () => void {
  if (still(shell)) return () => {};
  const entry = timeline(shell);
  const { run, start, end, onEnd } = entry;
  const one = (selector: string) => shell.querySelector<HTMLElement>(selector);
  const all = (selector: string) => [...shell.querySelectorAll<HTMLElement>(selector)];

  // The words can only leave their panel while all of them fit in it.
  const spoken = one(".ac-spoken");
  const words = one(".ac-spoken__words");
  const bubble =
    spoken && words && spoken.scrollHeight <= spoken.clientHeight + 1
      ? spokenBubble(words)
      : undefined;

  entries.set(shell, entry);
  shell.dataset.motion = "enter";
  if (bubble) shell.dataset.carry = "";
  onEnd(() => {
    entries.delete(shell);
    delete shell.dataset.motion;
    delete shell.dataset.carry;
  });

  run(one(".ac-veil"), 0.06, 0.4, FADE, GLIDE);
  run(one(".ac-bar"), 0.08, 0.42, FADE, GLIDE);
  run(one(".ac-stats"), 0.08, 0.42, [{ borderColor: "transparent" }, {}], GLIDE);
  for (const { element, away } of callPage())
    run(element, 0.01, 0.28, [{}, away], GLIDE, "forwards");

  const dial = one(".ac-stats .ac-dial");
  const dialBox = visibleBox(dial);
  const orb = callOrb();
  const orbBox = visibleBox(orb);
  if (dial && dialBox && orbBox) {
    run(dial, 0.045, 0.67, dialFlight(orbBox, dialBox), "linear");
    // The orb itself transitions opacity when its audio mode changes. Fade its
    // host instead so WebKit doesn't composite two portraits during the flight.
    run(orb?.parentElement, 0, 0.08, VANISH, "linear", "forwards");
    run(dial.querySelector(".ac-dial__face"), 0, 0.08, FADE, "linear");
  } else {
    run(dial, 0.3, 0.6, FADE);
  }
  run(one(".ac-stats .ac-dial__ring"), 0.26, 0.67, [
    { opacity: 0, transform: "rotate(60deg)" },
    { opacity: 1, transform: "none" },
  ]);

  run(one(".ac-identity__text"), 0.35, 0.64, appear(10));
  all(".ac-metric").forEach((metric, index) =>
    run(metric, 0.3 + 0.037 * index, 0.56 + 0.037 * index, appear(18)),
  );

  run(one(".ac-rail"), 0.35, 0.64, FADE);
  // A long call opens scrolled to its latest turn, so count from the first turn on screen.
  all(".ac-turn")
    .filter(visiblePart)
    .forEach((turn, index) => {
      const wait = 0.024 * Math.min(index, 8);
      run(turn, 0.35 + wait, 0.61 + wait, appear(-24));
    });

  const wordsBox = words && boxOf(words);
  if (bubble && wordsBox) {
    const style = getComputedStyle(bubble);
    const bubbleBox = boxOf(bubble);
    const x = bubbleBox.x + parseFloat(style.paddingLeft) - wordsBox.x;
    const y = bubbleBox.y + parseFloat(style.paddingTop) - wordsBox.y;
    const zoom = parseFloat(style.fontSize) / parseFloat(getComputedStyle(words).fontSize);
    run(
      words,
      0.09,
      0.63,
      [
        {
          transformOrigin: "0 0",
          transform: `translate(${x}px, ${y}px) scale(${zoom})`,
          color: style.color,
        },
        { transformOrigin: "0 0", transform: "none" },
      ],
      GLIDE,
    );
    run(bubble, 0, 0.08, VANISH, "linear", "forwards");
  } else {
    run(words, 0.52, 0.71, FADE, GLIDE);
  }
  for (const label of all(".ac-spoken > .ac-eyebrow")) run(label, 0.5, 0.75, FADE);
  run(one(".ac-spoken__reply"), 0.5, 0.75, appear(0, 9));
  run(one(".ac-lenses"), 0.5, 0.75, FADE);

  run(one(".ac-panel"), 0.45, 0.72, FADE);
  all(".ac-col").forEach((column, index) =>
    run(column, 0.55 + 0.094 * index, 0.77 + 0.094 * index, [
      { ...HIDDEN, transform: "translateX(-12px) scale(0.96)" },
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
  for (const side of all(".ac-dock__side")) run(side, 0.3, 0.6, FADE);
  for (const { key, box, call } of pairCallKeys(shell)) {
    if (!call) {
      run(key, 0.3, 0.6, FADE);
      continue;
    }
    run(key, 0.08, 0.56, travel(call.box, box), GLIDE);
    run(key, 0.26, 0.54, [tint(call.element), {}], GLIDE);
    run(call.element, 0, 0.08, VANISH, "linear", "forwards");
  }

  start(from);
  return end;
}

type Fold = [selector: string, from: number, to: number, away: string, step?: number];

const COLUMN = "translateX(-12px) scale(0.96)";

/** Each outline retraces its own entrance, so the inspector goes first and the metrics last. */
const FOLDS: Fold[] = [
  ['.ac-shell[data-layout="phone"] .ac-inspector', 0, 0.28, "translateY(35px)"],
  ['.ac-shell:not([data-layout="phone"]) .ac-inspector', 0, 0.28, "translateX(35px)"],
  [".ac-strip", 0, 0.28, "translateY(8px)"],
  ['.ac-col[data-col="outcomes"] .ac-node', 0.04, 0.26, COLUMN],
  ['.ac-col[data-col="calls"] .ac-node', 0.13, 0.35, COLUMN],
  ['.ac-col:is([data-col="route"], [data-col="memory"]) .ac-node', 0.23, 0.45, COLUMN],
  [".ac-plot", 0.28, 0.55, "none"],
  [".ac-turn", 0.39, 0.65, "translateX(-17px)", 0.024],
  [".ac-metric", 0.44, 0.7, "translateX(18px)", 0.037],
];

/**
 * Fold the console back into the call. The private record leaves the page before this starts, so
 * what moves is an empty instrument: outlines, the dial and the control icons, with no text in it.
 * Cancelling returns how far into an entrance the console should resume.
 */
export function playAnalysisExit(shell: HTMLElement): () => number {
  if (still(shell)) return () => 0;
  // Settle an entrance that is still running, then measure the console at rest.
  const entry = entries.get(shell);
  const from = entry ? 1 - entry.progress() : 0;
  entry?.end();

  const ghost = document.createElement("div");
  ghost.className = "ac-ghost";
  ghost.setAttribute("aria-hidden", "true");
  const { run, start, end, onEnd, progress } = timeline(ghost);
  onEnd(() => ghost.remove());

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
    holder.inert = true;
    const copy = source.cloneNode(true) as Element;
    for (const text of copy.querySelectorAll("text")) text.remove();
    for (const element of [copy, ...copy.querySelectorAll("*")]) {
      for (const name of ["aria-label", "title", "id"]) element.removeAttribute(name);
      element.replaceChildren(...element.children);
    }
    holder.append(copy);
    return holder;
  };

  // A tap on the closing console can finish the motion, but must never reach
  // the camera or hang-up button before the call controls are visible.
  run(ghost, 0, KEYS_LANDED, [{ pointerEvents: "auto" }, { pointerEvents: "auto" }]);
  run(add("ac-veil"), 0.3, 0.76, VANISH, GLIDE, "both");
  for (const [selector, begin, finish, transform, step = 0] of FOLDS)
    [...shell.querySelectorAll(selector)]
      .flatMap((element) => visiblePart(element) ?? [])
      .slice(0, 9)
      .forEach((box, index) =>
        run(
          add("ac-ghost__frame", box),
          begin - step * index,
          finish - step * index,
          [{ opacity: 0.8 }, { opacity: 0, transform }],
          GLIDE,
          "both",
        ),
      );
  for (const { element, away } of callPage()) run(element, 0.56, 0.86, [away, {}], GLIDE);

  const dial = shell.querySelector(".ac-stats .ac-dial");
  const dialBox = visibleBox(dial);
  const orb = callOrb();
  const orbBox = visibleBox(orb);
  if (dial && dialBox) {
    const copy = carry(dial, dialBox);
    if (orb && orbBox) {
      run(copy, 0.33, FACE_LANDED, dialFlight(orbBox, dialBox).toReversed(), "linear", "both");
      run(copy.querySelector(".ac-dial__face"), FACE_LANDED, 1, VANISH, GLIDE, "both");
      // The whole portrait is a call button, including the space around the image.
      run(orb.closest("#orb, #orb-host"), FACE_LANDED, 1, FADE, "linear");
    } else {
      run(copy, 0, 0.3, VANISH, GLIDE, "both");
    }
    run(
      copy.querySelector(".ac-dial__ring"),
      0.33,
      0.74,
      [
        { opacity: 1, transform: "none" },
        { opacity: 0, transform: "rotate(60deg)" },
      ],
      GLIDE,
      "both",
    );
  }

  // The controls go home ahead of the portrait, so they are back in place while the call returns.
  for (const { key, box, call } of pairCallKeys(shell)) {
    const copy = carry(key, box);
    if (!call) {
      run(copy, 0, 0.2, VANISH, GLIDE, "both");
      continue;
    }
    run(copy, 0.06, KEYS_LANDED, travel(call.box, box).toReversed(), GLIDE, "both");
    run(copy.firstElementChild, 0.26, KEYS_LANDED, [{}, tint(call.element)], GLIDE, "both");
    run(copy.firstElementChild, 0.76, 0.84, VANISH, GLIDE, "both");
    run(call.element, 0, KEYS_LANDED, [{ opacity: 0 }, { opacity: 0 }]);
  }

  document.body.append(ghost);
  start(from);
  return () => {
    const reached = progress();
    end();
    return 1 - reached;
  };
}

function settle(
  element: Element | null | undefined,
  frames: Keyframe[],
  duration: number,
  options?: KeyframeAnimationOptions,
) {
  if (!element || still(element)) return;
  return element.animate(frames, { id: SELECTION, duration, easing: SETTLE, ...options });
}

/** Draw the recorded path between pieces of evidence. */
export function drawEvidence(links: Element) {
  // Each solid line declares a length of 1, so the draw fits it wherever the layout puts it.
  for (const path of links.querySelectorAll("path[pathLength]"))
    settle(
      path,
      [
        { strokeDasharray: "1", strokeDashoffset: "1" },
        { strokeDasharray: "1", strokeDashoffset: "0" },
      ],
      270,
    );
}

/** What the console shows. A turn or a record that is still loading is null. */
export type AnalysisSelection = {
  turn: string | null;
  lens: string;
  record: string | null;
};

/**
 * Move the lens underline and reveal what a new selection brought in. Every committed render reports
 * here, and one that leaves the selection alone, such as a telemetry refresh, plays nothing.
 */
export function followAnalysisSelection(shell: HTMLElement) {
  type Mark = { left: number; width: number };
  let shown: AnalysisSelection | undefined;
  let mark: Mark | undefined;
  let slide: { from: Mark; animation: Animation } | undefined;

  const one = (selector: string) => shell.querySelector<HTMLElement>(selector);
  const reveal = (selector: string, x: number, y: number) =>
    settle(
      one(selector),
      [
        { opacity: 0.35, translate: `${x}px ${y}px` },
        { opacity: 1, translate: "0px 0px" },
      ],
      205,
    );
  const stop = () => {
    for (const animation of shell.getAnimations?.({ subtree: true }) ?? [])
      if (animation.id === SELECTION) animation.cancel();
  };
  /** Where the underline is drawn now, including partway through a move. */
  const drawnMark = () => {
    if (!slide || !mark) return mark;
    const progress = slide.animation.effect?.getComputedTiming().progress ?? 1;
    const between = (a: number, b: number) => a + (b - a) * progress;
    return {
      left: between(slide.from.left, mark.left),
      width: between(slide.from.width, mark.width),
    };
  };

  const motion = calm();
  motion.addEventListener("change", stop);

  return {
    update(next: AnalysisSelection) {
      const previous = shown;
      const from = drawnMark();
      // Opening another tab can resize its neighbours, so remember where this one is now.
      const tab = one('.ac-tab[aria-selected="true"]');
      const to = tab ? { left: tab.offsetLeft, width: tab.offsetWidth } : undefined;
      shown = next;
      mark = to;
      if (!previous) return;

      const lens = next.lens !== previous.lens;
      const turn = next.turn !== null && next.turn !== previous.turn;
      const record = next.record !== null && next.record !== previous.record;
      if (!lens && !turn && !record) return;

      // A first turn that loads during the entrance joins it. Anything else replaces it.
      const entry = entries.get(shell);
      const joining = !!entry && !lens && previous.turn === null;
      if (!joining) entry?.end();

      if (lens) {
        slide = undefined;
        const animation =
          from &&
          to &&
          settle(
            tab,
            [
              {
                transformOrigin: "left",
                transform: `translateX(${from.left - to.left}px) scaleX(${from.width / to.width})`,
                opacity: 0.95,
              },
              { transformOrigin: "left", transform: "none", opacity: 1 },
            ],
            195,
            { pseudoElement: "::after" },
          );
        if (animation) slide = { from, animation };
      }
      if (turn) {
        reveal(".ac-spoken", 0, 4);
        reveal(".ac-strip", 0, 4);
      }
      if (lens) reveal(".ac-panel > *", 6, 0);
      else if (turn) reveal(".ac-plot", 6, 0);

      if (joining) return;
      if (shell.dataset.layout === "phone") {
        reveal(".ac-grip__text", 0, 3);
        reveal(".ac-inspector__content", 0, 3);
      } else {
        reveal(".ac-inspector", 7, 0);
      }
    },
    stop() {
      motion.removeEventListener("change", stop);
      stop();
    },
  };
}
