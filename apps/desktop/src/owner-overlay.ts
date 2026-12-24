import type { OwnerFaceBox, OwnerTrackObservation } from "@overseer/camera-vision";
import { createFaceMarks, FACE_GONE_MS } from "./face-marks.ts";

/** Same center crop as the video element's object-fit: cover. */
export function projectOwnerBox(
  box: OwnerFaceBox,
  width: number,
  height: number,
  viewWidth: number,
  viewHeight: number,
) {
  const scale = Math.max(viewWidth / width, viewHeight / height);
  const x = (viewWidth - width * scale) / 2;
  const y = (viewHeight - height * scale) / 2;
  return {
    left: x + box.xMin * width * scale,
    top: y + box.yMin * height * scale,
    width: (box.xMax - box.xMin) * width * scale,
    height: (box.yMax - box.yMin) * height * scale,
  };
}

/** Smaller than this, the reticle has no room for its dashes and corners. */
const MIN_SIDE = 20;

/** The side of the square and how much higher than the face its middle is, in face heights. */
const SQUARE = { side: 1.4, up: 0.1 };

/**
 * The square around a head. The face finder's box ends at the chin and the forehead, and the hair is
 * up to 0.3 of its height above that. The preview cuts off what is outside it, because moving the
 * square inside could put it on someone else.
 */
export function reticleSquare(
  face: { left: number; top: number; width: number; height: number },
  viewWidth: number,
  viewHeight: number,
) {
  const wanted = Math.max(MIN_SIDE, SQUARE.side * Math.max(face.width, face.height));
  const side = Math.min(wanted, viewWidth, viewHeight);
  // Close to the camera the square fills the preview. Then the chin stays inside.
  const up = Math.max(0, Math.min(SQUARE.up * face.height, (side - face.height) / 2));
  return {
    left: face.left + (face.width - side) / 2,
    top: face.top + (face.height - side) / 2 - up,
    side,
  };
}

/** How much of the way a low-pass filter goes in this time. */
const share = (hz: number, seconds: number) => 1 - Math.exp(-2 * Math.PI * hz * seconds);

/**
 * Takes the tremble out of a measured value. It smooths a value that rests and lets a moving one
 * through, so the mark does not trail behind. This is the One Euro filter.
 */
export function createSteadyValue(restHz: number, hzPerSpeed: number) {
  let last: { value: number; measured: number; speed: number; atMs: number } | undefined;
  /** The speed counts in units of `size` per second. */
  return (measured: number, atMs: number, size: number) => {
    const seconds = last ? (atMs - last.atMs) / 1000 : Infinity;
    // The same picture comes again once the face in it has been compared. That is no new measurement.
    if (last && seconds === 0) return last.value;
    if (!last || seconds < 0 || seconds > 0.5) last = { value: measured, measured, speed: 0, atMs };
    else {
      const now = (measured - last.measured) / seconds / size;
      const speed = last.speed + (now - last.speed) * share(1.5, seconds);
      const part = share(restHz + hzPerSpeed * Math.abs(speed), seconds);
      last = { value: last.value + (measured - last.value) * part, measured, speed, atMs };
    }
    return last.value;
  };
}

export function createSteadyBox() {
  const x = createSteadyValue(0.8, 2.5);
  const y = createSteadyValue(0.8, 2.5);
  const width = createSteadyValue(0.3, 1.5);
  const height = createSteadyValue(0.3, 1.5);
  return ({ xMin, xMax, yMin, yMax }: OwnerFaceBox, atMs: number): OwnerFaceBox => {
    const w = xMax - xMin;
    const h = yMax - yMin;
    const middleX = x((xMin + xMax) / 2, atMs, w);
    const middleY = y((yMin + yMax) / 2, atMs, h);
    const halfWidth = width(w, atMs, w) / 2;
    const halfHeight = height(h, atMs, h) / 2;
    return {
      xMin: middleX - halfWidth,
      xMax: middleX + halfWidth,
      yMin: middleY - halfHeight,
      yMax: middleY + halfHeight,
    };
  };
}

/**
 * The reticle as one filled path. The proportions are measured from the ADMIN shot in Person of
 * Interest. Small squares get fewer dashes and lines of at least a pixel.
 */
