import { makePicture, type PictureInput } from "./picture-render.ts";

declare const self: Worker;
// Parsing, raster work and local face inference must not block a live call.
self.addEventListener("message", async ({ data }: MessageEvent<PictureInput>) => {
  try {
    const { source, references, mask } = data;
    const result = await makePicture({
      ...data,
      source: source && Buffer.from(source),
      references: references.map((b) => Buffer.from(b)),
      mask: mask instanceof Uint8Array ? Buffer.from(mask) : mask,
    });
    self.postMessage(result, []);
  } catch (error) {
    self.postMessage(
      {
        error:
          error instanceof Error
            ? data.key
              ? error.message.replaceAll(data.key, "[API key]")
              : error.message
            : "Picture failed.",
      },
      [],
    );
  }
});
