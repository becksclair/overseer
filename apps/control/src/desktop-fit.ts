import { ANTHROPIC_PROVIDER } from "@overseer/brain-operator";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import type { SkyDesktop, SkyDesktopElement, SkyDesktopResult } from "./sky-desktop.ts";

type Size = { width: number; height: number };
type Box = [number, number, number, number];
type Scale = { x: number; y: number };

/** Claude makes a larger picture smaller itself, and its points are then in that smaller one. */
const CLAUDE_EDGE = 2576;
const CLAUDE_TILES = 4784;
const TILE = 28;

const tiles = ({ width, height }: Size) => Math.ceil(width / TILE) * Math.ceil(height / TILE);

/** The largest size in the same proportions that Claude sees as it is. */
export function claudePicture({ width, height }: Size): Size {
  const scaled = (scale: number) => ({
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  });
  let scale = Math.min(1, CLAUDE_EDGE / Math.max(width, height));
  scale = Math.min(scale, Math.sqrt((CLAUDE_TILES * TILE * TILE) / (width * height)));
  let size = scaled(scale);
  // Tiles that are only partly covered count as whole ones.
  while (tiles(size) > CLAUDE_TILES) size = scaled((scale *= 0.995));
  return size;
}

/** The desktop in pictures that this model sees in their own pixels. */
export function fittedDesktop(native: SkyDesktop, model: OperatorModelSelection | undefined) {
  return model?.instanceId === ANTHROPIC_PROVIDER ? withPictures(native, claudePicture) : native;
}

const shorter = (side: number, by: number) => side && Math.max(1, Math.round(side * by));

/** The corner stays inside the picture, and what can be seen at all stays at least a pixel wide. */
function boxed<T extends { box?: Box }>(item: T, scale: Scale): T {
  if (!item.box) return item;
  const [x, y, width, height] = item.box;
  return {
    ...item,
    box: [
      Math.floor(x * scale.x),
      Math.floor(y * scale.y),
      shorter(width, scale.x),
      shorter(height, scale.y),
    ],
  };
}

function withPictures(native: SkyDesktop, fit: (size: Size) => Size): SkyDesktop {
  /** How much smaller the newest pictures are than the windows they show. */
  const scales = new Map<string, Scale>();

  async function shrink<T extends Size & { png: Uint8Array }>(picture: T) {
    const { width, height, png } = picture;
    const size = fit({ width, height });
    if (size.width === width && size.height === height) return { picture, scale: undefined };
    try {
      const smaller = await new Bun.Image(png).resize(size.width, size.height).png().bytes();
      return {
        picture: { ...picture, ...size, png: smaller },
        scale: { x: size.width / width, y: size.height / height },
      };
    } finally {
      png.fill(0);
    }
  }

  async function fitted(result: SkyDesktopResult): Promise<SkyDesktopResult> {
    if (result.kind === "elements") {
      const scale = scales.get(result.observationId);
      const elements = result.elements.map((item: SkyDesktopElement) =>
        scale ? boxed(item, scale) : item,
      );
      return { ...result, elements };
    }
    if (result.kind === "screen") {
      const { picture, scale } = await shrink(result.screen);
      if (!scale) return result;
      const windows = picture.windows.map((window) => boxed(window, scale));
      return { ...result, screen: { ...picture, windows } };
    }
    if (!("observation" in result) || !result.observation) return result;
    const { picture, scale } = await shrink(result.observation);
    if (!scale) return result;
    scales.set(picture.id, scale);
    const elements = picture.elements.map((item) => boxed(item, scale));
    return { ...result, observation: { ...picture, elements } };
  }

  /** The same point or stroke in the pixels of the window itself. */
  function onWindow(args: unknown): unknown {
    const { observation } = (args ?? {}) as { observation?: unknown };
    const scale = typeof observation === "string" ? scales.get(observation) : undefined;
    if (!scale) return args;
    const enlarge = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(enlarge);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, part]) => {
          if (typeof part !== "number") return [key, key === "points" ? enlarge(part) : part];
          if (/^(?:from_|to_)?x$/u.test(key)) return [key, part / scale.x];
          if (/^(?:from_|to_)?y$/u.test(key)) return [key, part / scale.y];
          return [key, part];
        }),
      );
    };
    return enlarge(args);
  }

  return {
    ...native,
    invoke: async (name, args, call) => fitted(await native.invoke(name, onWindow(args), call)),
  };
}
