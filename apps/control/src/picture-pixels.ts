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

// Only fit the provider copy. Keep the original for compositing and face comparison.
// 12 million RGBA pixels fit OpenAI's 50 MB limit even with incompressible channels.
export async function fitInput(original: Buffer, googleMask = false) {
  if (!googleMask && original.byteLength < 50_000_000) return original;
  const { width, height } = await new Bun.Image(original).metadata();
  const scale = googleMask
    ? Math.max(512 / Math.min(width, height), Math.min(1, 2048 / Math.sqrt(width * height)))
    : Math.min(1, Math.sqrt(12_000_000 / (width * height)));
  if (scale === 1) return original;
  return new Bun.Image(original)
    .resize(Math.round(width * scale), Math.round(height * scale))
    .png()
    .buffer();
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
  const binary = PNG.sync.write(region);
  const base = await fitInput(original, google);
  let fitted: Buffer = binary;
  if (base !== original) {
    const target = await new Bun.Image(base).metadata();
    fitted = await new Bun.Image(binary)
      .resize(target.width, target.height, { filter: "nearest" })
      .png()
      .buffer();
  }
  if (google) return { region, base, mask: fitted };
  const alpha = PNG.sync.read(fitted);
  for (let i = 0; i < alpha.data.length; i += 4) alpha.data[i + 3] = 255 - alpha.data[i]!;
  return { region, base, mask: PNG.sync.write(alpha) };
}

/** Feather inward only. Estimate the provider's RGB shift in a narrow ring just outside the seam. */
export async function blend(original: Buffer, edit: Buffer, region: PNG) {
  const source = PNG.sync.read(original);
  const { width, height, data } = source;
  const patch = PNG.sync.read(await new Bun.Image(edit).resize(width, height).png().buffer()).data;
  const radius = Math.max(2, Math.round(Math.min(width, height) / 250));
  const distance = new Uint8Array(width * height);
  for (let i = 0; i < distance.length; i++)
    if (region.data[i * 4]) {
      distance[i] = Math.min(
        radius,
        1 + Math.min(i % width ? distance[i - 1]! : radius, distance[i - width] ?? radius),
      );
    }
  const shift = [0, 0, 0];
  let samples = 0;
  for (let i = distance.length - 1; i >= 0; i--) {
    if (distance[i]) {
      distance[i] = Math.min(
        distance[i]!,
        1 + Math.min((i + 1) % width ? distance[i + 1]! : radius, distance[i + width] ?? radius),
      );
    } else if (distance[i - width] || distance[i + width] || distance[i - 1] || distance[i + 1]) {
      samples++;
      for (let k = 0; k < 3; k++) shift[k]! += data[4 * i + k]! - patch[4 * i + k]!;
    }
  }
  for (let i = 0; i < distance.length; i++)
    if (distance[i]) {
      const f = distance[i]! / radius,
        weight = f * f * (3 - 2 * f);
      for (let k = 0; k < 4; k++) {
        const p = 4 * i + k,
          offset = (shift[k] ?? 0) / Math.max(1, samples);
        data[p] = byte(data[p]! * (1 - weight) + (patch[p]! + offset) * weight);
      }
    }
  return PNG.sync.write(source);
}
