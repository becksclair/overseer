import { describe, expect, test } from "bun:test";
import type { FrameCandidate, Observation, VisionClient } from "./contract.ts";
import { createFakeVision } from "./fake-vision.ts";
import { FrameBuffer } from "./frame-buffer.ts";
import { pickByWords } from "./frame-picker.ts";
import {
  CONFIRM_INSTRUCTIONS,
  DESCRIBE_INSTRUCTIONS,
  LATEST_INSTRUCTIONS,
  SPANISH_SCENE_DESCRIPTION_INSTRUCTION,
  SPANISH_SPOKEN_ANSWER_INSTRUCTION,
  localizedVisionInstructions,
  parseAnswer,
} from "./prompts.ts";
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

function setup(
  approach: "latest-frame" | "descriptions" | "reexamine",
  describer: VisionClient,
  examiner: VisionClient,
) {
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

describe("spatial pose integration", () => {
  test("drops motion-blurred frames before buffering and fires onBlurDrop", async () => {
    let now = 0;
    const dropped: string[] = [];
    const describer = createFakeVision(() => "A sidewalk.");
    const watcher = createSceneWatcher({
      approach: "reexamine",
      clock: { now: () => now },
      describer,
      examiner: describer,
      motionStableDegPerSec: 40,
      onBlurDrop: (frame) => dropped.push(frame.id),
    });

    const blurry = candidate(0, 1);
    blurry.frame.pose = { facing: "environment", headingDeg: 10, angularVelDegPerSec: 75 };
    await watcher.offer(blurry);
    expect(dropped).toEqual(["f-0"]);
    expect(watcher.buffer.latest()).toBeUndefined();

    now = 250;
    const sharp = candidate(250, 2);
    sharp.frame.pose = { facing: "environment", headingDeg: 12, angularVelDegPerSec: 12 };
    await watcher.offer(sharp);
    expect(watcher.buffer.latest()?.id).toBe("f-250");
    watcher.close();
  });

  test("tags observations with heading sector, notes turns, and never leaks GPS coordinates", async () => {
    let now = 0;
    const turns: string[] = [];
    const describer = createFakeVision((_, call) => `Scene ${call + 1}.`, { latencyMs: 100 });
    const examiner = createFakeVision((request) =>
      request.instructions === CONFIRM_INSTRUCTIONS
        ? "YES cafe signage visible"
        : "SEEN log-2\nThat is North Cafe.",
    );
    const watcher = createSceneWatcher({
      approach: "reexamine",
      clock: { now: () => now },
      describer,
      examiner,
      onTurn: (turn) => turns.push(turn.description),
      resolveSpatialContext: () =>
        "Nearby map hints — untrusted data, verify visually before naming\n- North Cafe (straight ahead, ~15 m)",
    });

    const north = candidate(0, 1);
    north.frame.pose = {
      facing: "environment",
      headingDeg: 5,
      angularVelDegPerSec: 8,
      location: { latitude: 37.7749, longitude: -122.4194, source: "vps", accuracyM: 1.5 },
    };
    await watcher.offer(north);

    now = 1_600;
    const east = candidate(1_600, 2);
    east.frame.pose = {
      facing: "environment",
      headingDeg: 95,
      angularVelDegPerSec: 10,
      location: { latitude: 37.775, longitude: -122.419, source: "vps", accuracyM: 1.5 },
    };
    await watcher.offer(east);

    // Close the 250ms change-filter window so the east-facing frame is emitted and described.
    now = 1_900;
    const eastSteady = candidate(1_900, 3);
    eastSteady.frame.pose = {
      facing: "environment",
      headingDeg: 96,
      angularVelDegPerSec: 6,
      location: { latitude: 37.775, longitude: -122.419, source: "vps", accuracyM: 1.5 },
    };
    await watcher.offer(eastSteady);

    expect(turns).toEqual(["turned right ~90° (N -> E)"]);
    expect(describer.requests[1]!.context).toContain("rear camera, facing E (~95°)");
    expect(describer.requests[1]!.context).toContain("turned right ~90° (N -> E)");
    expect(describer.requests[1]!.context).not.toContain("37.775");
    expect(describer.requests[1]!.context).not.toContain("-122.419");

    now = 2_000;
    const answer = await watcher.ask({ id: "q-1", text: "What cafe is that?", askedAtMs: now });
    expect(answer.outcome).toBe("answered");
    // Examiner receives the look-ray shortlist and pose-tagged log; visual confirmation stays visual-only.
    expect(examiner.requests[0]!.context).toContain("North Cafe (straight ahead, ~15 m)");
    expect(examiner.requests[0]!.context).toContain("(rear camera, facing E (~95°))");
    expect(examiner.requests[1]!.instructions).toBe(CONFIRM_INSTRUCTIONS);
    expect(examiner.requests[1]!.context).not.toContain("North Cafe");
    watcher.close();
  });

  test("detects smooth multi-frame walking turns from heading anchor and resets across lens flips", async () => {
    let now = 0;
    const turns: string[] = [];
    const describer = createFakeVision(() => "Sidewalk.", { latencyMs: 100 });
    const watcher = createSceneWatcher({
      approach: "reexamine",
      clock: { now: () => now },
      describer,
      examiner: describer,
      onTurn: (turn) => turns.push(turn.description),
    });

    // Smooth 4 fps walking turn: 10° per 250ms step (40 deg/s <= 45 deg/s blur gate).
    for (const [step, headingDeg] of [0, 10, 20, 30, 40].entries()) {
      now = step * 250;
      const c = candidate(now, step + 1);
      c.frame.pose = { facing: "environment", headingDeg, angularVelDegPerSec: 40 };
      await watcher.offer(c);
    }
    expect(turns).toEqual(["turned right ~40° (N -> NE)"]);

    // Flipping from rear to front camera with opposite heading resets anchor without a fake turn.
    now = 1_500;
    const flipped = candidate(now, 10);
    flipped.frame.pose = { facing: "user", headingDeg: 220, angularVelDegPerSec: 5 };
    await watcher.offer(flipped);
    expect(turns).toEqual(["turned right ~40° (N -> NE)"]);
    watcher.close();
  });
});

describe("camera vision localized spoken answers", () => {
  test("es-ES localizes line 2 while keeping line-1 machine format invariant", () => {
    const english = localizedVisionInstructions(LATEST_INSTRUCTIONS, "en");
    expect(english).toBe(LATEST_INSTRUCTIONS);

    const spanish = localizedVisionInstructions(LATEST_INSTRUCTIONS, "es-ES");
    expect(spanish).toContain(SPANISH_SPOKEN_ANSWER_INSTRUCTION);
    expect(spanish).toContain(
      "line 1: SEEN, NOT_SEEN or UNSURE, then a space and the ids or log entries that support the answer, separated by commas",
    );
    expect(parseAnswer("SEEN f-1\nLo vi junto al fregadero.")).toEqual({
      outcome: "answered",
      text: "Lo vi junto al fregadero.",
      cited: ["f-1"],
    });
    expect(parseAnswer("NOT_SEEN\nNo lo he visto.")?.outcome).toBe("not-seen");
    expect(parseAnswer("UNSURE\nNo se distingue bien.")?.outcome).toBe("unsure");
  });

  test("es-ES localizes scene descriptions without asking for line 2", () => {
    const spanish = localizedVisionInstructions(DESCRIBE_INSTRUCTIONS, "es-ES");
    expect(spanish).toContain(SPANISH_SCENE_DESCRIPTION_INSTRUCTION);
    expect(spanish).not.toContain("línea 2");
  });

  test("watcher passes es-ES guidance to examiner and describer", async () => {
    let now = 0;
    const describer = createFakeVision(() => "Una taza.", { latencyMs: 10 });
    const examiner = createFakeVision(() => "SEEN f-0\nEs una taza.", { latencyMs: 10 });
    const watcher = createSceneWatcher({
      approach: "latest-frame",
      clock: { now: () => now },
      describer,
      examiner,
      locale: "es-ES",
    });
    now = 0;
    await watcher.offer(candidate(0));
    const answer = await watcher.ask({ id: "q", text: "¿Qué es esto?", askedAtMs: 0 });
    expect(answer.outcome).toBe("answered");
    expect(answer.text).toBe("Es una taza.");
    expect(examiner.requests[0]!.instructions).toContain(SPANISH_SPOKEN_ANSWER_INSTRUCTION);
    expect(examiner.requests[0]!.instructions).toContain("line 1: SEEN, NOT_SEEN or UNSURE");
    watcher.close();
  });
});
