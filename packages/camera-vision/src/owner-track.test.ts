import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createOwnerTracker,
  type OwnerFrame,
  type OwnerTrackObservation,
  type OwnerEvidence,
} from "./owner-track.ts";

ownClock();

const box = (x: number, w = 0.16) => ({ xMin: x - w / 2, xMax: x + w / 2, yMin: 0.2, yMax: 0.65 });
function fixture(send?: (hint: OwnerEvidence) => Promise<boolean>) {
  let time = 0;
  let sequence = 0;
  const shown: OwnerTrackObservation[] = [];
  const posts: OwnerEvidence[] = [];
  const tracker = createOwnerTracker({
    now: () => time,
    show: (o) => shown.push(o),
    send: async (hint) => {
      posts.push(hint);
      return send ? send(hint) : true;
    },
  });
  function frame(
    boxes: OwnerFrame["boxes"],
    age = 0,
    generation = 1,
    head?: OwnerFrame["head"],
    covered = false,
    mark?: OwnerFrame["mark"],
  ) {
    time += 60;
    const sample = {
      sequence: ++sequence,
      generation,
      atMs: time,
      capturedAtMs: time - age,
      boxes,
      ...(head === undefined ? {} : { head }),
      ...(covered ? { covered } : {}),
      ...(mark ? { mark } : {}),
    };
    tracker.locate(sample);
    return sample;
  }
  return { tracker, frame, shown, posts };
}

test("a larger crossing distractor never acquires the mark, including detection reordering", async () => {
  for (const direction of [-1, 1]) {
    const { tracker, frame, shown, posts } = fixture();
    const positions = (n: number) => [box(0.5 + direction * n), box(0.5 - direction * n, 0.23)];
    expect(tracker.readyForTracking(frame(positions(0.31)))).toBeFalse();
    await tracker.verified(frame(positions(0.31)), 0);
    const original = shown.at(-1)!.trackId;
    for (let n = 28; n >= -31; n -= 3) {
      const boxes = positions(n / 100);
      const owner = boxes[0]!;
      if (n % 2) boxes.reverse();
      const f = frame(boxes);
      await tracker.track(f);
      if ((2 * n) / 100 > (0.16 + 0.23) / 2) expect(shown.at(-1)?.box).toBe(owner);
      else expect(shown.at(-1)?.box).toBeUndefined();
    }
    expect(posts.map((p) => p.kind ?? "match")).toEqual(["match", "lost"]);
    const clear = frame(positions(-0.31));
    await tracker.verified(clear, 0);
    expect(shown.at(-1)?.trackId).not.toBe(original);
    expect(shown.at(-1)?.box).toBe(clear.boxes[0]);
    tracker.stop();
    expect(shown.at(-1)?.state).toBe("lost");
  }
});

test("inference can follow reordered geometry, never through an occlusion, stale frame or new generation", async () => {
  for (const reason of ["empty", "old", "switch", "tie", "collision", "jump", "stop", "revoked"]) {
    const { tracker, frame, shown } = fixture();
    frame([box(0.2), box(0.7)]);
    const start = frame([box(0.2), box(0.7)]);
    tracker.beginVerification(start);
    const next = frame([box(0.72), box(0.23)]);
    await tracker.verified(start, 0);
    expect(shown.at(-1)?.box).toBe(next.boxes[1]);
    tracker.beginVerification(next);
    if (reason === "empty") frame([]);
    if (reason === "old") frame(next.boxes, 251);
    if (reason === "switch") frame(next.boxes, 0, 2);
    if (reason === "tie") await tracker.verified(next, undefined);
    if (reason === "collision") frame([box(0.25), box(0.29)]);
    if (reason === "jump") frame([box(0.7), box(0.46)]);
    if (reason === "stop") tracker.stop();
    if (reason === "revoked") tracker.invalidate();
    const after = frame(next.boxes, 0, reason === "switch" ? 2 : 1);
    await tracker.verified(next, 1);
    await tracker.track(after);
    expect(shown.at(-1)?.box, reason).toBeUndefined();
    tracker.stop();
  }
});

