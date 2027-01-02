import type { OwnerFaceBox } from "@overseer/camera-vision";
import { PNG } from "pngjs";
import { z } from "zod";
import { heicToJpeg, isHeic } from "./heic.ts";

const fraction = z.number().min(0).max(1);
export const rectangle = z
  .strictObject({
    left: fraction,
    top: fraction,
    width: fraction.positive(),
    height: fraction.positive(),
  })
  .describe("Fractions of the upright picture, measured from its top left.");
export const corrections = z.strictObject({
  exposure: z.number().optional().describe("Exposure change in stops."),
  balance: z
    .tuple([z.number().positive(), z.number().positive(), z.number().positive()])
    .optional()
    .describe("White balance gains for red, green and blue. Neutral is [1,1,1]."),
  straighten: z.number().optional().describe("Clockwise degrees. Trims the blank edges."),
  crop: rectangle.optional(),
  denoise: fraction.optional().describe("Strength of edge-preserving smoothing, 0 to 1."),
});

export async function upright(bytes: Buffer) {
  return new Bun.Image(isHeic(bytes) ? await heicToJpeg(bytes) : bytes).png().buffer();
}

function box(rect: z.infer<typeof rectangle>, { width, height }: PNG) {
  const x = Math.round(rect.left * width),
    y = Math.round(rect.top * height);
  const w = Math.round((rect.left + rect.width) * width) - x,
    h = Math.round((rect.top + rect.height) * height) - y;
  if (w < 1 || h < 1 || x + w > width || y + h > height)
    throw new Error("The rectangle must be inside the picture.");
  return { x, y, w, h };
}

const byte = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
function straighten(src: PNG, degrees: number) {
  const a = (degrees * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  const { width: w, height: h, data } = src;
  const scale = Math.min(
    w / (w * Math.abs(c) + h * Math.abs(s)),
    h / (h * Math.abs(c) + w * Math.abs(s)),
  );
  const out = new PNG({ width: Math.floor(w * scale), height: Math.floor(h * scale) });
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++) {
      const dx = x - (out.width - 1) / 2,
        dy = y - (out.height - 1) / 2;
      const u = dx * c + dy * s + (w - 1) / 2,
        v = dy * c - dx * s + (h - 1) / 2;
      const left = Math.max(0, Math.min(w - 2, Math.floor(u))),
        top = Math.max(0, Math.min(h - 2, Math.floor(v)));
      const fx = u - left,
        fy = v - top;
      for (let k = 0; k < 4; k++) {
        const i = 4 * (top * w + left) + k,
          j = i + 4 * w;
        out.data[4 * (y * out.width + x) + k] = byte(
          (1 - fy) * ((1 - fx) * data[i]! + fx * data[i + 4]!) +
            fy * ((1 - fx) * data[j]! + fx * data[j + 4]!),
        );
      }
    }
  return out;
}

export function correct(bytes: Buffer, options: z.infer<typeof corrections>) {
  let image: PNG = PNG.sync.read(bytes);
  if (options.straighten) image = straighten(image, options.straighten);
  if (options.crop) {
    const { x, y, w, h } = box(options.crop, image);
    const cropped = new PNG({ width: w, height: h });
    PNG.bitblt(image, cropped, x, y, w, h, 0, 0);
    image = cropped;
  }
  const { width, height, data } = image;
  if (options.denoise) {
    const source = Buffer.from(data);
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < width - 1; x++)
        for (let k = 0; k < 3; k++) {
          const i = (y * width + x) * 4 + k;
          const center = source[i]!;
          let sum = center,
            count = 1;
          for (const delta of [-4, 4, -4 * width, 4 * width]) {
            const neighbour = source[i + delta]!;
            if (Math.abs(neighbour - center) < 20) {
              sum += neighbour;
              count++;
            }
          }
          data[i] = byte(center + (sum / count - center) * options.denoise);
        }
  }
  const gains = (options.balance ?? [1, 1, 1]).map((g) => g * 2 ** ((options.exposure ?? 0) / 2.2));
  for (let i = 0; i < data.length; i += 4)
    for (let k = 0; k < 3; k++) data[i + k] = byte(data[i + k]! * gains[k]!);
  return PNG.sync.write(image);
}

const patches = (w: number, h: number) => Math.ceil(w / 32) * Math.ceil(h / 32);

