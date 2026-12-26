import { expect, test } from "bun:test";
import { AndroidVoiceLifecycle, voiceRefusal } from "./voice-lifecycle.ts";

for (const leg of ["enter", "exit", "recall", "recovery"]) {
  test(`${leg}: a native 429 fences replacement and recovery before teardown`, async () => {
    const call = new AndroidVoiceLifecycle(() => {});
    let generation = 0;
    let posts = 0;
    let stops = 0;
    await call.start(
      async () => {},
      async (token) => {
        generation = token;
      },
      async () => {},
    );
    const signal = async () => {
      posts++;
      throw Object.assign(new Error("private-sdp"), { code: "HTTP_429" });
    };
    for (let attempt = 0; attempt < 4 && call.isCurrent(generation); attempt++) {
      try {
        await call.signalReplacement(
          generation,
          signal,
          () =>
            void call.end(async () => {
              stops++;
            }),
        );
      } catch (error) {
        expect((error as Error).message).not.toContain("private-sdp");
      }
    }
    await call.ending;
    expect(posts).toBe(1);
    expect(stops).toBe(1);
    expect(call.phase).toBe("idle");
  });
}

test("no credits also ends a replacement, and says what helps", async () => {
  const call = new AndroidVoiceLifecycle(() => {});
  let stopped: Error | undefined;
  const refused = call.signalReplacement(
    0,
    async () => {
      throw Object.assign(new Error("private-sdp"), { code: "HTTP_402" });
    },
    (reason) => (stopped = reason),
    () => true,
  );
  await expect(refused).rejects.toThrow("out of credits");
  expect(stopped?.message).toContain("type if your chat model is set up");
  expect(voiceRefusal({ code: "HTTP_429" })?.message).toBe(
    "Voice rate limit reached. Try again later.",
  );
  expect(voiceRefusal({ code: "HTTP_500" })).toBeUndefined();
});

test("a transient error stays retryable and a stale 429 cannot stop a new call", async () => {
  const call = new AndroidVoiceLifecycle(() => {});
  let generation = 0;
  const start = () =>
    call.start(
      async () => {},
      async (token) => {
        generation = token;
      },
      async () => {},
    );
  await start();
  const stop = () => void call.end(async () => {});
  const transient = Object.assign(new Error("transient"), { code: "HTTP_503" });
  await expect(
    call.signalReplacement(
      generation,
      async () => {
        throw transient;
      },
      stop,
    ),
  ).rejects.toBe(transient);
  expect(await call.signalReplacement(generation, async () => "ready", stop)).toBe("ready");
  const swapped = new AbortController();
  const older = Promise.withResolvers<string>();
  const replaced = call.signalReplacement(
    generation,
    () => older.promise,
    stop,
    () => call.isCurrent(generation) && !swapped.signal.aborted,
  );
  swapped.abort();
  older.reject({ code: "HTTP_429" });
  await expect(replaced).rejects.toThrow("rate limit");
  expect(call.phase).toBe("active");
  const pending = Promise.withResolvers<string>();
  const stale = call.signalReplacement(generation, () => pending.promise, stop);
  await call.end(async () => {});
  await start();
  pending.reject({ code: "HTTP_429" });
  await expect(stale).rejects.toThrow("rate limit");
  expect(call.phase).toBe("active");
});