test("loss overtakes a pending match, late delivery cannot suppress reacquisition", async () => {
  const deferred = Promise.withResolvers<boolean>();
  let first = true;
  const { tracker, frame, posts, shown } = fixture(async () => {
    if (first) {
      first = false;
      return deferred.promise;
    }
    return true;
  });
  const pending = tracker.verified(frame([box(0.5)]), 0);
  frame([]);
  frame([]);
  expect(posts[1]).toEqual({ kind: "lost", faceCount: 0, atMs: 120 });
  expect(shown.at(-1)?.box).toBeUndefined();
  await tracker.verified(frame([box(0.48)]), 0);
  deferred.resolve(true);
  expect(await pending).toBeNull();
  expect(posts.length).toBe(3);
  tracker.stop();
});

test("a frozen stream expires from capture even without another callback", async () => {
  const { tracker, frame, shown, posts } = fixture();
  await tracker.verified(frame([box(0.3)], 220), 0);
  expect(shown[0]?.box).toBeDefined();
  await Bun.sleep(60);
  expect(shown.at(-1)?.state).toBe("lost");
  expect(posts.at(-1)?.kind).toBe("lost");
  tracker.stop();
});

test("a gap can hide a complete crossing even when both endpoint boxes line up", async () => {
  for (const direction of [1, -1]) {
    let now = 0;
    let visible = false;
    const tracker = createOwnerTracker({
      now: () => now,
      show: (o) => {
        visible = !!o.box;
      },
      send: async () => true,
    });
    for (const time of [0, 66, 264, 330]) {
      now = time;
      const offset = direction * (time - 165) * 0.0009;
      const f = {
        generation: 1,
        sequence: time + 1,
        atMs: time,
        capturedAtMs: time,
        boxes: [box(0.5 + offset), box(0.5 - offset)],
      };
      if (time === 0) tracker.locate({ ...f, sequence: 0, capturedAtMs: time - 66 });
      tracker.locate(f);
      if (time === 0) await tracker.verified(f, 0);
      else await tracker.track(f);
      expect(visible).toBe(time < 264);
    }
    tracker.stop();
  }
});

test("stable non-matches are bounded while a scene change gets immediate verification", async () => {
  const { frame, tracker } = fixture();
  const first = frame([box(0.25), box(0.75)]);
  tracker.beginVerification(first);
  await tracker.verified(first, undefined);
  expect(tracker.needsVerification(frame([box(0.75), box(0.25)]))).toBeFalse();
  expect(tracker.needsVerification(frame([box(0.5)]))).toBeTrue();
  tracker.stop();
});

test("an undelivered loss bypasses match cooldown even without another camera frame", async () => {
  let attempts = 0;
  const { frame, tracker } = fixture(async (h) => h.kind !== "lost" || ++attempts > 1);
  await tracker.verified(frame([box(0.4)]), 0);
  frame([]);
  await Bun.sleep(1100);
  tracker.stop();
  expect(attempts).toBe(2);
});

test("an over-budget verification is discarded without retrying on every localization", async () => {
  for (const candidate of [undefined, 0]) {
    const { tracker, frame, shown } = fixture();
    const boxes = Array.from({ length: 6 }, (_, i) => box(0.1 + 0.15 * i, 0.12));
    const first = frame(boxes);
    tracker.beginVerification(first);
    for (let i = 0; i < 5; i++) frame(boxes);
    await tracker.verified(first, candidate);
    expect(shown).toHaveLength(0);
    expect(tracker.needsVerification(frame(boxes))).toBeFalse();
    for (let i = 0; i < 8; i++) frame(boxes);
    expect(tracker.needsVerification(frame(boxes))).toBeTrue();
    tracker.stop();
  }
});

test("jitter around two 15 Hz periods preserves a separated group", async () => {
  let now = 0;
  let visible = false;
  const tracker = createOwnerTracker({
    now: () => now,
    send: async () => true,
    show: (o) => {
      visible = !!o.box;
    },
  });
  for (const time of [0, 70, 218, 285, 420]) {
    now = time;
    const frame = {
      generation: 1,
      sequence: time + 1,
      atMs: time,
      capturedAtMs: time,
      boxes: [box(0.2), box(0.5), box(0.8)],
    };
    if (!time) tracker.locate({ ...frame, sequence: 0, capturedAtMs: time - 66 });
    tracker.locate(frame);
    if (!time) await tracker.verified(frame, 1);
    else await tracker.track(frame);
    expect(visible).toBeTrue();
  }
  tracker.stop();
});

