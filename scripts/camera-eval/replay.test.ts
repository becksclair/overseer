import { expect, test } from "bun:test";
import { NO_USAGE } from "../../packages/camera-vision/src/index.ts";
import type {
  Answer,
  AskedQuestion,
  FrameCandidate,
  SceneClock,
  SceneWatcher,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";
import { createSceneClock, replay } from "./replay.ts";

function candidate(id: string, atMs: number): FrameCandidate {
  return {
    frame: {
      id,
      atMs,
      mime: "image/jpeg",
      bytes: new Uint8Array([0xff, 0xd8]),
      width: 2,
      height: 2,
    },
    luma: { width: 2, height: 2, data: new Uint8Array(4) },
  };
}

function question(id: string, askedAtMs: number): AskedQuestion {
  return { id, text: `Question ${id}?`, askedAtMs };
}

function answerFor(
  q: AskedQuestion,
  frameIds: readonly string[],
  overrides: Partial<Answer> = {},
): Answer {
  return {
    questionId: q.id,
    approach: "latest-frame",
    askedAtMs: q.askedAtMs,
    outcome: "answered",
    text: "An answer",
    frameIds,
    latencyMs: 10,
    usage: NO_USAGE,
    ...overrides,
  };
}

test("replay offers frames in order, asks at scheduled scene times, and asks equal-time questions after the frame", async () => {
  const clock = createSceneClock(-1);
  const events: string[] = [];
  let newest = "";

  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer(value) {
      newest = value.frame.id;
      events.push(`offer ${value.frame.id} @${clock.now()}`);
    },
    async ask(q) {
      events.push(`ask ${q.id} @${clock.now()}`);
      return answerFor(q, newest ? [newest] : []);
    },
    usage: () => NO_USAGE,
    close: () => {
      events.push("close");
    },
  };

  const result = await replay({
    candidates: [candidate("f-000000", 0), candidate("f-000250", 250), candidate("f-000500", 500)],
    questions: [
      question("after", 2000),
      question("mid", 300),
      question("equal", 500),
      question("zero", 0),
    ],
    makeWatcher: () => watcher,
    clock,
  });

  expect(events).toEqual([
    "offer f-000000 @0",
    "ask zero @0",
    "offer f-000250 @250",
    "ask mid @300",
    "offer f-000500 @500",
    "ask equal @500",
    "ask after @2000",
    "close",
  ]);
  expect(result.framesOffered).toBe(3);
  expect(result.answers.map((answer) => answer.questionId)).toEqual([
    "after",
    "mid",
    "equal",
    "zero",
  ]);
});

test("each answer finishes before later frames are offered or another question is asked", async () => {
  const clock = createSceneClock();
  const events: string[] = [];
  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer(value) {
      events.push(value.frame.id);
    },
    async ask(q) {
      events.push(`ask ${q.id}`);
      await Bun.sleep(1);
      events.push(`answer ${q.id}`);
      return answerFor(q, ["f-000000"]);
    },
    usage: () => NO_USAGE,
    close: () => {},
  };

  await replay({
    candidates: [candidate("f-000000", 0), candidate("f-000200", 200)],
    questions: [question("first", 100), question("second", 100)],
    makeWatcher: () => watcher,
    clock,
  });
  expect(events).toEqual([
    "f-000000",
    "ask first",
    "answer first",
    "ask second",
    "answer second",
    "f-000200",
  ]);
});

test("replay rejects an answer citing a frame offered later than askedAtMs", async () => {
  let closed = false;
  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer() {},
    async ask(q) {
      return answerFor(q, ["f-000000", "f-000200", "f-999999"]);
    },
    usage: () => NO_USAGE,
    close: () => {
      closed = true;
    },
  };

  await expect(
    replay({
      candidates: [candidate("f-000000", 0), candidate("f-000200", 200)],
      questions: [question("early", 100)],
      makeWatcher: () => watcher,
      clock: createSceneClock(),
    }),
  ).rejects.toThrow(/f-000200.*f-999999/u);
  expect(closed).toBe(true);
});

test("a rejected ask becomes a failed answer instead of losing the run", async () => {
  let closed = false;
  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer() {},
    async ask(q) {
      if (q.id === "broken") throw new Error("model unavailable");
      return answerFor(q, ["f-000000"]);
    },
    usage: () => ({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 2, costUsd: 0.01 }),
    close: () => {
      closed = true;
    },
  };

  const result = await replay({
    candidates: [candidate("f-000000", 0)],
    questions: [question("broken", 0), question("fine", 0)],
    makeWatcher: () => watcher,
    clock: createSceneClock(),
  });

  expect(result.answers[0]).toMatchObject({
    questionId: "broken",
    outcome: "failed",
    text: "model unavailable",
    frameIds: [],
    latencyMs: 0,
  });
  expect(result.answers[1]?.outcome).toBe("answered");
  expect(result.backgroundUsage.costUsd).toBe(0.01);
  expect(closed).toBe(true);
});

test("replay closes the watcher when offer fails", async () => {
  let closed = false;
  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer() {
      throw new Error("offer failed");
    },
    async ask(q) {
      return answerFor(q, []);
    },
    usage: () => NO_USAGE,
    close: () => {
      closed = true;
    },
  };

  await expect(
    replay({
      candidates: [candidate("f-000000", 0)],
      questions: [question("q", 0)],
      makeWatcher: () => watcher,
      clock: createSceneClock(),
    }),
  ).rejects.toThrow("offer failed");
  expect(closed).toBe(true);
});

test("the clock handed to the watcher is the same settable clock", () => {
  const clock = createSceneClock(5);
  expect(clock.now()).toBe(5);
  clock.set(123);
  expect(clock.now()).toBe(123);
  const seen: number[] = [];
  const watcher: SceneWatcher = {
    approach: "latest-frame",
    async offer() {
      seen.push(clock.now());
    },
    async ask(q) {
      return answerFor(q, []);
    },
    usage: (): VisionUsage => NO_USAGE,
    close: () => {},
  };
  const capturedClock = (watcherClock: SceneClock) => {
    expect(watcherClock).toBe(clock);
    return watcher;
  };
  return replay({
    candidates: [candidate("f-000000", 0)],
    questions: [],
    makeWatcher: capturedClock,
    clock,
  }).then(() => {
    expect(seen).toEqual([0]);
  });
});
