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
  expect(stopped?.message).toContain("You can still type.");
  expect(voiceRefusal({ code: "HTTP_429" })?.message).toBe(
    "Voice rate limit reached. Try again later.",
  );
  expect(voiceRefusal({ code: "HTTP_500" })).toBeUndefined();
});

const refusalOf = (status: number, language?: "es-ES") =>
  voiceRefusal({ code: `HTTP_${status}` }, language)?.message;

test("says in the owner's language why no voice can start", () => {
  expect([402, 412, 424].map((status) => refusalOf(status))).toEqual([
    expect.stringContaining("out of credits"),
    expect.stringContaining("refuses the API key"),
    expect.stringContaining("OpenAI is not answering"),
  ]);
  expect([402, 412, 424].map((status) => refusalOf(status, "es-ES"))).toEqual([
    expect.stringContaining("sin saldo"),
    expect.stringContaining("rechaza la clave"),
    expect.stringContaining("OpenAI no responde"),
  ]);
});

test("an outage does not end a call whose replacement can be tried again", async () => {
  const call = new AndroidVoiceLifecycle(() => {});
  const failure = Object.assign(new Error("unavailable"), { code: "HTTP_424" });
  const stopped: Error[] = [];
  const replaced = call.signalReplacement(
    0,
    () => Promise.reject(failure),
    (reason) => stopped.push(reason),
    () => true,
  );
  await expect(replaced).rejects.toBe(failure);
  expect(stopped).toEqual([]);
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
