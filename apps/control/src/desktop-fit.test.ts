import { expect, test } from "bun:test";
import { claudePicture, fittedDesktop } from "./desktop-fit.ts";
import type { SkyDesktop, SkyDesktopObservation, SkyDesktopResult } from "./sky-desktop.ts";
import { pixel } from "./sky-desktop-fixture.ts";

const claude = { instanceId: "anthropic", model: "claude-sonnet-5-6", options: [] };
const plan = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
const live = { isCurrent: () => true };

/** A desktop with one window of this size, and what reached it. */
async function desktopOf(width: number, height: number, box = [width / 2, height / 2, 100, 50]) {
  const png = Buffer.from(await pixel.resize(width, height).png().bytes());
  const observation = {
    id: "one",
    width,
    height,
    png,
    elements: [{ id: 1, role: "button", box }],
  } as unknown as SkyDesktopObservation;
  const received: [string, unknown][] = [];
  const native = {
    tools: [],
    isLatest: () => true,
    dispose() {},
    invoke: async (name: string, args: unknown): Promise<SkyDesktopResult> => {
      received.push([name, args]);
      if (name === "desktop_inspect_elements") {
        const { elements } = observation;
        return { kind: "elements", observationId: "one", elements, remaining: 0 };
      }
      if (name === "desktop_observe") return { kind: "observation", observation };
      return { kind: "cancelled", dispatched: true };
    },
  } as unknown as SkyDesktop;
  return { native, png, received };
}

async function look(desktop: SkyDesktop) {
  const result = await desktop.invoke("desktop_observe", {}, live);
  if (result.kind !== "observation") throw new Error("No picture");
  return result.observation;
}

test.each([
  [200, 100],
  [1512, 982],
  [1920, 1080],
  [2560, 1440],
  [4096, 2304],
  [1200, 4000],
  [3000, 3000],
])("a picture of %d x %d fits what Claude sees whole", (width, height) => {
  const fit = claudePicture({ width, height });
  expect(Math.max(fit.width, fit.height)).toBeLessThanOrEqual(2576);
  expect(Math.ceil(fit.width / 28) * Math.ceil(fit.height / 28)).toBeLessThanOrEqual(4784);
  expect(fit.width / fit.height).toBeCloseTo(width / height, 1);
  if (width * height < 2_000_000) expect(fit).toEqual({ width, height });
});

/** In the middle of the large window, in its own pixels. */
const near = (at: { x: number; y: number }) => {
  expect(at.x).toBeCloseTo(2048, 5);
  expect(at.y).toBeCloseTo(1152, 5);
};

test("Claude gets a large window smaller, and its points land where it aimed", async () => {
  const { native, png, received } = await desktopOf(4096, 2304);
  const desktop = fittedDesktop(native, claude);
  const seen = await look(desktop);

  const { width, height } = await new Bun.Image(seen.png).metadata();
  expect({ width, height }).toEqual({ width: seen.width, height: seen.height });
  expect(seen.width).toBeLessThan(4096);
  expect(png.some(Boolean)).toBe(false);
  const [x, y] = seen.elements[0]!.box!;
  expect(Math.abs(x - seen.width / 2)).toBeLessThan(1);
  expect(Math.abs(y - seen.height / 2)).toBeLessThan(1);

  const page = await desktop.invoke("desktop_inspect_elements", { observation: "one" }, live);
  expect(page).toMatchObject({
    elements: [{ box: [x, y, expect.any(Number), expect.any(Number)] }],
  });

  const middle = { x: seen.width / 2, y: seen.height / 2 };
  await desktop.invoke("desktop_click", { observation: "one", ...middle, clicks: 2 }, live);
  const click = received.at(-1)![1] as { x: number; y: number; clicks: number };
  near(click);
  expect(click.clicks).toBe(2);

  await desktop.invoke("desktop_draw", { observation: "one", points: [middle, middle] }, live);
  for (const point of (received.at(-1)![1] as { points: [] }).points) near(point);

  const drag = { from_x: middle.x, from_y: middle.y, to_x: middle.x, to_y: middle.y };
  await desktop.invoke("desktop_drag", { observation: "one", ...drag }, live);
  const dragged = received.at(-1)![1] as typeof drag;
  near({ x: dragged.from_x, y: dragged.from_y });
  near({ x: dragged.to_x, y: dragged.to_y });
});

test("an item on the last pixel stays inside the smaller picture", async () => {
  const { native } = await desktopOf(4096, 4096, [4095, 4095, 1, 1]);
  const seen = await look(fittedDesktop(native, claude));
  expect(seen.elements[0]!.box).toEqual([seen.width! - 1, seen.height! - 1, 1, 1]);
});

test("a window that Claude sees whole, and any window for another model, stay as they are", async () => {
  const small = await desktopOf(1200, 800);
  expect((await look(fittedDesktop(small.native, claude))).png).toBe(small.png);
  const large = await desktopOf(4096, 2304);
  expect(fittedDesktop(large.native, plan)).toBe(large.native);
});
