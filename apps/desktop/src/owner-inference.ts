/** A local session owns at most one sample at a time. Never queue camera frames. */
export function createInferenceWorker<Result>(
  name: "owner-face-worker" | "owner-detection-worker",
  model: object,
) {
  // MediaPipe loads its local WASM factory with importScripts in a classic worker.
  const worker = new Worker(`./dist/${name}.js`, {
    type: name === "owner-detection-worker" ? "classic" : "module",
  });
  return bindInferenceWorker<Result>(worker, model);
}

export function bindInferenceWorker<Result>(worker: Worker, model: object) {
  let pending: ReturnType<typeof Promise.withResolvers<Result>> | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    worker.terminate();
    pending?.reject(new Error("Local face worker stopped"));
    pending = undefined;
  }
  worker.addEventListener("error", (error) => {
    error.preventDefault();
    close();
  });
  worker.addEventListener("messageerror", close);
  worker.addEventListener("message", ({ data }: MessageEvent<Result | false | null>) => {
    if (data === null) {
      close();
      return;
    }
    if (data === false) pending?.reject(new Error("Local face sample rejected"));
    else pending?.resolve(data);
    pending = undefined;
  });
  worker.postMessage(model, []);
  return {
    closed: () => closed,
    available: () => !closed && !pending,
    run(message: object, transfer: Transferable[]) {
      if (closed || pending) throw new Error("Local face worker unavailable");
      const next = Promise.withResolvers<Result>();
      worker.postMessage(message, transfer);
      pending = next;
      return next.promise;
    },
    close,
  };
}

// The desktop tsconfig includes DOM, so distinguish the dedicated worker from a Window.
export function replyToRenderer(value: unknown) {
  const worker = self as unknown as { postMessage(value: unknown, transfer: Transferable[]): void };
  worker.postMessage(value, []);
}