// Only fit the provider copy. Keep the original for compositing and face comparison.
// 12 million RGBA pixels fit OpenAI's 50 MB limit even with incompressible channels.
export async function fitInput(original: Buffer, google = false, masked = false) {
  if (!google && !masked && original.byteLength < 50_000_000) return original;
  const { width, height } = await new Bun.Image(original).metadata();
  // OpenAI limits the base and its markup to 16,777,216 pixels apiece.
  if (!google && width * height <= 16_777_216 && original.byteLength < 50_000_000) return original;
  const scale = google
    ? Math.max(
        masked ? 512 / Math.min(width, height) : 0,
        Math.min(1, 2048 / Math.sqrt(width * height)),
      )
    : Math.min(1, Math.sqrt(12_000_000 / (width * height)));
  if (scale === 1 && (!google || patches(width, height) <= 4096)) return original;
  let w = Math.round(width * scale),
    h = Math.round(height * scale);
  if (google)
    while (patches(w, h) > 4096) {
      // Round one side to a whole patch and keep the photograph's proportions.
      const factor = Math.min(
        (Math.max(1, Math.floor((w - 1) / 32)) * 32) / w,
        (Math.max(1, Math.floor((h - 1) / 32)) * 32) / h,
      );
      w = Math.max(1, Math.floor(w * factor));
      h = Math.max(1, Math.floor(h * factor));
    }
  return new Bun.Image(original).resize(w, h).png().buffer();
}

export async function maskedInput(
  original: Buffer,
  mask: Buffer | z.infer<typeof rectangle>,
  google: boolean,
) {
  const { width, height } = await new Bun.Image(original).metadata();
  const region = new PNG({ width, height });
  if (Buffer.isBuffer(mask)) {
    const input = PNG.sync.read(await upright(mask));
    if (width !== input.width || height !== input.height)
      throw new Error("The mask must match the upright picture dimensions.");
    const alpha = input.data.some((value, i) => i % 4 === 3 && value !== 255);
    for (let i = 0; i < input.data.length; i += 4)
      region.data[i] = alpha ? 255 - input.data[i + 3]! : input.data[i]!;
  } else {
    const { x, y, w, h } = box(mask, region);
    for (let row = y; row < y + h; row++)
      region.data.fill(255, 4 * (row * width + x), 4 * (row * width + x + w));
  }
  // Normalize both mask conventions to hard, white-on-black for the full-size composite.
  let any = false;
  for (let i = 0; i < region.data.length; i += 4) {
    const edit = region.data[i]! > 127;
    any ||= edit;
    region.data.fill(edit ? 255 : 0, i, i + 3);
    region.data[i + 3] = 255;
  }
  if (!any) throw new Error("There are no editable pixels in this mask.");
  const base = await fitInput(original, google, true);
  if (!google && base === original) return { region, base, markup: outline(region) };
  let fitted: Buffer = PNG.sync.write(region);
  if (base !== original) {
    const target = await new Bun.Image(base).metadata();
    fitted = await new Bun.Image(fitted)
      .resize(target.width, target.height, { filter: "nearest" })
      .png()
      .buffer();
  }
  if (google) return { region, base, mask: fitted };
  return { region, base, markup: outline(PNG.sync.read(fitted)) };
}

// Draw on the protected side only. A whole-frame edit needs no location hint.
function outline({ width, height, data }: PNG) {
  const layer = new PNG({ width, height, fill: true });
  const stroke = Math.max(1, Math.round(Math.min(width, height) / 300));
  let marked = false;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i]) continue;
    const x = (i / 4) % width;
    for (let d = 1; d <= stroke; d++) {
      if (
        (x >= d && data[i - d * 4]) ||
        (x + d < width && data[i + d * 4]) ||
        data[i - d * width * 4] ||
        data[i + d * width * 4]
      ) {
        layer.data.writeUInt32BE(0xff00ffff, i); // Magenta, opaque.
        marked = true;
        break;
      }
    }
  }
  return marked ? PNG.sync.write(layer) : undefined;
}

// A provider may round the aspect ratio. Center-crop the excess instead of stretching faces.
async function centerPatch(edit: Buffer, width: number, height: number) {
  const image = new Bun.Image(edit);
  const rendered = await image.metadata();
  const scale = Math.max(width / rendered.width, height / rendered.height);
  const w = Math.round(rendered.width * scale),
    h = Math.round(rendered.height * scale);
  const resized = PNG.sync.read(await image.resize(w, h).png().buffer());
  if (w === width && h === height) return resized.data;
  const centered = new PNG({ width, height });
  PNG.bitblt(
    resized,
    centered,
    Math.floor((w - width) / 2),
    Math.floor((h - height) / 2),
    width,
    height,
    0,
    0,
  );
  return centered.data;
}