test("plausible crossing motion breaks a match even inside the group jitter allowance", async () => {
  for (const gap of [100, 130, 150, 164]) {
    for (const direction of [-1, 1]) {
      let now = 0;
      let marked = false;
      const tracker = createOwnerTracker({
        now: () => now,
        show: (o) => {
          marked = !!o.box;
        },
        send: async () => true,
      });
      for (const t of [0, 30, 30 + gap]) {
        now = t;
        const x = (direction * (t - 30 - gap / 2) * 0.17) / gap;
        const frame = {
          generation: 1,
          sequence: t + 1,
          capturedAtMs: t,
          atMs: t,
          boxes: [box(0.5 + x), box(0.5 - x)],
        };
        if (t === 0) tracker.locate({ ...frame, sequence: 0, capturedAtMs: t - 30 });
        if (t === 30) frame.boxes.reverse();
        tracker.locate(frame);
        if (t === 0) await tracker.verified(frame, 0);
        else await tracker.track(frame);
        expect(marked).toBe(t <= 30);
      }
      tracker.stop();
    }
  }
});

test("first-frame and fast-entry swaps cannot inherit an in-flight match", async () => {
  for (const gap of [50, 67, 100, 130, 134, 150, 166])
    for (const prior of [true, false]) {
      let now = 0;
      let visible = false;
      const tracker = createOwnerTracker({
        now: () => now,
        show: (o) => (visible = !!o.box),
        send: async () => true,
      });
      function observe(t: number) {
        now = t;
        const dx = ((t - 67 - gap / 2) * 0.13) / gap;
        const f = {
          generation: 1,
          sequence: t + 1,
          capturedAtMs: t,
          atMs: t,
          boxes: [box(0.5 + dx, 0.12), box(0.5 - dx, 0.12)],
        };
        tracker.locate(f);
        return f;
      }
      if (prior) observe(0);
      const before = observe(67);
      tracker.beginVerification(before);
      const after = observe(67 + gap);
      now = 257;
      await tracker.verified(before, 0);
      expect(visible).toBeFalse();
      await tracker.track(after);
      expect(visible).toBeFalse();
      tracker.stop();
    }
});

test("a fresh renewal completes before a delayed localization can exhaust the verification deadline", async () => {
  let now = 0;
  let losses = 0;
  const tracker = createOwnerTracker({
    now: () => now,
    show: (o) => {
      if (!o.box) losses++;
    },
    send: async () => true,
  });
  let pending: OwnerFrame | undefined;
  const frames = [0, 67, 134, 201, 268, 335, 469, 603, 685, 752, 819];
  for (const ms of frames) {
    now = ms + 80;
    const sample = {
      generation: 1,
      sequence: ms + 1,
      capturedAtMs: ms,
      atMs: ms,
      boxes: [box(0.35)],
    };
    if (pending && pending.capturedAtMs + 245 <= now) {
      const late = now;
      now = pending.capturedAtMs + 245;
      await tracker.verified(pending, 0);
      pending = undefined;
      now = late;
    }
    tracker.locate(sample);
    if (!ms) await tracker.verified(sample, 0);
    else {
      if (!pending && tracker.needsVerification(sample)) {
        pending = sample;
        tracker.beginVerification(sample);
      }
      await tracker.track(sample);
    }
  }
  expect(losses).toBe(0);
  tracker.stop();
});

function* crossings() {
  for (const direction of [1, -1])
    for (const width of [0.07, 0.1, 0.16, 0.22])
      for (const ratio of [0.7, 1, 1.35])
        for (const speed of [0.00035, 0.00065, 0.00095, 0.0012, 0.0016])
          for (const step of [33, 50, 66, 100])
            for (const gap of [65, 90, 120, 145, 165])
              for (const phase of [0.3, 0.4, 0.5, 0.6, 0.7])
                for (const relativeSpeed of [0.6, 1, 1.5])
                  yield { direction, width, ratio, speed, step, gap, phase, relativeSpeed };
}

