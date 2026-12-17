import { describe, expect, test } from "bun:test";
import type { Approach, FrameCandidate, Observation, VisionClient } from "./contract.ts";
import { createFakeVision } from "./fake-vision.ts";
import { FrameBuffer } from "./frame-buffer.ts";
import { pickByWords } from "./frame-picker.ts";
import { CONFIRM_INSTRUCTIONS, parseAnswer } from "./prompts.ts";
import { TABLE_INSTRUCTIONS } from "./scene-table.ts";
import { createSceneWatcher, groupEpisodes, spread } from "./watchers.ts";

/** Each value fills the plane with a different pattern, so every candidate counts as a change. */
function candidate(atMs: number, seed = atMs / 250): FrameCandidate {
  const data = new Uint8Array(160 * 90);
  for (let index = 0; index < data.length; index += 1) {
    const block = Math.floor((index % 160) / 20) + 8 * Math.floor(index / 160 / 15);
    data[index] = (block * 37 + seed * 91) % 251;
  }
  return {
    frame: {
      id: `f-${atMs}`,
      atMs,
      mime: "image/jpeg",
      bytes: new Uint8Array([1]),
      width: 640,
      height: 360,
    },
    luma: { width: 160, height: 90, data },
  };
}

function setup(approach: Approach, describer: VisionClient, examiner: VisionClient) {
  let now = 0;
  const watcher = createSceneWatcher({ approach, clock: { now: () => now }, describer, examiner });
  return {
    watcher,
    async play(fromMs: number, toMs: number) {
      for (let at = fromMs; at <= toMs; at += 250) {
        now = at;
        await watcher.offer(candidate(at));
      }
    },
    ask(text: string, askedAtMs = now) {
      return watcher.ask({ id: "q", text, askedAtMs });
    },
  };
}

