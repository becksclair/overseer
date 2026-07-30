export interface BubbleRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface BubbleElementLike {
  disabled?: boolean;
  hidden?: boolean | "until-found";
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}

export function collectBubbleHitRegions(elements: Iterable<BubbleElementLike>): BubbleRectangle[] {
  const rectangles: BubbleRectangle[] = [];
  for (const element of elements) {
    if (
      element.disabled ||
      element.hidden ||
      element.getAttribute("aria-hidden") === "true" ||
      element.getAttribute("data-bubble-hit-region") !== "true"
    )
      continue;
    const { x, y, width, height } = element.getBoundingClientRect();
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
    rectangles.push({ x, y, width, height });
  }
  return rectangles;
}