export function reticlePath(side: number) {
  const line = Math.max(1, 0.0195 * side);
  const thick = Math.max(2, 0.042 * side);
  const inset = (thick - line) / 2;
  const across = Math.max(0.086 * side, 2.1 * thick);
  const down = across + 0.006 * side;
  const stub = down + 0.036 * side;
  const radius = 0.9 * thick;
  const far = side - inset - line;
  const middle = (side - line) / 2;
  const reach = 0.102 * side - inset;

  let path = "";
  const rect = (x: number, y: number, width: number, height: number) => {
    path += `M${x} ${y}h${width}v${height}h${-width}z`;
  };
  rect(middle, inset, line, reach);
  rect(middle, side - inset - reach, line, reach);
  rect(inset, middle, reach, line);
  rect(side - inset - reach, middle, reach, line);

  const dash = 1.307;
  const count = side >= 45 ? 8 : side >= 33 ? 6 : 4;
  const gapAcross = (side - 2 * across) / (count * dash + count + 0.53);
  for (let i = 0; i < count; i++) {
    const x = across + gapAcross * (0.765 + i * (dash + 1));
    rect(x, inset, gapAcross * dash, line);
    rect(x, far, gapAcross * dash, line);
  }
  const gapDown = (side - 2 * stub) / ((count - 1) * dash + count);
  for (let i = 0; i < count - 1; i++) {
    const y = stub + gapDown * (1 + i * (dash + 1));
    rect(inset, y, line, gapDown * dash);
    rect(far, y, line, gapDown * dash);
  }

  for (const right of [false, true])
    for (const bottom of [false, true]) {
      const at = (x: number, y: number) => `${right ? side - x : x} ${bottom ? side - y : y}`;
      path +=
        `M${at(0, radius)}Q${at(0, 0)} ${at(radius, 0)}` +
        [
          [across, 0],
          [across, thick],
          [thick, thick],
          [thick, down],
          [inset + line, down],
          [inset + line, stub],
          [inset, stub],
          [inset, down],
          [0, down],
        ]
          .map(([x, y]) => `L${at(x!, y!)}`)
          .join("") +
        "z";
    }
  return path;
}

/** "ADMIN" in strokes 4.6 wide, 102.5 by 23 in all, on a square of 500. */
const LABEL = {
  path:
    "M2.3 23V7.5L7.5 2.3H12L17.4 7.5V23M2.3 13.5H17.4" +
    "M26.2 2.3H35.6L41.4 8V15L35.6 20.7H26.2Z" +
    "M49.9 23V0M67.2 23V0M49.9 3L58.5 11.2L67.2 3" +
    "M76.3 23V0" +
    "M85.8 23V0M100.2 23V0M85.8 4L100.2 15",
  width: 102.5,
  height: 23,
};
const LABEL_MIN_HEIGHT = 8;
/** Extra room a new spot needs, so a face at the limit cannot flip the label back and forth. */
const LABEL_SLACK = 6;

type LabelSpot = "right" | "left" | "below" | "above" | "inside";

const within = (at: number, size: number, start: number, view: number) =>
  Math.min(view - size, Math.max(0, start + at)) - start;

/** Beside the square like on screen, or wherever there is room. Relative to the square. */
export function placeLabel(
  { left, top, side }: { left: number; top: number; side: number },
  viewWidth: number,
  viewHeight: number,
  shown?: LabelSpot,
): { x: number; y: number; scale: number; spot: LabelSpot } {
  const scale = Math.max(side / 500, LABEL_MIN_HEIGHT / LABEL.height);
  const width = LABEL.width * scale;
  const height = LABEL.height * scale;
  const gap = Math.max(3, 0.056 * side);
  const y = within(0.356 * side - height / 2, height, top, viewHeight);
  const fits = (spot: LabelSpot, room: number) =>
    room >= (shown && shown !== spot ? LABEL_SLACK : 0);
  if (fits("right", viewWidth - (left + side + gap + width)))
    return { x: side + gap, y, scale, spot: "right" };
  if (fits("left", left - gap - width)) return { x: -gap - width, y, scale, spot: "left" };
  const x = within((side - width) / 2, width, left, viewWidth);
  if (fits("below", viewHeight - (top + side + gap + height)))
    return { x, y: side + gap, scale, spot: "below" };
  if (fits("above", top - gap - height)) return { x, y: -gap - height, scale, spot: "above" };
  return {
    x,
    y: within(0.87 * side - height, height, top, viewHeight),
    scale,
    spot: "inside",
  };
}

/**
 * The size the drawing always has on the page. Only the transform sizes it, because that eases
 * between two pictures. A size of its own would change at once and make the square jump.
 */
const DRAWN_SIDE = 240;

const svg = (name: string, parent: Element) =>
  parent.appendChild(document.createElementNS("http://www.w3.org/2000/svg", name));