describe("scene watcher", () => {
  test("a description is unknown until the model would have finished it", async () => {
    const describer = createFakeVision((_, call) => `Entry ${call + 1}.`, { latencyMs: 2_000 });
    const examiner = createFakeVision(() => "SEEN log-1\nBy the sink.");
    const run = setup("descriptions", describer, examiner);

    await run.play(0, 1_750);
    await run.ask("Where is it?");
    expect(examiner.requests[0]!.context).toContain("(no entries yet)");

    await run.play(2_000, 2_250);
    await run.ask("Where is it?");
    expect(examiner.requests[1]!.context).toContain("Entry 1.");
    run.watcher.close();
  });

  test("describes one batch at a time and waits out a slow reply", async () => {
    const describer = createFakeVision(() => "Something.", { latencyMs: 3_000 });
    const run = setup(
      "descriptions",
      describer,
      createFakeVision(() => ""),
    );
    await run.play(0, 9_000);

    // One at 0, 3, 6 and 9 seconds.
    expect(describer.requests).toHaveLength(4);
    run.watcher.close();
  });

  test("frames from a failed description are tried again", async () => {
    const describer = createFakeVision((_, call) =>
      call === 0
        ? { ok: false, reason: "http", message: "HTTP 500", model: "m", latencyMs: 100 }
        : "A pan.",
    );
    const run = setup(
      "descriptions",
      describer,
      createFakeVision(() => ""),
    );
    await run.play(0, 3_000);

    const failed = describer.requests[0]!.frames.map((frame) => frame.id);
    const retried = describer.requests[1]!.frames.map((frame) => frame.id);
    expect(retried).toEqual(expect.arrayContaining(failed));
    run.watcher.close();
  });

  test("a long failure does not hold frames the buffer has dropped", async () => {
    let now = 0;
    const describer = createFakeVision(() => ({
      ok: false,
      reason: "network",
      message: "Request failed",
      model: "m",
      latencyMs: 100,
    }));
    const buffer = new FrameBuffer({ keyMs: 5_000, denseMs: 1_000 });
    const watcher = createSceneWatcher({
      approach: "descriptions",
      clock: { now: () => now },
      describer,
      examiner: describer,
      buffer,
      describeFrames: 1_000,
    });
    for (now = 0; now <= 30_000; now += 250) await watcher.offer(candidate(now));

    const retried = describer.requests.at(-1)!.frames;
    expect(retried[0]!.atMs).toBeGreaterThanOrEqual(20_000);
    watcher.close();
  });

  test("a change seen just before the camera stalls is still kept", async () => {
    const run = setup(
      "descriptions",
      createFakeVision(() => "A pan."),
      createFakeVision(() => ""),
    );
    await run.play(0, 500);
    await run.play(30_000, 30_000);
    expect(run.watcher.buffer.between(1, 29_999)).not.toHaveLength(0);
    run.watcher.close();
  });

  test("re-examination shows the matching moment and the present, in time order", async () => {
    const describer = createFakeVision((request) =>
      request.frames.some((frame) => frame.atMs === 0)
        ? "You put the blue lid in the sink."
        : "You stir the pan.",
    );
    const examiner = createFakeVision(() => "SEEN f-0\nIt's in the sink.");
    const run = setup("reexamine", describer, examiner);
    await run.play(0, 60_000);
    const answer = await run.ask("Where did I put the lid?");

    const times = examiner.requests[0]!.frames.map((frame) => frame.atMs);
    expect(times).toContain(0);
    expect(times.at(-1)).toBe(60_000);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(times.length).toBeLessThanOrEqual(8);
    expect(answer).toMatchObject({ outcome: "answered", frameIds: ["f-0"] });
    run.watcher.close();
  });

  test("a sighting the images do not show is withdrawn, and the check never sees the log", async () => {
    const describer = createFakeVision(() => "A whisk is in the sink.");
    const examiner = createFakeVision((request) =>
      request.instructions === CONFIRM_INSTRUCTIONS
        ? "NO, whisk, only spoons are visible."
        : "SEEN f-0\nIt's in the sink.",
    );
    const run = setup("reexamine", describer, examiner);
    await run.play(0, 10_000);
    const answer = await run.ask("Did you see the whisk?");

    const check = examiner.requests[1]!;
    expect(check.frames.map((frame) => frame.id)).toEqual(["f-0"]);
    expect(check.context).toBe("Question: Did you see the whisk?");
    expect(answer).toMatchObject({ outcome: "not-seen", frameIds: [] });
    // Both looks take 900 ms, and nothing may be said before the second one is back.
    expect(answer.firstTextMs).toBeGreaterThanOrEqual(1_800);
    expect(answer.text).not.toContain("sink");
    run.watcher.close();
  });

  test("closing during the check gives no answer", async () => {
    const run = setup(
      "reexamine",
      createFakeVision(() => "A whisk is in the sink."),
      createFakeVision((request) => {
        if (request.instructions !== CONFIRM_INSTRUCTIONS) return "SEEN f-0\nIt's in the sink.";
        run.watcher.close();
        return { ok: false, reason: "aborted", message: "Aborted", model: "m", latencyMs: 1 };
      }),
    );
    await run.play(0, 3_000);
    expect((await run.ask("Where is the whisk?")).outcome).toBe("failed");
  });

  test.each(["YES, whisk, wires visible.", "UNCLEAR, whisk, blurred.", "Not in the agreed form"])(
    "a sighting stands when the check says: %s",
    async (reply) => {
      const examiner = createFakeVision((request) =>
        request.instructions === CONFIRM_INSTRUCTIONS ? reply : "SEEN f-0\nIt's in the sink.",
      );
      const run = setup(
        "reexamine",
        createFakeVision(() => "A whisk."),
        examiner,
      );
      await run.play(0, 3_000);
      expect(await run.ask("Where is the whisk?")).toMatchObject({
        outcome: "answered",
        text: "It's in the sink.",
      });
      run.watcher.close();
    },
  );

  test("only a claimed sighting is checked", async () => {
    const examiner = createFakeVision(() => "NOT_SEEN\nI haven't seen one.");
    const run = setup(
      "reexamine",
      createFakeVision(() => "A pan."),
      examiner,
    );
    await run.play(0, 3_000);
    expect((await run.ask("Where is the whisk?")).outcome).toBe("not-seen");
    expect(examiner.requests).toHaveLength(1);
    run.watcher.close();
  });

  test("re-examination looks at what happened after the last mention", async () => {
    const describer = createFakeVision((request) =>
      request.frames.some((frame) => frame.atMs <= 20_000) ? "You rinse the jar." : "You walk.",
    );
    const examiner = createFakeVision(() => "UNSURE\nI lost track of it.");
    const run = setup("reexamine", describer, examiner);
    await run.play(0, 40_000);
    await run.ask("Where did the jar end up?");

    const after = examiner.requests[0]!.frames.filter((frame) => frame.atMs > 22_000);
    expect(after.length).toBeGreaterThanOrEqual(4);
    run.watcher.close();
  });

  test("a citation that was never shown is dropped, and a log entry stands for its frames", async () => {
    const examiner = createFakeVision(() => "SEEN f-99999, log-1\nOn the counter.");
    const run = setup(
      "descriptions",
      createFakeVision(() => "A jar."),
      examiner,
    );
    await run.play(0, 3_000);
    expect((await run.ask("Where is the jar?")).frameIds).toEqual(["f-0"]);
    run.watcher.close();
  });

  test("a reply outside the agreed form fails instead of being taken as an answer", async () => {
    const examiner = createFakeVision(() => "It is probably by the stove.");
    const run = setup(
      "latest-frame",
      createFakeVision(() => ""),
      examiner,
    );
    await run.play(0, 0);
    expect((await run.ask("Where is it?")).outcome).toBe("failed");
    run.watcher.close();
  });

  test("closing stops requests in flight and drops every frame", async () => {
    let seen: AbortSignal | undefined;
    const examiner: VisionClient = {
      model: "slow",
      look: ({ signal }) =>
        new Promise((resolve) => {
          seen = signal;
          signal!.addEventListener("abort", () =>
            resolve({
              ok: false,
              reason: "aborted",
              message: "Aborted",
              model: "slow",
              latencyMs: 1,
            }),
          );
        }),
    };
    const run = setup(
      "latest-frame",
      createFakeVision(() => ""),
      examiner,
    );
    await run.play(0, 0);
    const pending = run.ask("Where is it?");
    run.watcher.close();
    expect((await pending).outcome).toBe("failed");
    expect(seen?.aborted).toBe(true);
    expect(run.watcher.buffer.stats().bytes).toBe(0);
  });
});