// Average the grain along the seam, then smoothly extend just the RGB difference
// across a coarse grid. No pixels inside the edit contribute to the correction.
function borderColours(width: number, height: number) {
  const pitch = Math.max(2, Math.ceil(Math.max(width, height) / 100));
  const stride = Math.ceil(width / pitch) + 1;
  const length = stride * (Math.ceil(height / pitch) + 1);
  const counts = new Uint32Array(length);
  const channels = Array.from({ length: 3 }, () => new Float64Array(length));

  function sample(i: number, source: Buffer, patch: Buffer) {
    const cell =
      Math.round((i % width) / pitch) + stride * Math.round(Math.floor(i / width) / pitch);
    counts[cell]!++;
    for (let k = 0; k < 3; k++) channels[k]![cell]! += source[4 * i + k]! - patch[4 * i + k]!;
  }

  function extend() {
    const total = counts.reduce((a, b) => a + b, 0);
    if (!total) return;
    for (const channel of channels) {
      const mean = channel.reduce((a, b) => a + b, 0) / total;
      // A redrawn object crossing the seam is a poor colour reference. Limit outliers
      // to three mean absolute deviations before propagating them into the face.
      const spread =
        (3 * channel.reduce((sum, value, i) => sum + Math.abs(value - mean * counts[i]!), 0)) /
        total;
      for (let i = 0; i < length; i++) {
        const value = counts[i] ? channel[i]! / counts[i]! : mean;
        channel[i] = Math.max(mean - spread, Math.min(mean + spread, value));
      }
      // Solve Laplace's equation with fixed border samples. Stop well below one colour level.
      let change;
      do {
        change = 0;
        for (let i = 0; i < length; i++) {
          if (counts[i]) continue;
          const old = channel[i]!;
          const next =
            ((i % stride ? channel[i - 1]! : old) +
              ((i + 1) % stride ? channel[i + 1]! : old) +
              (channel[i - stride] ?? old) +
              (channel[i + stride] ?? old)) /
            4;
          const delta = 1.8 * (next - old);
          channel[i] = old + delta;
          change = Math.max(change, Math.abs(delta));
        }
      } while (change > 0.005);
    }
  }
  return { sample, extend, channels, pitch, stride };
}

/** Feather inward only. Estimate the provider's RGB shift in a narrow ring just outside the seam. */
type ProtectedBox = { left: number; top: number; right: number; bottom: number };
export async function blend(
  original: Buffer,
  edit: Buffer,
  region: PNG,
  neighbours: ProtectedBox[] = [],
) {
  const source = PNG.sync.read(original);
  const { width, height, data } = source;
  const patch = await centerPatch(edit, width, height);
  const radius = Math.max(2, Math.round(Math.min(width, height) / 50));
  const distance = new Uint8Array(width * height);
  for (let i = 0; i < distance.length; i++)
    if (region.data[i * 4]) {
      if (patch[4 * i + 3] !== 255)
        throw new Error(
          "The provider returned transparent pixels in the edited area. The original is unchanged.",
        );
      distance[i] = Math.min(
        radius,
        1 + Math.min(i % width ? distance[i - 1]! : radius, distance[i - width] ?? radius),
      );
    }
  const border = borderColours(width, height);
  for (let i = distance.length - 1; i >= 0; i--) {
    if (distance[i]) {
      distance[i] = Math.min(
        distance[i]!,
        1 + Math.min((i + 1) % width ? distance[i + 1]! : radius, distance[i + width] ?? radius),
      );
    } else if (
      distance[i - width] ||
      distance[i + width] ||
      (i % width && distance[i - 1]) ||
      ((i + 1) % width && distance[i + 1])
    ) {
      if (patch[4 * i + 3] !== 255) continue;
      // Changes to a neighbouring face must not tint this one through the seam.
      const x = i % width,
        y = Math.floor(i / width);
      if (
        neighbours.some(
          (area) => x >= area.left && x < area.right && y >= area.top && y < area.bottom,
        )
      )
        continue;
      border.sample(i, data, patch);
    }
  }
  border.extend();
  const { pitch, stride, channels } = border;
  for (let i = 0; i < distance.length; i++)
    if (distance[i]) {
      const x = (i % width) / pitch,
        y = Math.floor(i / width) / pitch;
      const cell = Math.floor(y) * stride + Math.floor(x);
      const dx = x - Math.floor(x),
        dy = y - Math.floor(y);
      const f = distance[i]! / radius,
        weight = f * f * (3 - 2 * f);
      for (let k = 0; k < 3; k++) {
        const p = 4 * i + k;
        const c = channels[k]!;
        const top = c[cell]! * (1 - dx) + c[cell + 1]! * dx;
        const bottom = c[cell + stride]! * (1 - dx) + c[cell + stride + 1]! * dx;
        const offset = top * (1 - dy) + bottom * dy;
        data[p] = byte(data[p]! * (1 - weight) + (patch[p]! + offset) * weight);
      }
    }
  return PNG.sync.write(source);
}

