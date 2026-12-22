import { expect, test } from "bun:test";
import { createOwnerEmbedder } from "./owner-embedder.ts";
import { bindInferenceWorker } from "./owner-inference.ts";

test("worker rejects one malformed sample without poisoning the camera or queuing frames", async () => {
  let sends = 0;
  let terminated = 0;
  const worker = Object.assign(new EventTarget(), {
    postMessage() {
      sends++;
    },
    terminate() {
      terminated++;
    },
  });
  const session = bindInferenceWorker<number>(worker as unknown as Worker, {});
  expect(sends).toBe(1);
  const first = session.run({}, []);
  expect(session.available()).toBeFalse();
  expect(() => session.run({}, [])).toThrow();
  expect(sends).toBe(2);
  worker.dispatchEvent(new MessageEvent("message", { data: false }));
  await expect(first).rejects.toThrow("sample rejected");
  expect(session.available()).toBeTrue();
  const next = session.run({}, []);
  worker.dispatchEvent(new MessageEvent("message", { data: 2 }));
  expect(await next).toBe(2);
  const final = session.run({}, []);
  session.close();
  await expect(final).rejects.toThrow("worker stopped");
  worker.dispatchEvent(new MessageEvent("message", { data: 3 }));
  expect(session.available()).toBeFalse();
  expect(() => session.run({}, [])).toThrow();
  session.close();
  expect(terminated).toBe(1);
});

test("a failed worker is replaced before the next full group batch", async () => {
  const original = globalThis.Worker;
  const workers: EventTarget[] = [];
  class FakeWorker extends EventTarget {
    constructor() {
      super();
      workers.push(this);
    }
    postMessage() {}
    terminate() {}
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    const pool = createOwnerEmbedder(new Uint8Array());
    const batch = () =>
      Array.from({ length: pool.concurrency! }, () => pool.embed(new Float32Array()));
    const first = Promise.all(batch());
    workers.forEach((worker, i) =>
      worker.dispatchEvent(new MessageEvent("message", { data: i === 0 ? null : [] })),
    );
    await expect(first).rejects.toThrow("stopped");
    const retry = Promise.all(batch());
    expect(workers).toHaveLength(pool.concurrency! + 1);
    workers
      .slice(1)
      .forEach((worker) => worker.dispatchEvent(new MessageEvent("message", { data: [] })));
    expect(await retry).toHaveLength(pool.concurrency!);
    pool.close?.();
    expect(batch).toThrow("stopped");
  } finally {
    globalThis.Worker = original;
  }
});
