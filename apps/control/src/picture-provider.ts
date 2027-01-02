import { pictureQuality, type PictureProvider } from "@overseer/protocol";
import { z } from "zod";

export const pictureModels = {
  openai: "gpt-image-2.6-sunburst",
  fast: "gpt-image-2.6-flare",
  google: "gemini-nano-banana-3",
} as const;

export const renderOptions = {
  model: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Exact provider model ID, including a newer one. Set provider with it."),
  background: z.enum(["transparent", "opaque"]).optional(),
  quality: pictureQuality
    .optional()
    .describe(
      "OpenAI rendering quality. Google uses minimal, medium or high thinking, with low mapped to minimal and xhigh/max to high.",
    ),
  complexity: z.enum(["low", "medium", "high"]).optional().describe("OpenAI planning effort."),
  size: z
    .string()
    .trim()
    .optional()
    .describe(
      "OpenAI WIDTHxHEIGHT in multiples of 16, up to 3840 per edge and 8,294,400 pixels, at most 3:1 in either direction. Google 1K, 2K, 4K or 8K. Omit for the shape of the photo or masked region.",
    ),
  aspect_ratio: z
    .string()
    .regex(/^[1-9]\d*:[1-9]\d*$/)
    .optional()
    .describe("Width:height, such as 3:2. An explicit OpenAI size already determines this."),
};
const renderSchema = z.object(renderOptions);
export type Render = z.infer<typeof renderSchema> & {
  prompt: string;
  provider: PictureProvider;
  key: string;
  images: Buffer[];
  mask?: Buffer;
  markup?: Buffer;
};
type FetchPicture = (url: string, options: RequestInit & { timeout: false }) => Promise<Response>;

export function openAISize(size?: string, aspect_ratio?: string) {
  if (size === "auto") size = undefined;
  if (!size && aspect_ratio) {
    const [w, h] = aspect_ratio.split(":").map(Number);
    const scale = Math.sqrt(w! / h!);
    size = Math.round(64 * scale) * 16 + "x" + Math.round(64 / scale) * 16;
  }
  return size;
}

const png = (bytes: Buffer) => new Blob([new Uint8Array(bytes)], { type: "image/png" });

function openAI({
  model,
  quality,
  complexity,
  size,
  aspect_ratio,
  prompt,
  key,
  images,
  markup,
  background,
}: Render) {
  const fields = {
    model: model ?? pictureModels.openai,
    prompt: markup
      ? "Edit the area indicated by the magenta outline in the markup on image 1. Return the whole image with the same framing and no outline.\n" +
        prompt
      : prompt,
    quality,
    complexity,
    size: openAISize(size, aspect_ratio),
    background,
    output_format: "png",
  };
  const headers = { Authorization: "Bearer " + key };
  if (!images.length)
    return {
      url: "https://api.openai.com/v1/images/generations",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(fields),
    };
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) if (value) body.set(name, value);
  images.forEach((bytes, i) => body.append("image[]", png(bytes), i + ".png"));
  if (markup) body.set("markup", png(markup), "markup.png");
  return { url: "https://api.openai.com/v1/images/edits", headers, body };
}

const image = (bytes: Buffer, role?: string) => ({
  type: "image",
  mime_type: "image/png",
  data: bytes.toString("base64"),
  annotations: role ? [{ type: "image_metadata", reference_type: role }] : undefined,
});

function google({
  model,
  quality,
  size,
  aspect_ratio,
  prompt,
  key,
  images,
  mask,
  complexity,
  background,
}: Render) {
  if (complexity) throw new Error("Google takes quality for thinking level. Leave complexity out.");
  const input = images.map((bytes, i) => image(bytes, mask && i === 0 ? "base_image" : undefined));
  if (mask) input.splice(1, 0, image(mask, "mask"));
  const thinking =
    quality && quality !== "auto"
      ? ({ low: "minimal", medium: "medium", high: "high", xhigh: "high", max: "high" } as const)[
          quality
        ]
      : undefined;
  return {
    url: "https://generativelanguage.googleapis.com/v1beta/interactions",
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
      "Api-Revision": "2026-05-20",
    },
    body: JSON.stringify({
      model: model ?? pictureModels.google,
      input: [...input, { type: "text", text: prompt }],
      response_modalities: ["text", "image"],
      generation_config: thinking ? { thinking_level: thinking } : undefined,
      response_format: {
        type: "image",
        mime_type: "image/png",
        image_size: size && size !== "auto" ? size : mask ? "2K" : undefined,
        aspect_ratio,
        background,
      },
    }),
  };
}

