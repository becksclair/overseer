import { z } from "zod";
import { checkFaces } from "./picture-faces.ts";
import { savePicture } from "./picture-files.ts";
import { blend, correct, corrections, fitInput, maskedInput, upright } from "./picture-pixels.ts";
import { openAISize, renderPicture, undersized, type Render } from "./picture-provider.ts";

export type PictureInput = Omit<Render, "images" | "mask"> & {
  source?: Buffer;
  references: Buffer[];
  mask?: Parameters<typeof maskedInput>[1];
  adjustments?: z.infer<typeof corrections>;
  models: string[];
  path: string;
};

export async function makePicture(input: PictureInput, send?: Parameters<typeof renderPicture>[2]) {
  const { source, references, mask, adjustments, models, path, provider } = input;
  const before = source && (await upright(source));
  const base = before && adjustments ? correct(before, adjustments) : before;
  const masked = base && mask ? await maskedInput(base, mask, provider === "google") : undefined;
  const providerCopy = (bytes: Buffer) => (provider === "openai" ? fitInput(bytes) : bytes);
  const images = await Promise.all(references.map(async (ref) => providerCopy(await upright(ref))));
  if (input.prompt && base) images.unshift(masked?.base ?? (await providerCopy(base)));
  const rendered = input.prompt
    ? await renderPicture(
        { ...input, images, mask: masked?.mask },
        new AbortController().signal,
        send,
      )
    : base!;
  const result = masked ? await blend(base!, rendered, masked.region) : rendered;
  const dimensions = await savePicture(path, result);
  const check = before ? await checkFaces(before, result, models) : undefined;
  const { width, height } = await new Bun.Image(rendered).metadata();
  const requested = provider === "openai" ? openAISize(input.size, input.aspect_ratio) : input.size;
  const notes: string[] = [];
  if (input.prompt && requested && requested !== "auto") {
    if (undersized(width, height, requested, provider, input.aspect_ratio))
      notes.push(
        "Provider returned " +
          width +
          "×" +
          height +
          ", smaller than requested (" +
          requested +
          ").",
      );
  }
  if (check?.warning) notes.push(check.warning);
  return { ...dimensions, notes, ...(check && "scores" in check && { scores: check.scores }) };
}
