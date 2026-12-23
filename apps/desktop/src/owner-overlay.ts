import type { OwnerFaceBox, OwnerTrackObservation } from "@overseer/camera-vision";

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

/**
 * The square centered on a face. The preview cuts off what is outside it, because moving the square
 * inside could put it on someone else. A small change in size keeps the old one.
 */
export function reticleSquare(
  face: { left: number; top: number; width: number; height: number },
  viewWidth: number,
  viewHeight: number,
  shown?: number,
) {
  let side = Math.max(MIN_SIDE, 1.33 * Math.max(face.width, face.height));
  if (shown && Math.abs(side - shown) < 0.04 * shown) side = shown;
  side = Math.min(side, viewWidth, viewHeight);
  return {
    left: face.left + (face.width - side) / 2,
    top: face.top + (face.height - side) / 2,
    side,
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

const svg = (name: string, parent: Element) =>
  parent.appendChild(document.createElementNS("http://www.w3.org/2000/svg", name));

export function bindOwnerOverlay(video: HTMLVideoElement) {
  const mark = document.createElement("div");
  mark.className = "owner-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.hidden = true;
  const drawing = svg("svg", mark) as SVGSVGElement;
  const reticle = svg("path", drawing);
  const label = svg("g", drawing);
  // The first stroke is the dark edge that keeps the letters readable on a bright picture.
  for (let i = 0; i < 2; i++) svg("path", label).setAttribute("d", LABEL.path);
  video.after(mark);

  let current: OwnerTrackObservation | undefined;
  let side: number | undefined;
  let spot: LabelSpot | undefined;
  let labelled = "";
  function paint(continuous: boolean) {
    const { videoWidth: w, videoHeight: h, clientWidth: vw, clientHeight: vh } = video;
    if (!current?.box || !w || !h || !vw || !vh) {
      mark.hidden = true;
      return;
    }
    const face = projectOwnerBox(current.box, w, h, vw, vh);
    const middleX = face.left + face.width / 2;
    const middleY = face.top + face.height / 2;
    mark.hidden = middleX < 0 || middleY < 0 || middleX > vw || middleY > vh;
    if (mark.hidden) return;
    const square = reticleSquare(face, vw, vh, side);
    // Following a face only moves the finished drawing. It is drawn again when its size changes.
    if (square.side !== side) {
      side = square.side;
      drawing.style.width = drawing.style.height = `${side}px`;
      reticle.setAttribute("d", reticlePath(side));
    }
    const placement = placeLabel(square, vw, vh, spot);
    // The label changes sides at once, so the square must not still be easing towards its place.
    mark.classList.toggle("owner-mark--moving", continuous && placement.spot === spot);
    spot = placement.spot;
    const { x, y, scale } = placement;
    const placed = `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${scale.toFixed(3)})`;
    if (placed !== labelled) label.setAttribute("transform", (labelled = placed));
    mark.style.transform = `translate(${square.left}px, ${square.top}px)`;
  }
  const redraw = () => paint(false);
  new ResizeObserver(redraw).observe(video);
  video.addEventListener("resize", redraw);
  return (observation: OwnerTrackObservation) => {
    const continuous =
      current?.box &&
      observation.box &&
      current.generation === observation.generation &&
      current.trackId === observation.trackId;
    current = observation;
    if (!continuous) side = spot = undefined;
    paint(!!continuous);
    if (!continuous && !mark.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      drawing.getAnimations().forEach((animation) => animation.cancel());
      drawing.animate([{ transform: "scale(1.07)" }, { transform: "scale(1)" }], {
        duration: 120,
        easing: "ease-out",
      });
    }
  };
}