const reply = z.object({
  error: z.object({ message: z.string() }).nullish(),
  data: z.array(z.object({ b64_json: z.string().optional() })).optional(),
  steps: z
    .array(
      z.object({
        type: z.string(),
        content: z
          .array(
            z.object({
              type: z.string(),
              data: z.string().optional(),
              text: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  status: z.string().optional(),
});

export async function renderPicture(
  input: Render,
  signal: AbortSignal,
  send: FetchPicture = fetch,
) {
  const { url, headers, body } = input.provider === "openai" ? openAI(input) : google(input);
  const timeout = AbortSignal.timeout(600_000);
  try {
    const response = await send(url, {
      method: "POST",
      headers,
      body,
      timeout: false,
      signal: AbortSignal.any([signal, timeout]),
    });
    const result = reply.safeParse(await response.json().catch(() => null)).data;
    const parts =
      result?.steps?.filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []) ?? [];
    const data = result?.data?.[0]?.b64_json ?? parts.find((p) => p.type === "image")?.data;
    if (!response.ok || !data) {
      const reason =
        result?.error?.message ||
        parts
          .map((p) => p.text)
          .filter(Boolean)
          .join(" ") ||
        result?.status ||
        response.statusText ||
        "No image returned";
      throw new Error(
        input.provider + " (" + response.status + "): " + reason.replaceAll(input.key, "[API key]"),
      );
    }
    return Buffer.from(data, "base64");
  } catch (error) {
    if (timeout.aborted)
      throw new Error("The picture request timed out. The provider may have processed it.", {
        cause: error,
      });
    throw error;
  }
}

// Google's resolution classes vary with composition. The 4K and 8K rows scale from 2K.
// https://aistudio.google.com/docs/image-generation#image-size
const bananaSizes: [number, number, number, number][] = [
  [1024, 1024, 2048, 2048],
  [2048, 512, 4096, 1024],
  [2816, 352, 5632, 704],
  [1248, 832, 2496, 1664],
  [1152, 864, 2336, 1752],
  [1120, 895, 2272, 1817],
  [1344, 756, 2720, 1530],
  [1493, 640, 3061, 1312],
];
export function undersized(
  width: number,
  height: number,
  size: string,
  provider: PictureProvider,
  aspect?: string,
) {
  if (provider === "openai") {
    const [w, h] = size.split("x").map(Number);
    return width < w! || height < h!;
  }
  const level = parseInt(size);
  const [a, b] = aspect?.split(":").map(Number) ?? [width, height];
  const wide = a! >= b!;
  const ratio = wide ? a! / b! : b! / a!;
  // Auto framing has no exact target aspect. Use the closest published shape.
  const distance = ([w, h]: number[]) => Math.abs(w! / h! - ratio);
  const [w, h, w2, h2] = bananaSizes.reduce((l, r) => (distance(l) < distance(r) ? l : r));
  const x = level === 1 ? w : (w2 * level) / 2;
  const y = level === 1 ? h : (h2 * level) / 2;
  return (wide ? width : height) < x || (wide ? height : width) < y;
}

const rounded = (n: number) => Math.min(3840, Math.max(16, Math.round(n / 16) * 16));

/** Fill the available pixels in the source shape. A creative size preference never rotates a photo. */
export function editSize(
  provider: PictureProvider,
  width: number,
  height: number,
  masked: boolean,
  requested?: string,
) {
  if (provider === "google") {
    const ratio = width / height;
    const shapes = ["1:1", "4:1", "8:1", "3:2", "4:3", "5:4", "16:9"];
    if (width > height) shapes.push("21:9");
    const aspect_ratio = shapes
      .map((shape) => (width < height ? shape.split(":").toReversed().join(":") : shape))
      .map((shape) => {
        const [w, h] = shape.split(":").map(Number);
        return { shape, difference: Math.abs(Math.log(w! / h! / ratio)) };
      })
      .toSorted((a, b) => a.difference - b.difference)[0]!.shape;
    const edge = Math.sqrt(width * height);
    return {
      aspect_ratio,
      size: masked || edge > 4096 ? "8K" : edge > 2048 ? "4K" : edge > 1024 ? "2K" : "1K",
    };
  }
  const ratio = Math.max(1 / 3, Math.min(3, width / height));
  const dimensions = requested?.split("x").map(Number);
  const target = dimensions?.length === 2 ? dimensions[0]! * dimensions[1]! : undefined;
  const pixels = Math.min(8294400, Math.max(655360, target || (masked ? 8294400 : width * height)));
  let w = rounded(Math.min(3840 * ratio, Math.sqrt(pixels * ratio)));
  let h = rounded(w / ratio);
  while (w * h > 8294400 || w > 3 * h || h > 3 * w) {
    if (w / h > ratio) w -= 16;
    else h -= 16;
  }
  while (w * h < 655360) {
    if (w / h < ratio) w += 16;
    else h += 16;
  }
  return { size: w + "x" + h };
}
