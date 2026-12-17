import { describe, expect, test } from "bun:test";
import type { CameraFrame, FrameCandidate, LumaPlane } from "./contract.ts";
import { changeBetween, createChangeFilter, sharpness } from "./change-filter.ts";

const WIDTH = 160;
const HEIGHT = 90;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeLuma(
  seed: number,
  options: {
    base?: (x: number, y: number) => number;
    noise?: number;
  } = {},
): LumaPlane {
  const random = rng(seed);
  const data = new Uint8Array(WIDTH * HEIGHT);
  const base = options.base ?? ((x, y) => 70 + (x * 40) / WIDTH + (y * 30) / HEIGHT);
  const noise = options.noise ?? 3;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const value = base(x, y) + (random() * 2 - 1) * noise;
      data[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }
  return { width: WIDTH, height: HEIGHT, data };
}

function makeCandidate(atMs: number, luma: LumaPlane): FrameCandidate {
  const frame: CameraFrame = {
    id: `f-${atMs}`,
    atMs,
    mime: "image/jpeg",
    bytes: new Uint8Array([1, 2, 3]),
    width: WIDTH,
    height: HEIGHT,
  };
  return { frame, luma };
}

function withObject(luma: LumaPlane, value = 210): LumaPlane {
  const data = new Uint8Array(luma.data);
  // 20x22 is about 3% of 160x90.
  for (let y = 34; y < 56; y++) for (let x = 70; x < 90; x++) data[y * WIDTH + x] = value;
  return { ...luma, data };
}

function shifted(luma: LumaPlane, dx: number, dy: number): LumaPlane {
  const data = new Uint8Array(luma.data.length);
  for (let y = 0; y < HEIGHT; y++) {
    const sourceY = Math.max(0, Math.min(HEIGHT - 1, y - dy));
    for (let x = 0; x < WIDTH; x++) {
      const sourceX = Math.max(0, Math.min(WIDTH - 1, x - dx));
      data[y * WIDTH + x] = luma.data[sourceY * WIDTH + sourceX]!;
    }
  }
  return { ...luma, data };
}

function withOffset(luma: LumaPlane, offset: number): LumaPlane {
  const data = new Uint8Array(luma.data.length);
  for (let i = 0; i < data.length; i++)
    data[i] = Math.max(0, Math.min(255, luma.data[i]! + offset));
  return { ...luma, data };
}

function shiftBase(x: number, y: number): number {
  return (Math.floor(x / 6) + Math.floor(y / 6)) % 2 === 0 ? 170 : 50;
}

describe("changeBetween", () => {
  test("noise alone scores far below a small object appearing", () => {
    const a = makeLuma(1);
    const b = makeLuma(2);
    const object = withObject(makeLuma(3));
    const noiseScore = changeBetween(a, b, 2);
    const objectScore = changeBetween(a, object, 2);
    expect(noiseScore).toBeLessThan(0.02);
    expect(objectScore).toBeGreaterThan(0.15);
    expect(objectScore).toBeGreaterThan(noiseScore * 8);
  });

  test("removes exposure offsets", () => {
    const a = makeLuma(4, { base: () => 100, noise: 2 });
    const b = withOffset(makeLuma(5, { base: () => 100, noise: 2 }), 20);
    expect(changeBetween(a, b, 2)).toBeLessThan(0.02);
  });

  test("absorbs a two-pixel shake", () => {
    const a = makeLuma(6, { base: shiftBase, noise: 3 });
    const b = shifted(makeLuma(7, { base: shiftBase, noise: 3 }), 2, 0);
    expect(changeBetween(a, b, 2)).toBeLessThan(0.02);
    expect(changeBetween(a, b, 0)).toBeGreaterThan(0.1);
  });

  test("different sizes are a full change", () => {
    const a = makeLuma(8);
    const b: LumaPlane = { width: 80, height: 45, data: new Uint8Array(80 * 45) };
    expect(changeBetween(a, b, 2)).toBe(1);
  });

  test("rejects malformed planes", () => {
    const bad: LumaPlane = { width: 10, height: 10, data: new Uint8Array(99) };
    expect(() => sharpness(bad)).toThrow(/data length/u);
    expect(() => changeBetween(bad, bad, 2)).toThrow(/data length/u);
  });
});

describe("sharpness", () => {
  test("rewards visible edges over a flat plane", () => {
    const flat = makeLuma(9, { base: () => 120, noise: 0 });
    const checker = makeLuma(10, {
      base: (x, y) => ((x + y) % 2 === 0 ? 200 : 40),
      noise: 0,
    });
    expect(sharpness(flat)).toBe(0);
    expect(sharpness(checker)).toBeGreaterThan(1000);
  });
});