export type Region = z.infer<typeof rectangle> | Buffer;

/** Include surrounding texture, keeping even a chin or stray hair near an edge in the crop. */
export async function editCrop(source: PNG, mask: Region, others: OwnerFaceBox[] = []) {
  const { width, height } = source;
  let bounds;
  let bitmap: PNG | undefined;
  if (Buffer.isBuffer(mask)) {
    bitmap = PNG.sync.read(await upright(mask));
    if (bitmap.width !== width || bitmap.height !== height)
      throw new Error("The mask must match the upright picture dimensions.");
    const alpha = bitmap.data.some((value, i) => i % 4 === 3 && value !== 255);
    let x = width,
      y = height,
      right = -1,
      bottom = -1;
    for (let i = 0; i < width * height; i++) {
      const editable = alpha ? bitmap.data[4 * i + 3]! < 128 : bitmap.data[4 * i]! > 127;
      if (!editable) continue;
      x = Math.min(x, i % width);
      y = Math.min(y, Math.floor(i / width));
      right = Math.max(right, i % width);
      bottom = Math.max(bottom, Math.floor(i / width));
    }
    if (right < 0) throw new Error("There are no editable pixels in this mask.");
    bounds = { x, y, w: right - x + 1, h: bottom - y + 1 };
  } else bounds = box(mask, source);
  const side = Math.max(bounds.w, bounds.h) * 2;
  const w = Math.min(side, width),
    h = Math.min(side, height);
  const x = Math.max(0, Math.min(width - w, Math.round(bounds.x + (bounds.w - w) / 2)));
  const y = Math.max(0, Math.min(height - h, Math.round(bounds.y + (bounds.h - h) / 2)));
  const crop = (picture: PNG) => {
    const part = new PNG({ width: w, height: h });
    PNG.bitblt(picture, part, x, y, w, h, 0, 0);
    return PNG.sync.write(part);
  };
  // The detector boxes themselves can overlap, even after splitting the padding.
  // Remove every other face from both the provider guide and the local composite.
  let clipped: PNG | undefined;
  const neighbours: ProtectedBox[] = [];
  for (const other of others) {
    const otherBox = {
      left: Math.floor(other.xMin * width) - x,
      top: Math.floor(other.yMin * height) - y,
      right: Math.ceil(other.xMax * width) - x,
      bottom: Math.ceil(other.yMax * height) - y,
    };
    neighbours.push(otherBox);
    const left = Math.max(bounds.x, otherBox.left + x);
    const top = Math.max(bounds.y, otherBox.top + y);
    const right = Math.min(bounds.x + bounds.w, otherBox.right + x);
    const bottom = Math.min(bounds.y + bounds.h, otherBox.bottom + y);
    if (left >= right || top >= bottom) continue;
    if (!clipped) {
      clipped = new PNG({ width: w, height: h, fill: true });
      for (let row = bounds.y; row < bounds.y + bounds.h; row++) {
        const start = 4 * ((row - y) * w + bounds.x - x);
        clipped.data.fill(255, start, start + 4 * bounds.w);
      }
    }
    for (let row = top; row < bottom; row++) {
      const start = 4 * ((row - y) * w + left - x);
      clipped.data.fill(0, start, start + 4 * (right - left));
    }
  }
  // An alpha mask uses zero for editable pixels. Make this bitmap opaque instead.
  if (clipped) for (let i = 3; i < clipped.data.length; i += 4) clipped.data[i] = 255;
  return {
    x,
    y,
    width: w,
    height: h,
    neighbours,
    original: crop(source),
    mask: clipped
      ? PNG.sync.write(clipped)
      : bitmap
        ? crop(bitmap)
        : {
            left: (bounds.x - x) / w,
            top: (bounds.y - y) / h,
            width: bounds.w / w,
            height: bounds.h / h,
          },
  };
}