describe("answer form", () => {
  test("reads the outcome, citations and spoken text", () => {
    expect(parseAnswer("SEEN f-1250, log-3\nBy the stove, on the left.")).toEqual({
      outcome: "answered",
      text: "By the stove, on the left.",
      cited: ["f-1250", "log-3"],
    });
    expect(parseAnswer("NOT_SEEN\nI haven't seen any.")?.outcome).toBe("not-seen");
  });

  test("rejects a reply with no outcome or no answer", () => {
    expect(parseAnswer("By the stove.")).toBeUndefined();
    expect(parseAnswer("SEEN f-1\n")).toBeUndefined();
  });
});

test("the word picker prefers rare shared words, then later mentions", () => {
  const observations = [
    "You open a cupboard.",
    "You put the jar on the counter.",
    "You stir the pan on the counter.",
    "You move the jar to the shelf.",
  ].map((text, index): Observation => ({
    id: `log-${index + 1}`,
    fromMs: index * 1_000,
    toMs: index * 1_000,
    frameIds: [],
    text,
    requestedAtMs: 0,
    availableAtMs: 0,
    model: "m",
  }));
  const request = { observations, count: 2 };

  expect(pickByWords({ ...request, question: "Where are my jars?" })).toEqual(["log-4", "log-2"]);
  expect(pickByWords({ ...request, question: "Where is the cat?" })).toEqual([]);
});

test("neighbouring picks form one episode, best first", () => {
  const entries = ["a", "b", "c", "d", "e"].map((id) => ({ id }) as Observation);
  const ids = groupEpisodes(entries, ["e", "b", "a"]).map((episode) =>
    episode.map((entry) => entry.id),
  );
  expect(ids).toEqual([["e"], ["a", "b"]]);
});

test("spread keeps the first and last", () => {
  expect(spread([1, 2, 3, 4, 5], 3)).toEqual([1, 3, 5]);
  expect(spread([1, 2], 3)).toEqual([1, 2]);
  expect(spread([1, 2, 3], 1)).toEqual([3]);
  expect(spread([1, 2, 3], 0)).toEqual([]);
});

