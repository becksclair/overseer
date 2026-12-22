import { createInferenceWorker } from "./owner-inference.ts";
import { defaultNormalizationForModel } from "./camera-affect-owner-gate.ts";
import { DEFAULT_SFACE_MODEL_NAME, type FaceEmbedder } from "@overseer/camera-vision";

/** Keep inference off the renderer. Solo needs only one session. For groups allow
 * at most three in parallel and leave CPU capacity for localization and encoding. */
export function createOwnerEmbedder(
  modelBytes: Uint8Array,
  modelName = DEFAULT_SFACE_MODEL_NAME,
): FaceEmbedder {
  const concurrency = Math.min(3, Math.max(1, Math.floor(navigator.hardwareConcurrency / 2)));
  const createWorker = () =>
    createInferenceWorker<readonly number[]>("owner-face-worker", { modelBytes, modelName });
  let workers = [createWorker()];
  let closed = false;
  return {
    model: modelName,
    normalize: defaultNormalizationForModel(modelName),
    concurrency,
    embed(tensor) {
      if (closed) throw new Error("Local face worker stopped");
      workers = workers.filter((w) => !w.closed());
      let worker = workers.find((w) => w.available());
      if (!worker && workers.length < concurrency) {
        worker = createWorker();
        workers.push(worker);
      }
      if (!worker) throw new Error("Local face workers busy");
      return worker.run({ tensor }, [tensor.buffer]);
    },
    close() {
      closed = true;
      for (const worker of workers) worker.close();
    },
  };
}
