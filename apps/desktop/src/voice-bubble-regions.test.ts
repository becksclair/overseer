import { describe, expect, test } from "bun:test";
import { collectBubbleHitRegions } from "./voice-bubble-regions.ts";

function region(
  bounds: { x: number; y: number; width: number; height: number },
  options: { disabled?: boolean; hidden?: boolean; hit?: string; ariaHidden?: string } = {},
) {
  return {
    disabled: options.disabled,
    hidden: options.hidden,
    getAttribute(name: string) {
      if (name === "data-bubble-hit-region") return options.hit ?? "true";
      if (name === "aria-hidden") return options.ariaHidden ?? null;
      return null;
    },
    getBoundingClientRect: () => bounds,
  };
}

describe("collectBubbleHitRegions", () => {
  test("publishes exact visible enabled DOM control bounds only", () => {
    expect(
      collectBubbleHitRegions([
        region({ x: 12.5, y: 20, width: 64, height: 34 }),
        region({ x: 88, y: 20, width: 62, height: 34 }),
        region({ x: 0, y: 0, width: 100, height: 100 }, { disabled: true }),
        region({ x: 0, y: 0, width: 100, height: 100 }, { ariaHidden: "true" }),
        region({ x: 0, y: 0, width: 100, height: 100 }, { hit: "false" }),
      ]),
    ).toEqual([
      { x: 12.5, y: 20, width: 64, height: 34 },
      { x: 88, y: 20, width: 62, height: 34 },
    ]);
  });

  test("drops empty and non-finite layout boxes", () => {
    expect(
      collectBubbleHitRegions([
        region({ x: 0, y: 0, width: 0, height: 20 }),
        region({ x: Number.NaN, y: 0, width: 20, height: 20 }),
      ]),
    ).toEqual([]);
  });
});