test("crossing sweep with dropped samples, unequal speeds, sizes and detector reorderings", async () => {
  let checked = 0;
  let marked = 0;
  let wrong = 0;
  for (const { direction, width, ratio, speed, step, gap, phase, relativeSpeed } of crossings()) {
    let now = 0;
    let visible: OwnerTrackObservation["box"];
    const tracker = createOwnerTracker({
      now: () => now,
      show: (o) => {
        visible = o.box;
      },
      send: async () => true,
    });
    for (const n of [-2, -1, 0, 1, 2, 3]) {
      const t = n <= 0 ? n * step : gap + (n - 1) * step;
      now = t + 250;
      const x = direction * (t - gap * phase) * speed;
      const owner = box(0.5 + x, width);
      const distractor = box(0.5 - relativeSpeed * x, width * ratio);
      const boxes = n % 2 === 0 ? [owner, distractor] : [distractor, owner];
      const frame = { generation: 1, sequence: n + 3, atMs: now, capturedAtMs: now - 5, boxes };
      if (tracker.locate(frame) && tracker.readyForTracking(frame)) {
        if (tracker.needsVerification(frame)) {
          tracker.beginVerification(frame);
          await tracker.verified(frame, boxes.indexOf(owner));
        } else await tracker.track(frame);
      }
      if (visible) {
        marked++;
        if (visible !== owner || Math.abs((1 + relativeSpeed) * x) < ((1 + ratio) * width) / 2)
          wrong++;
      }
    }
    tracker.stop();
    checked++;
  }
  expect(checked).toBe(36000);
  expect(marked).toBeGreaterThan(checked);
  expect(wrong).toBe(0);
});

test("an unresolved overlap stays hidden without repeatedly embedding the same scene", async () => {
  for (const dx of [0, 0.03, 0.13]) {
    const { tracker, frame, shown } = fixture();
    const boxes = [box(0.4), box(0.4 + dx)];
    frame(boxes);
    const start = frame(boxes);
    tracker.beginVerification(start);
    await tracker.verified(start, 0);
    expect(shown).toBeEmpty();
    const next = frame(boxes);
    expect(tracker.needsVerification(next)).toBeFalse();
    expect(tracker.needsVerification(frame([box(0.15), box(0.85)]))).toBeTrue();
    tracker.stop();
  }
});

test("an expired renewal gets one immediate fresh attempt without retrying stale batches continuously", async () => {
  const { tracker, frame, shown } = fixture();
  const next = () => frame([box(0.3)]);
  await tracker.verified(next(), 0);
  for (let i = 0; i < 5; i++) await tracker.track(next());
  const renewal = next();
  expect(tracker.needsVerification(renewal)).toBeTrue();
  tracker.beginVerification(renewal);
  for (let i = 0; i < 5; i++) await tracker.track(next());
  await tracker.verified(renewal, 0);
  expect(shown.at(-1)?.box).toBeUndefined();
  const retry = next();
  expect(tracker.needsVerification(retry)).toBeTrue();
  tracker.beginVerification(retry);
  for (let i = 0; i < 5; i++) next();
  await tracker.verified(retry, 0);
  expect(shown.at(-1)?.box).toBeUndefined();
  expect(tracker.needsVerification(next())).toBeFalse();
  tracker.stop();
});

const solo = (x: number, w = 0.16) => [box(x, w)];
type Run = ReturnType<typeof fixture>;

/** Verifies the owner and starts to follow their head. */
async function followed(x: number) {
  const run = fixture();
  const first = run.frame(solo(x));
  run.tracker.beginVerification(first);
  await run.tracker.verified(first, 0);
  const next = run.frame(solo(x));
  expect(run.tracker.headToFollow(next)).toBe(next.boxes[0]!);
  await run.tracker.track(next);
  return run;
}

/** The next picture, handled the way the runtime does. `match` is what a due comparison says. */
async function look(
  { tracker, frame }: Run,
  head: number | null,
  {
    face = head,
    match = true,
    sideOn = false,
  }: { face?: number | null; match?: boolean; sideOn?: boolean } = {},
) {
  const f = frame(face === null ? [] : solo(face), 0, 1, head === null ? null : box(head));
  if (face === null) return f;
  if (!tracker.needsVerification(f)) await tracker.track(f);
  else {
    tracker.beginVerification(f);
    await tracker.verified(f, match ? 0 : undefined, sideOn);
  }
  return f;
}