const seen = () => createFakeVision(() => "SEEN f-000\nIn the drawer.");

/** Answers the table passes in turn and describes everything else plainly. */
function reader(passes: readonly string[], latencyMs = 500) {
  let pass = 0;
  return createFakeVision(
    ({ instructions }) =>
      instructions === TABLE_INSTRUCTIONS ? (passes[pass++] ?? "NONE") : "A kitchen.",
    { latencyMs },
  );
}
const passesOf = (vision: ReturnType<typeof reader>) =>
  vision.requests.filter((request) => request.instructions === TABLE_INSTRUCTIONS);

describe("scene table", () => {
  test("a fact is unknown until its pass would have finished", async () => {
    const describer = reader(["whisk | hand | counter | SURE | f-0"], 2_000);
    const examiner = seen();
    const run = setup("scene-table", describer, examiner);

    await run.play(0, 1_750);
    await run.ask("Where is the whisk?");
    expect(examiner.requests[0]!.context).toContain("What hands moved:\n(nothing yet)");

    await run.play(2_000, 2_000);
    await run.ask("Where is the whisk?");
    const asked = examiner.requests.filter(({ context }) => context.includes("What hands moved"));
    expect(asked[1]!.context).toContain("whisk: 0:00 hand -> counter [f-0]");
    run.watcher.close();
  });

  test("shows the frames of the thing asked about, before and after it moved", async () => {
    const describer = reader([
      "whisk | hand | counter | SURE | f-0",
      "the Whisk | counter | drawer | SURE | f-2250",
    ]);
    const examiner = seen();
    const run = setup("scene-table", describer, examiner);

    await run.play(0, 30_000);
    await run.ask("Where is the whisk?");
    const { context, frames } = examiner.requests[0]!;
    expect(context).toContain("whisk: 0:00 hand -> counter [f-0]; 0:02 counter -> drawer [f-2250]");
    expect(frames.map((frame) => frame.id)).toEqual(expect.arrayContaining(["f-0", "f-2250"]));
    run.watcher.close();
  });

  test("forgets a fact with the frame that showed it", async () => {
    let now = 0;
    const describer = reader(["whisk | hand | counter | SURE | f-0"]);
    const examiner = seen();
    const watcher = createSceneWatcher({
      approach: "scene-table",
      clock: { now: () => now },
      describer,
      examiner,
      buffer: new FrameBuffer({ keyMs: 5_000, denseMs: 1_000 }),
    });
    for (now = 0; now <= 8_000; now += 250) await watcher.offer(candidate(now));
    now = 8_000;
    await watcher.ask({ id: "q", text: "Where is the whisk?", askedAtMs: now });

    expect(examiner.requests[0]!.context).toContain("What hands moved:\n(nothing yet)");
    watcher.close();
  });

  test("keeps no line without a shown frame, and tries a failed pass again", async () => {
    const messages: string[] = [];
    let now = 0;
    let pass = 0;
    const describer = createFakeVision(({ instructions }) => {
      if (instructions !== TABLE_INSTRUCTIONS) return "A kitchen.";
      pass += 1;
      if (pass === 1)
        return { ok: false, reason: "http", message: "HTTP 500", model: "m", latencyMs: 100 };
      return "whisk | hand | counter | SURE | f-99999\nThe whisk moved.";
    });
    const examiner = seen();
    const watcher = createSceneWatcher({
      approach: "scene-table",
      clock: { now: () => now },
      describer,
      examiner,
      onError: (message) => messages.push(message),
    });
    for (now = 0; now <= 6_000; now += 250) await watcher.offer(candidate(now));

    const [failed, retried] = passesOf(describer);
    expect(retried!.frames.map((frame) => frame.id)).toContain(failed!.frames[0]!.id);
    expect(messages).toEqual([
      "Scene table failed: http",
      "Scene table: 2 lines not in the agreed form",
    ]);
    await watcher.ask({ id: "q", text: "Where is the whisk?", askedAtMs: now });
    expect(examiner.requests[0]!.context).toContain("What hands moved:\n(nothing yet)");
    watcher.close();
  });
});