describe("createChangeFilter", () => {
  test("returns the first frame at once and keeps nothing on a static noisy scene", () => {
    const filter = createChangeFilter();
    const first = makeCandidate(0, makeLuma(11));
    const kept = filter.offer(first);
    expect(kept?.candidate.frame.id).toBe("f-0");
    expect(filter.lastKept).toBe(kept);

    for (let i = 1; i <= 12; i++) {
      const result = filter.offer(makeCandidate(i * 125, makeLuma(11 + i)));
      expect(result).toBeUndefined();
    }
    expect(filter.flush()).toBeUndefined();
    expect(filter.lastKept?.candidate.frame.id).toBe("f-0");
    expect(filter.unchangedUntilMs).toBeGreaterThan(0);
  });

  test("keeps a frame when a small object appears", () => {
    const filter = createChangeFilter();
    filter.offer(makeCandidate(0, makeLuma(21)));
    expect(filter.offer(makeCandidate(125, withObject(makeLuma(22))))).toBeUndefined();
    expect(filter.offer(makeCandidate(250, withObject(makeLuma(23))))).toBeUndefined();
    const result = filter.offer(makeCandidate(750, withObject(makeLuma(24))));
    expect(result?.candidate.frame.id).toBe("f-250");
    expect(result!.change).toBeGreaterThan(0.1);
    expect(filter.unchangedUntilMs).toBeUndefined();
  });

  test("slow drift is eventually kept even when each model step is small", () => {
    const filter = createChangeFilter();
    const base = makeLuma(31, { base: () => 100, noise: 2 });
    filter.offer(makeCandidate(0, base));

    let keptId: string | undefined;
    for (let step = 1; step <= 8; step++) {
      const luma = makeLuma(31 + step, { base: () => 100, noise: 2 });
      const data = new Uint8Array(luma.data);
      const value = 100 + step * 9;
      for (let y = 34; y < 56; y++) for (let x = 70; x < 90; x++) data[y * WIDTH + x] = value;
      const result = filter.offer(makeCandidate(step * 125, { ...luma, data }));
      if (result) {
        keptId = result.candidate.frame.id;
        break;
      }
    }
    expect(keptId).toBeDefined();
    expect(filter.lastKept?.candidate.frame.id).toBe(keptId);
  });

  test("does not keep an exposure change or a two-pixel shake alone", () => {
    const base = makeLuma(41, { base: shiftBase, noise: 2 });
    const filter = createChangeFilter();
    filter.offer(makeCandidate(0, base));

    const exposure = withOffset(makeLuma(42, { base: shiftBase, noise: 2 }), 18);
    const shake = shifted(makeLuma(43, { base: shiftBase, noise: 2 }), 2, 0);
    expect(filter.offer(makeCandidate(125, exposure))).toBeUndefined();
    expect(filter.offer(makeCandidate(250, shake))).toBeUndefined();
    expect(filter.offer(makeCandidate(375, exposure))).toBeUndefined();
    expect(filter.offer(makeCandidate(750, exposure))).toBeUndefined();
    expect(filter.lastKept?.candidate.frame.id).toBe("f-0");
  });

  test("picks the sharpest changed frame in a window", () => {
    const base = makeLuma(51, { base: () => 110, noise: 2 });
    const filter = createChangeFilter();
    filter.offer(makeCandidate(0, base));

    const blurry = withObject(makeLuma(52, { base: () => 110, noise: 1 }), 190);
    const sharp = withObject(makeLuma(53, { base: () => 110, noise: 1 }), 190);
    for (let y = 34; y < 56; y++)
      for (let x = 70; x < 90; x++) sharp.data[y * WIDTH + x] = (x + y) % 2 === 0 ? 240 : 40;

    filter.offer(makeCandidate(125, blurry));
    filter.offer(makeCandidate(250, sharp));
    filter.offer(makeCandidate(375, withObject(makeLuma(54), 200)));
    const result = filter.offer(makeCandidate(625, makeLuma(55, { base: () => 110 })));
    expect(result?.candidate.frame.id).toBe("f-250");
  });

  test("a candidate at the window end closes it and starts the next window", () => {
    const filter = createChangeFilter();
    filter.offer(makeCandidate(0, makeLuma(56)));
    filter.offer(makeCandidate(125, withObject(makeLuma(57))));
    const result = filter.offer(makeCandidate(625, withObject(makeLuma(58))));
    expect(result?.candidate.frame.id).toBe("f-125");
  });

  test("flush closes the open window and starts a fresh one", () => {
    const filter = createChangeFilter();
    filter.offer(makeCandidate(0, makeLuma(61)));
    filter.offer(makeCandidate(100, withObject(makeLuma(62))));
    const flushed = filter.flush();
    expect(flushed?.candidate.frame.id).toBe("f-100");
    expect(filter.flush()).toBeUndefined();
  });

  test("reset clears the session", () => {
    const filter = createChangeFilter();
    filter.offer(makeCandidate(1000, makeLuma(71)));
    filter.reset();
    expect(filter.lastKept).toBeUndefined();
    expect(filter.unchangedUntilMs).toBeUndefined();
    const restarted = filter.offer(makeCandidate(0, makeLuma(72)));
    expect(restarted?.candidate.frame.id).toBe("f-0");
  });

  test("rejects malformed planes and backwards time", () => {
    const filter = createChangeFilter();
    const bad = makeCandidate(0, { width: 10, height: 10, data: new Uint8Array(5) });
    expect(() => filter.offer(bad)).toThrow(/data length/u);

    filter.offer(makeCandidate(1000, makeLuma(81)));
    expect(() => filter.offer(makeCandidate(999, makeLuma(82)))).toThrow(/backwards/u);
  });
});
