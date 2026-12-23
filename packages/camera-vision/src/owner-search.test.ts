import { describe, expect, test } from "bun:test";
import type { HeadAngles } from "./owner-follow.ts";
import { createOwnerSearch } from "./owner-search.ts";

interface Person extends HeadAngles {
  /** Matches when compared. A guest never does. */
  owner: boolean;
  /** How many comparisons match by chance or luck. */
  matches?: number;
}

/** The measured motors of a PIXY, people at fixed bearings, 15 looks and 2 comparisons a second. */
function simulate(options: {
  start?: HeadAngles;
  last?: HeadAngles;
  people?: Person[];
  zoom?: number;
  push?: number;
  /** How old the reported angles are when they arrive. */
  readbackMs?: number;
}) {
  const { start = { pan: 0, tilt: 0 }, people = [], zoom = 1, readbackMs = 20 } = options;
  const began = 1_000_000;
  const search = createOwnerSearch({
    start,
    now: began,
    magnification: zoom,
    ...(options.last ? { last: options.last } : {}),
  });
  const head = { ...start };
  const heads: HeadAngles[] = [];
  const sent = [{ at: -Infinity, ...start }];
  const stops: HeadAngles[] = [];
  const most = { pan: 0, tilt: 0, speed: 0 };
  const counts = new Map<Person, number>();
  let comparedAt = -Infinity;
  let command = start;
  let end: "found" | "over" | "unexpected" | undefined;
  let now = began;
  for (; !end && now < began + 60_000; now++) {
    const before = { ...head };
    for (const [axis, delay, tau] of [
      ["pan", 110, 226],
      ["tilt", 80, 222],
    ] as const) {
      const due = sent.findLast(({ at }) => at <= now - delay)![axis];
      head[axis] += Math.min(0.06, Math.max(-0.06, (due - head[axis]) / tau));
    }
    heads.push({
      pan: head.pan + (now > began + 5_000 ? (options.push ?? 0) : 0),
      tilt: head.tilt,
    });
    most.pan = Math.max(most.pan, Math.abs(head.pan));
    most.tilt = Math.max(most.tilt, head.tilt);

    if (now % 35 === 0) {
      const seen = heads.at(-readbackMs) ?? start;
      search.measured("pan", now - readbackMs, seen.pan);
      search.measured("tilt", now - readbackMs, seen.tilt);
    }
    if (now % 67 === 0) {
      const from = heads.at(-90) ?? start;
      // A whole face has to be in the picture.
      const seen = people.filter(
        ({ pan, tilt }) =>
          Math.abs(pan - from.pan) < 23 / zoom && Math.abs(tilt - from.tilt) < 16 / zoom,
      );
      search.look(now - 90, seen.length);
      const still = Math.hypot(head.pan - before.pan, head.tilt - before.tilt) < 0.005;
      if (seen.length && still && now - comparedAt >= 500) {
        comparedAt = now;
        for (const person of seen) {
          const count = (counts.get(person) ?? 0) + 1;
          counts.set(person, count);
          if (person.owner && count <= (person.matches ?? Infinity) && search.match(now - 90))
            end = "found";
        }
      }
    }
    if (now % 30 === 0 && !end) {
      const goal = search.step(now);
      sent.push({ at: now, ...goal });
      most.speed = Math.max(most.speed, (Math.abs(goal.pan - command.pan) * 1000) / 30);
      const last = stops.at(-1);
      if (
        goal.pan === command.pan &&
        goal.tilt === command.tilt &&
        (last?.pan !== goal.pan || last.tilt !== goal.tilt)
      )
        stops.push(goal);
      command = goal;
      if (search.unexpected(now)) end = "unexpected";
      else if (search.done()) end = "over";
    }
  }
  return { end, seconds: (now - began) / 1000, head, stops, most };
}

describe("looking for the owner", () => {
  for (const [name, pan, tilt] of [
    ["beside the picture", 45, 3],
    ["far to the left", 130, 5],
    ["far to the right", -160, 0],
    ["standing close by", -70, 38],
  ] as const)
    test(`finds someone ${name}`, () => {
      const found = simulate({ people: [{ pan, tilt, owner: true }] });
      expect(found.end).toBe("found");
      expect(Math.abs(found.head.pan - pan)).toBeLessThan(23);
      expect(Math.abs(found.head.tilt - tilt)).toBeLessThan(16);
    });

  test("looks first where the owner was last found", () => {
    const people = [{ pan: -118, tilt: 12, owner: true }];
    const known = simulate({ people, last: { pan: -120, tilt: 10 } });
    expect(known.end).toBe("found");
    expect(known.seconds).toBeLessThan(5);
    expect(simulate({ people }).seconds).toBeGreaterThan(8);
  });

  test("goes around an empty room once and comes back", () => {
    for (const start of [
      { pan: 0, tilt: 0 },
      { pan: 60, tilt: -20 },
      { pan: -145, tilt: 30 },
    ])
      for (const last of [undefined, { pan: 70, tilt: 12 }, { pan: -30, tilt: 22 }]) {
        const round = simulate({ start, ...(last ? { last } : {}) });
        expect(round.end).toBe("over");
        expect(round.seconds).toBeLessThan(45);
        expect(Math.abs(round.head.pan - start.pan)).toBeLessThan(1);
        expect(Math.abs(round.head.tilt - start.tilt)).toBeLessThan(1);
        expect(round.most.pan).toBeLessThanOrEqual(145);
        expect(round.most.tilt).toBeLessThanOrEqual(35);
        expect(round.most.speed).toBeLessThanOrEqual(60.01);
        // Every bearing the motors reach was in some picture, at both heights.
        for (let pan = -165; pan <= 165; pan += 5)
          for (const tilt of [0, 25])
            expect(
              [start, ...round.stops].some(
                (stop) => Math.abs(stop.pan - pan) <= 23 && Math.abs(stop.tilt - tilt) <= 16,
              ),
            ).toBe(true);
      }
  });

  test("never turns towards somebody else", () => {
    const empty = simulate({});
    const guest = simulate({ people: [{ pan: 52, tilt: 6, owner: false }] });
    expect(guest.end).toBe("over");
    expect(guest.stops).toEqual(empty.stops);
    expect(guest.seconds).toBeLessThan(45);
  });

  test("one match by chance is not enough", () => {
    const people = [{ pan: 52, tilt: 6, owner: true, matches: 1 }];
    expect(simulate({ people }).end).toBe("over");
  });

  test("a guest who is seen first does not end it", () => {
    const people = [
      { pan: 40, tilt: 0, owner: false },
      { pan: -90, tilt: 0, owner: true },
    ];
    const found = simulate({ people });
    expect(found.end).toBe("found");
    expect(Math.abs(found.head.pan + 90)).toBeLessThan(23);
  });

  test("late angles do not stop it", () => {
    const people = [{ pan: -90, tilt: 0, owner: true }];
    expect(simulate({ people, readbackMs: 200 }).end).toBe("found");
  });

  test("a head that somebody else moves ends it", () => {
    const pushed = simulate({ push: 9 });
    expect(pushed.end).toBe("unexpected");
    expect(pushed.seconds).toBeLessThan(10);
  });

  test("a narrow picture runs out of time and still comes back", () => {
    const zoomed = simulate({ zoom: 3 });
    expect(zoomed.end).toBe("over");
    expect(zoomed.seconds).toBeLessThan(45.1);
    expect(Math.abs(zoomed.head.pan)).toBeLessThan(1);
  });
});
