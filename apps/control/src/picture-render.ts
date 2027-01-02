import { PNG } from "pngjs";
import { z } from "zod";
import { checkFaces, faceRegions, checkFaceRegions, selectFaceRegions } from "./picture-faces.ts";
import { savePicture, saveGalleryCopy } from "./picture-files.ts";
import { heicToJpeg, isHeic, jpegToHeic } from "./heic.ts";
import { editedJpeg, samePhotoMetadata } from "./picture-photo.ts";
import {
  blend,
  correct,
  corrections,
  editCrop,
  fitInput,
  maskedInput,
  upright,
  type Region,
} from "./picture-pixels.ts";
import {
  editSize,
  openAISize,
  renderPicture,
  undersized,
  type Render,
} from "./picture-provider.ts";

export type PictureInput = Omit<Render, "images" | "mask" | "markup"> & {
  source?: Buffer;
  local_mask_only?: boolean;
  sourceName?: string;
  references: Buffer[];
  mask?: Region | { faces: "all" | number[] };
  adjustments?: z.infer<typeof corrections>;
  models: string[];
  path: string;
};

export async function makePicture(
  input: PictureInput,
  send?: Parameters<typeof renderPicture>[2],
  locate = faceRegions,
) {
  const { references, mask, adjustments, models, path, provider } = input;
  const heic = input.source && isHeic(input.source) ? input.source : undefined;
  const source = heic ? Buffer.from(await heicToJpeg(heic)) : input.source;
  const before = source && (await upright(source));
  const base = before && adjustments ? correct(before, adjustments) : before;
  const background = mask ? "opaque" : (input.background ?? (source ? "opaque" : undefined));
  const google = provider === "google";
  const extras = await Promise.all(
    references.map(async (ref) => fitInput(await upright(ref), google)),
  );
  const notes: string[] = [];
  async function render(photo?: Buffer, region?: Region, neighbours?: Parameters<typeof blend>[3]) {
    const masked = photo && region ? await maskedInput(photo, region, google) : undefined;
    const images = photo ? [masked?.base ?? (await fitInput(photo, google)), ...extras] : extras;
    const dimensions = photo && (await new Bun.Image(photo).metadata());
    const shape =
      dimensions && editSize(provider, dimensions.width, dimensions.height, !!masked, input.size);
    const aspect_ratio = masked ? shape?.aspect_ratio : (input.aspect_ratio ?? shape?.aspect_ratio);
    const size =
      input.size && input.size !== "auto" && (google || !masked)
        ? input.size
        : !google && !masked && input.aspect_ratio
          ? undefined
          : shape?.size;
    const rendered = await renderPicture(
      {
        ...input,
        images,
        background,
        mask: input.local_mask_only ? undefined : masked?.mask,
        markup: input.local_mask_only ? undefined : masked?.markup,
        size,
        aspect_ratio,
      },
      new AbortController().signal,
      send,
    );
    const { width, height } = await new Bun.Image(rendered).metadata();
    const requested = google ? size : openAISize(size, aspect_ratio);
    if (requested && undersized(width, height, requested, provider, aspect_ratio))
      notes.push(`Provider returned ${width}×${height}, smaller than requested (${requested}).`);
    return masked ? blend(photo!, rendered, masked.region, neighbours) : rendered;
  }
  let result: Buffer;
  let faces: Awaited<ReturnType<typeof locate>> | undefined;
  if (!input.prompt) result = base!;
  else if (base && mask) {
    const photo = PNG.sync.read(base);
    let regions: Region[];
    if ("faces" in mask) {
      faces = await locate(base, models);
      regions = selectFaceRegions(faces, mask.faces);
    } else regions = [mask];
    for (const region of regions) {
      const others = faces?.flatMap((face) => (face !== region && face.box ? [face.box] : []));
      const crop = await editCrop(photo, region, others);
      const patch = PNG.sync.read(await render(crop.original, crop.mask, crop.neighbours));
      PNG.bitblt(patch, photo, 0, 0, crop.width, crop.height, crop.x, crop.y);
    }
    result = PNG.sync.write(photo);
  } else result = await render(base);
  if (source && source[0] === 255 && source[1] === 216 && background !== "transparent") {
    result = await editedJpeg(
      source,
      result,
      input.prompt && !mask ? undefined : (adjustments ?? {}),
      notes,
      heic,
    );
  }
  if (faces) checkFaceRegions(faces, await locate(result, models));
  const dimensions = await savePicture(path, result, input.sourceName);
  if (heic && background !== "transparent") {
    try {
      const encoded = await jpegToHeic(result);
      const decoded = Buffer.from(await heicToJpeg(encoded));
      if (!(await samePhotoMetadata(result, decoded))) throw new Error("HEIC metadata changed");
      await saveGalleryCopy(path, encoded);
    } catch {
      notes.push(
        "HEIC with matching metadata was unavailable. The gallery copy is JPEG at quality 95.",
      );
    }
  }
  if (before) {
    const original = await new Bun.Image(before).metadata();
    if (dimensions.width < original.width || dimensions.height < original.height)
      notes.push(
        `The copy is ${dimensions.width}×${dimensions.height}, smaller than the original ${original.width}×${original.height}.`,
      );
  }
  const check = before ? await checkFaces(before, result, models) : undefined;
  if (check?.warning) notes.push(check.warning);
  return { ...dimensions, notes, ...(check && "scores" in check && { scores: check.scores }) };
}