/** When the comparisons were due over this many pictures, 60 ms apart. */
async function comparisons(run: Run, places: number[], soon = false) {
  const at: number[] = [];
  for (const [i, x] of places.entries()) {
    const f = run.frame(solo(x), 0, 1, box(x));
    if (!run.tracker.needsVerification(f, soon)) await run.tracker.track(f);
    else {
      at.push(i * 60);
      run.tracker.beginVerification(f);
      await run.tracker.verified(f, 0);
    }
  }
  return at;
}

/** The next picture of someone alone, compared at once. Says whether they have the mark now. */
async function compare({ tracker, frame, shown }: Run, similarity: number) {
  const f = frame(solo(0.5), 0, 1, null);
  tracker.beginVerification(f);
  await tracker.verified(f, 0, false, similarity);
  return shown.at(-1)?.state === "verified";
}

test("shows the head where its mark is, and follows it by its place", async () => {
  const { tracker, frame, shown } = await followed(0.5);
  frame([], 0, 1, box(0.5), false, box(0.52));
  expect(shown.at(-1)).toMatchObject({ state: "tracking", box: box(0.52) });
  frame([], 0, 1, null);
  expect(shown.at(-1)).toMatchObject({ state: "missing", box: box(0.52) });
  // Next to the mark, but too far from the head.
  frame(solo(0.61), 0, 1, box(0.5), false, box(0.56));
  expect(shown.at(-1)?.state).toBe("ambiguous");
  tracker.stop();
});

test("a weak match keeps the mark but never starts it", async () => {
  const run = fixture();
  expect(await compare(run, 0.45)).toBeFalse();
  expect(run.posts).toEqual([]);
  expect(await compare(run, 0.55)).toBeTrue();
  expect(await compare(run, 0.45)).toBeTrue();
  run.tracker.stop();
});

test("says when the last match was good enough to start the mark", async () => {
  const run = fixture();
  await compare(run, 0.55);
  const first = run.shown.at(-1)!;
  expect(first.strongAtMs).toBe(first.verifiedAtMs!);
  await compare(run, 0.45);
  const weak = run.shown.at(-1)!;
  expect(weak.verifiedAtMs).toBeGreaterThan(first.verifiedAtMs!);
  expect(weak.strongAtMs).toBe(first.strongAtMs!);
  await compare(run, 0.55);
  const again = run.shown.at(-1)!;
  expect(again.strongAtMs).toBe(again.verifiedAtMs!);
  run.tracker.stop();
});

test("a weak match does not move the mark to someone next to the owner", async () => {
  for (const similarity of [0.45, 0.55]) {
    const { tracker, frame, shown } = fixture();
    const pair = [box(0.25), box(0.75)];
    frame(pair);
    await tracker.verified(frame(pair), 0, false, 0.6);
    await tracker.verified(frame(pair), 0, false, 0.45);
    expect(shown.at(-1)!.box).toEqual(pair[0]!);
    await tracker.verified(frame(pair), 1, false, similarity);
    expect(shown.at(-1)!.box).toEqual(similarity < 0.5 ? undefined : pair[1]!);
    tracker.stop();
  }
});

test("weak matches do not end the wait for the owner who comes back", async () => {
  const run = await followed(0.5);
  for (let i = 0; i < 10; i++) await look(run, null);
  for (let i = 0; i < 8; i++) expect(await compare(run, 0.45)).toBeFalse();
  expect(run.shown.at(-1)!.state).toBe("missing");
  expect(await compare(run, 0.6)).toBeTrue();
  expect(lost(run)).toBeFalse();
  run.tracker.stop();
});

test("the owner who leaves takes the mark along, and a guest with a weak match does not get it", async () => {
  const run = await followed(0.5);
  for (let i = 0; i < 10; i++) await look(run, null);
  for (let i = 0; i < 60; i++) expect(await compare(run, 0.45)).toBeFalse();
  expect(run.shown.at(-1)!.box).toBeUndefined();
  expect(await compare(run, 0.55)).toBeTrue();
  run.tracker.stop();
});

