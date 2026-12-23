/** Guest-only enrollment from an independent Blender render. The vector never leaves the guest. */
import { createOwnerDetector } from "../../apps/desktop/src/owner-detector.ts";
import { createOwnerEmbedder } from "../../apps/desktop/src/owner-embedder.ts";
import { l2Normalize, warpFaceCrop112 } from "../../packages/camera-vision/src/owner-face-gate.ts";

async function enroll(jpeg) {
  const camera = window.overseer.camera;
  const { embedderBytes, embedderModelName } = await camera.identityModels();
  if (!embedderBytes) throw Error("Missing SFace model in desktop QA");
  const source = document.createElement("canvas");
  const ctx = source.getContext("2d", { willReadFrequently: true });
  const image = await createImageBitmap(new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }));
  const { width, height } = image;
  source.width = width;
  source.height = height;
  ctx.drawImage(image, 0, 0);
  image.close();
  const detector = createOwnerDetector();
  const embedder = createOwnerEmbedder(embedderBytes, embedderModelName);
  try {
    const { faces } = await detector.detect({ source, width, height, atMs: 0 });
    const [face] = faces;
    if (faces.length !== 1 || !face || !("transform" in face))
      throw Error("Expected one rendered face");
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const input = warpFaceCrop112(rgba, width, height, face.transform, {
      layout: "NCHW",
      normalize: embedder.normalize ?? "raw",
    });
    const vector = l2Normalize(await embedder.embed(input));
    return (
      await camera.saveOwnerProfile({
        model: embedder.model,
        enrolledAt: new Date().toISOString(),
        version: 1,
        dims: vector.length,
        vector,
      })
    ).ok;
  } finally {
    detector.close();
    await embedder.close?.();
  }
}

Object.assign(window, { enrollRenderedOwner: enroll });