/** One mark on the preview. Only the owner's has the label. */
function createMark(video: HTMLVideoElement, owner: boolean) {
  const mark = document.createElement("div");
  mark.className = owner ? "owner-mark" : "owner-mark owner-mark--neutral";
  mark.setAttribute("aria-hidden", "true");
  mark.hidden = true;
  const drawing = svg("svg", mark) as SVGSVGElement;
  drawing.style.width = drawing.style.height = `${DRAWN_SIDE}px`;
  const reticle = svg("path", drawing);
  const label = owner ? svg("g", drawing) : undefined;
  // The first stroke is the dark edge that keeps the letters readable on a bright picture.
  if (label) for (let i = 0; i < 2; i++) svg("path", label).setAttribute("d", LABEL.path);

  let steady = createSteadyBox();
  let shown: OwnerFaceBox | undefined;
  /** The side that the drawing was made for. In between, it is only scaled. */
  let side: number | undefined;
  let spot: LabelSpot | undefined;
  let labelled = "";
  function paint(continuous: boolean) {
    const { videoWidth: w, videoHeight: h, clientWidth: vw, clientHeight: vh } = video;
    if (!shown || !w || !h || !vw || !vh) {
      mark.hidden = true;
      return;
    }
    const face = projectOwnerBox(shown, w, h, vw, vh);
    const middleX = face.left + face.width / 2;
    const middleY = face.top + face.height / 2;
    mark.hidden = middleX < 0 || middleY < 0 || middleX > vw || middleY > vh;
    if (mark.hidden) return;
    const square = reticleSquare(face, vw, vh);
    // Following a face only moves and scales the finished drawing, until its lines would look off.
    if (!side || Math.abs(square.side / side - 1) > 0.1) {
      side = square.side;
      drawing.setAttribute("viewBox", `0 0 ${side} ${side}`);
      reticle.setAttribute("d", reticlePath(side));
    }
    let sameSpot = true;
    if (label) {
      const placement = placeLabel({ ...square, side }, vw, vh, spot);
      sameSpot = placement.spot === spot;
      spot = placement.spot;
      const { x, y, scale } = placement;
      const placed = `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${scale.toFixed(3)})`;
      if (placed !== labelled) label.setAttribute("transform", (labelled = placed));
    }
    // The label changes sides at once, so the square must not still be easing towards its place.
    mark.classList.toggle("owner-mark--moving", continuous && sameSpot);
    mark.style.transform = `translate(${square.left}px, ${square.top}px) scale(${square.side / DRAWN_SIDE})`;
  }
  return {
    element: mark,
    redraw: () => paint(false),
    /** `continuous`: it was on the same face before this. */
    show(box: OwnerFaceBox | undefined, atMs: number, continuous: boolean) {
      if (!continuous) {
        steady = createSteadyBox();
        side = spot = undefined;
      }
      shown = box && steady(box, atMs);
      paint(continuous);
      if (!continuous && !mark.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        drawing.getAnimations().forEach((animation) => animation.cancel());
        drawing.animate([{ transform: "scale(1.07)" }, { transform: "scale(1)" }], {
          duration: 120,
          easing: "ease-out",
        });
      }
    },
  };
}

/** The owner's yellow mark, and a white one without a label on every other face. */
export function bindOwnerOverlay(video: HTMLVideoElement) {
  const ownerMark = createMark(video, true);
  video.after(ownerMark.element);
  const others = createFaceMarks();
  const neutral = new Map<number, ReturnType<typeof createMark>>();
  let current: OwnerTrackObservation | undefined;
  let planned = false;
  let goneTimer: ReturnType<typeof setTimeout> | undefined;

  function drawOthers() {
    const marks = others.marks();
    for (const [id, mark] of neutral)
      if (!marks.some((face) => face.id === id)) {
        mark.element.remove();
        neutral.delete(id);
      }
    for (const { id, box, atMs } of marks) {
      const old = neutral.get(id);
      const mark = old ?? createMark(video, false);
      if (!old) {
        neutral.set(id, mark);
        // Under the owner's mark.
        video.after(mark.element);
      }
      mark.show(box, atMs, !!old);
    }
  }
  /** The owner's place in a picture comes right after its faces, so both are drawn together. */
  function drawOthersSoon() {
    if (planned) return;
    planned = true;
    queueMicrotask(() => {
      planned = false;
      drawOthers();
    });
  }
  function clearFaces() {
    clearTimeout(goneTimer);
    others.clear();
    drawOthers();
  }
  const redraw = () => {
    ownerMark.redraw();
    for (const mark of neutral.values()) mark.redraw();
  };
  new ResizeObserver(redraw).observe(video);
  video.addEventListener("resize", redraw);
  return {
    showOwner(observation: OwnerTrackObservation) {
      const continuous =
        !!current?.box &&
        !!observation.box &&
        current.generation === observation.generation &&
        current.trackId === observation.trackId;
      current = observation;
      ownerMark.element.classList.toggle(
        "owner-mark--unsure",
        observation.state === "unsure" || observation.state === "missing",
      );
      ownerMark.show(observation.box, observation.capturedAtMs, continuous);
      others.own(observation);
      drawOthersSoon();
    },
    /** All faces in one picture, and what may be one in a dark picture. */
    showFaces(
      capturedAtMs: number,
      faces: readonly OwnerFaceBox[],
      faint: readonly OwnerFaceBox[] = [],
    ) {
      others.look(capturedAtMs, faces, faint);
      drawOthersSoon();
      clearTimeout(goneTimer);
      goneTimer = setTimeout(clearFaces, FACE_GONE_MS);
    },
    clearFaces,
  };
}