const lost = ({ posts }: Run) => posts.some(({ kind }) => kind === "lost");

describe("a followed head", () => {
  test("keeps the mark through fast moves and with the back turned", async () => {
    const run = await followed(0.2);
    const { trackId } = run.shown.at(-1)!;
    for (let i = 1; i <= 5; i++) await look(run, 0.2 + i * 0.12);
    for (let i = 1; i <= 80; i++) await look(run, 0.8 - i * 0.005, { face: null });
    expect(run.shown.at(-1)).toMatchObject({ state: "tracking", trackId, box: box(0.4) });
    await look(run, 0.4);
    expect(run.shown.at(-1)).toMatchObject({ state: "verified", trackId });
    expect(lost(run)).toBeFalse();
    run.tracker.stop();
  });

  test("is given up after ten seconds without a face", async () => {
    const run = await followed(0.5);
    for (let i = 0; i < 160; i++) await look(run, 0.5, { face: null });
    expect(run.shown.at(-1)!.box).toBeDefined();
    for (let i = 0; i < 8; i++) await look(run, 0.5, { face: null });
    expect(run.shown.at(-1)).toMatchObject({ state: "lost", loss: { reason: "noDetection" } });
    expect(run.posts.at(-1)?.kind).toBe("lost");
    run.tracker.stop();
  });

  test("the mark waits three seconds where the head went out of sight", async () => {
    const run = await followed(0.5);
    for (let i = 0; i < 50; i++) await look(run, null);
    expect(run.shown.at(-1)).toMatchObject({ state: "missing", box: box(0.5) });
    await look(run, null);
    expect(run.shown.at(-1)!.box).toBeUndefined();
    run.tracker.stop();
  });

  test("a face that comes back to the same place is followed again, but has to match", async () => {
    for (const match of [true, false]) {
      const run = await followed(0.5);
      for (let i = 0; i < 10; i++) await look(run, null);
      const back = await look(run, null, { face: 0.52, match });
      expect(run.tracker.headToFollow(back)).toEqual(match ? box(0.52) : undefined);
      expect(run.shown.at(-1)!.state).toBe(match ? "verified" : "missing");
      for (let i = 0; i < 15; i++) await look(run, null, { face: 0.52, match });
      expect(run.shown.at(-1)!.box !== undefined).toBe(match);
      run.tracker.stop();
    }
  });

  test("someone else who sits down there side-on does not take over the mark", async () => {
    // Also when the follower takes them for the same head.
    for (const head of [null, 0.52]) {
      const run = await followed(0.5);
      for (let i = 0; i < 8; i++) await look(run, null);
      const from = run.shown.length;
      let pictures = 0;
      for (; run.shown.at(-1)!.box && pictures < 100; pictures++) {
        const f = await look(run, head, { face: 0.52, match: false, sideOn: true });
        expect(run.tracker.headToFollow(f) ?? undefined).toBeUndefined();
      }
      expect(pictures * 60).toBeLessThanOrEqual(3_000);
      expect(new Set(run.shown.slice(from, -1).map(({ state }) => state))).toEqual(
        new Set(["missing"]),
      );
      run.tracker.stop();
    }
  });

  test("a smaller face behind the owner does not take over within the short break either", async () => {
    // Also when the place of the head already comes from that face.
    for (const placed of [false, true]) {
      const run = await followed(0.5);
      for (let i = 0; i < 2; i++) await look(run, null);
      const small = { ...box(0.52, 0.08), yMin: 0.3, yMax: 0.52 };
      const from = run.shown.length;
      while (run.shown.at(-1)!.box && run.shown.length < from + 100) {
        const f = run.frame([small], 0, 1, placed ? small : null);
        expect(run.tracker.headToFollow(f) ?? undefined).toBeUndefined();
        if (run.tracker.needsVerification(f)) {
          run.tracker.beginVerification(f);
          await run.tracker.verified(f, undefined, true);
        } else await run.tracker.track(f);
      }
      const states = run.shown.slice(from, -1).map(({ state }) => state);
      expect(new Set(states)).toEqual(new Set(["missing"]));
      expect(states.length * 60).toBeLessThan(6_000);
      run.tracker.stop();
    }
  });

  test("half a face at first does not cost the owner the mark when they come back", async () => {
    const run = await followed(0.5);
    const { trackId } = run.shown.at(-1)!;
    for (let i = 0; i < 6; i++) await look(run, null);
    for (let i = 0; i < 9; i++) await look(run, 0.5, { match: false });
    expect(run.shown.at(-1)).toMatchObject({ state: "missing", trackId });
    for (let i = 0; i < 4; i++) await look(run, 0.5);
    expect(run.shown.at(-1)).toMatchObject({ state: "tracking", trackId });
    run.tracker.stop();
  });

  test("a head that was gone for a picture or two goes on without a new match", async () => {
    const run = await followed(0.5);
    for (let i = 0; i < 3; i++) await look(run, null);
    await look(run, 0.5, { match: false, sideOn: true });
    expect(run.shown.at(-1)!.state).toBe("tracking");
    run.tracker.stop();
  });

  test("a covered face keeps the mark and says so", async () => {
    const run = await followed(0.5);
    run.frame([], 0, 1, box(0.5), true);
    expect(run.shown.at(-1)).toMatchObject({ state: "covered", box: box(0.5), covered: true });
    // Once the mark is gone, nobody knows any more whose face that was.
    run.tracker.stop();
    expect(run.shown.at(-1)!.state).toBe("lost");
    expect(run.shown.at(-1)!.covered).toBeUndefined();
  });

  test("a comparison that ends after the head went out of sight does not bring it back", async () => {
    for (const match of [0, undefined]) {
      const run = await followed(0.5);
      let f = run.frame(solo(0.5), 0, 1, box(0.5));
      while (!run.tracker.needsVerification(f)) f = run.frame(solo(0.5), 0, 1, box(0.5));
      run.tracker.beginVerification(f);
      run.frame([], 0, 1, null);
      await run.tracker.verified(f, match);
      expect(run.shown.at(-1)!.state).toBe("missing");
      run.tracker.stop();
    }
  });

  test("the search for the head stops once an empty picture ends it", async () => {
    const run = await followed(0.5);
    let f = await look(run, null);
    while (run.shown.at(-1)!.box) f = await look(run, null);
    expect(run.tracker.headToFollow(f)).toBeNull();
    run.tracker.stop();
  });

  test("hair that looks like two faces does not end it", async () => {
    const run = await followed(0.5);
    const { trackId } = run.shown.at(-1)!;
    run.frame([box(0.47, 0.08), box(0.56, 0.08)], 0, 1, box(0.5));
    expect(run.shown.at(-1)).toMatchObject({ state: "tracking", trackId, box: box(0.5) });
    run.tracker.stop();
  });

  test("another face, alone or beside the owner, ends it", async () => {
    for (const boxes of [solo(0.85), [box(0.5), box(0.85)]]) {
      const run = await followed(0.5);
      const f = run.frame(boxes, 0, 1, box(0.5));
      expect(run.shown.at(-1)!.box).toBeUndefined();
      expect(run.tracker.headToFollow(f)).toBeNull();
      run.tracker.stop();
    }
  });

  test("a face that keeps failing the comparison is doubted, then dropped", async () => {
    const run = await followed(0.5);
    const states = new Set<string>();
    let pictures = 0;
    for (; run.shown.at(-1)!.box && pictures < 100; pictures++) {
      await look(run, 0.5, { match: false });
      states.add(run.shown.at(-1)!.state);
    }
    expect([...states]).toEqual(["tracking", "unsure", "ambiguous"]);
    expect(pictures * 60).toBeWithin(1_500, 3_500);
    run.tracker.stop();
  });

  test("is compared about every two seconds while nothing unusual happens", async () => {
    const run = await followed(0.5);
    const at = await comparisons(run, Array(134).fill(0.5));
    expect(at.length).toBeWithin(3, 6);
    run.tracker.stop();
  });

  test("is compared at the normal pace while someone waits for a fresh match", async () => {
    const run = await followed(0.5);
    const at = await comparisons(run, Array(134).fill(0.5), true);
    expect(at.length).toBeGreaterThan(14);
    run.tracker.stop();
  });

  test("is compared soon after a jump and after a picture without it", async () => {
    for (const broken of ["jump", "gone"]) {
      const run = await followed(0.4);
      await comparisons(run, Array(12).fill(0.4));
      if (broken === "gone") run.frame([], 0, 1, null);
      const at = await comparisons(run, Array(10).fill(broken === "jump" ? 0.52 : 0.4));
      expect(at[0], broken).toBeLessThanOrEqual(60);
      run.tracker.stop();
    }
  });

  test("is compared soon after the face changes size at once, although the head is smoothed", async () => {
    const run = await followed(0.4);
    await comparisons(run, Array(12).fill(0.4));
    const f = run.frame([{ xMin: 0.35, xMax: 0.45, yMin: 0.29, yMax: 0.56 }], 0, 1, box(0.4));
    expect(run.tracker.needsVerification(f)).toBeTrue();
    run.tracker.stop();
  });

  test("is compared soon after a face is back, or changed behind a picture without one", async () => {
    const run = await followed(0.4);
    await comparisons(run, Array(12).fill(0.4));
    run.frame([], 0, 1, box(0.4));
    const f = run.frame([{ xMin: 0.35, xMax: 0.45, yMin: 0.29, yMax: 0.56 }], 0, 1, box(0.4));
    expect(run.tracker.needsVerification(f)).toBeTrue();
    run.tracker.stop();
  });

  test("a comparison from before a short gap says nothing about who came back elsewhere", async () => {
    const run = await followed(0.3);
    const before = run.frame(solo(0.3), 0, 1, box(0.3));
    run.tracker.beginVerification(before);
    run.frame([], 0, 1, null);
    const back = run.frame(solo(0.5), 0, 1, box(0.5));
    await run.tracker.verified(before, 0);
    expect(run.shown.at(-1)!.state).toBe("missing");
    expect(run.tracker.needsVerification(back)).toBeTrue();
    run.tracker.stop();
  });

  test("moving does not make the comparisons of a doubted face come faster", async () => {
    const run = await followed(0.2);
    let checks = 0;
    for (let i = 0; i < 25; i++) {
      const f = run.frame(solo(0.2 + i * 0.02), 0, 1, box(0.2 + i * 0.02));
      if (!run.tracker.needsVerification(f)) continue;
      checks++;
      run.tracker.beginVerification(f);
      await run.tracker.verified(f, undefined);
    }
    expect(checks).toBeLessThanOrEqual(4);
    run.tracker.stop();
  });

  test("a turned face keeps the mark for a minute, without new claims about who it is", async () => {
    const run = await followed(0.5);
    const claims = run.posts.length;
    for (let i = 0; i < 990; i++) await look(run, 0.5, { match: false, sideOn: true });
    expect(run.shown.at(-1)).toMatchObject({ state: "tracking" });
    for (let i = 0; i < 12; i++) await look(run, 0.5, { match: false, sideOn: true });
    expect(run.shown.at(-1)!.box).toBeUndefined();
    expect(run.posts.slice(claims).every(({ kind }) => kind === "lost")).toBeTrue();
    run.tracker.stop();
  });

  test("survives a short stall of the pictures", async () => {
    const run = await followed(0.5);
    await look(run, 0.5);
    run.frame(solo(0.5), 700, 1, box(0.5));
    await Bun.sleep(20);
    await look(run, 0.52);
    expect(lost(run)).toBeFalse();
    run.tracker.stop();
  });

  test("whoever is there after a stall has to match first", async () => {
    const run = await followed(0.5);
    await look(run, 0.5);
    run.frame(solo(0.5), 300, 1, box(0.5));
    await look(run, 0.5, { match: false, sideOn: true });
    expect(run.shown.at(-1)!.state).toBe("missing");
    await look(run, 0.5);
    for (let i = 0; i < 3; i++) await look(run, 0.5);
    expect(run.shown.at(-1)!.state).toBe("tracking");
    run.tracker.stop();
  });

  test("a picture frozen for a second clears the mark", async () => {
    const run = await followed(0.5);
    await look(run, 0.5);
    run.frame([], 970, 1, box(0.5));
    expect(run.shown.at(-1)!.box).toBeDefined();
    await Bun.sleep(60);
    expect(run.shown.at(-1)!.box).toBeUndefined();
    run.tracker.stop();
  });
});
