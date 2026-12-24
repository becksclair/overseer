import { describe, expect, test } from "bun:test";
import type { HeadAngles } from "./owner-follow.ts";
import { type Again, createOwnerSearch } from "./owner-search.ts";

interface Person extends HeadAngles {
  /** Matches when compared. A guest never does. */
  owner: boolean;
  /** How many comparisons match by chance or luck. */
  matches?: number;
}

/** The measured motors of a PIXY, people at fixed bearings, 15 looks and 2 comparisons a second. */
function simulate(options: {
  start?: HeadAngles;
  last?: HeadAngles | undefined;
  again?: Again;
  people?: Person[];
  zoom?: number;
  push?: number;
  /** Something in the way stops the head at this pan angle. */
  obstacle?: number;
  /** The same for tilt. */
  ceiling?: number;
  /** A person holds the head still from this second on, */
  heldFrom?: number;
  /** and lets go again after this one. */
  heldUntil?: number;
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
    ...(options.again ? { again: options.again } : {}),
  });
  const head = { ...start };
  const heads: HeadAngles[] = [];
  const sent = [{ at: -Infinity, ...start }];
  const stops: HeadAngles[] = [];
  const most = { pan: 0, tilt: 0, speed: 0 };
  const counts = new Map<Person, number>();
  let comparedAt = -Infinity;
  let command = start;
  /** How long the motor worked against something that did not move. */
  let pushedMs = 0;
  let end: "found" | "over" | "unexpected" | undefined;
  let now = began;
  for (; !end && now < began + 70_000; now++) {
    const before = { ...head };
    const held =
      now >= began + (options.heldFrom ?? Infinity) * 1000 &&
      now < began + (options.heldUntil ?? Infinity) * 1000;
    for (const [axis, delay, tau] of [
      ["pan", 110, 226],
      ["tilt", 80, 222],
    ] as const) {
      const due = sent.findLast(({ at }) => at <= now - delay)![axis];
      if (!held) head[axis] += Math.min(0.06, Math.max(-0.06, (due - head[axis]) / tau));
    }
    head.pan = Math.min(head.pan, options.obstacle ?? Infinity);
    head.tilt = Math.min(head.tilt, options.ceiling ?? Infinity);
    pushedMs += Number(Math.abs(command.pan - head.pan) > 5 && head.pan === before.pan);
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
      if (search.unexpected()) end = "unexpected";
      else if (search.done()) end = "over";
    }
  }
  return { end, seconds: (now - began) / 1000, head, stops, most, pushedMs };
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

  test("finds them wherever a round looks, from any start", () => {
    const missed: unknown[] = [];
    for (const [start, last] of [
      [{ pan: 0, tilt: 0 }, undefined],
      [
        { pan: 145, tilt: 0 },
        { pan: -60, tilt: 8 },
      ],
      [
        { pan: -145, tilt: 30 },
        { pan: -30, tilt: 22 },
      ],
    ] as const)
      for (let pan = -160; pan <= 160; pan += 40)
        for (const tilt of [0, 25]) {
          const near = Math.abs(pan - start.pan) < 23 && Math.abs(tilt - start.tilt) < 16;
          const people = [{ pan, tilt, owner: true }];
          if (!near && simulate({ start, last, people }).end !== "found")
            missed.push({ start, last, pan, tilt });
        }
    expect(missed).toEqual([]);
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

  test("the same picture reported twice is one match", () => {
    const search = createOwnerSearch({ start: { pan: 0, tilt: 0 }, now: 0, magnification: 1 });
    let now = 0;
    for (; now < 2_000; now += 30) {
      const goal = search.step(now);
      search.measured("pan", now, goal.pan);
      search.measured("tilt", now, goal.tilt);
    }
    // The page turns its clock into wall time for every report, which is not exact.
    expect(search.match(now)).toBe(false);
    expect(search.match(now + 0.4)).toBe(false);
    expect(search.match(now + 480)).toBe(true);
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

  test("goes on with the other views when something stops the head", () => {
    // Seen on a real PIXY: from 84.6 to 44.6, then sent to 124.6 and stopped at 97.3.
    const start = { pan: 84.6, tilt: 10 };
    const found = simulate({ start, obstacle: 97.3, people: [{ pan: 0, tilt: 0, owner: true }] });
    expect(found.end).toBe("found");
    expect(found.seconds).toBeLessThan(12);

    for (const from of [start, { pan: 97, tilt: 10 }, { pan: 0, tilt: 0 }]) {
      const round = simulate({ start: from, obstacle: 97.3 });
      expect(round.end).toBe("over");
      expect(Math.abs(round.head.pan - from.pan)).toBeLessThan(1);
      expect(round.seconds).toBeLessThan(45);
      // It finds the place once and does not push against it again.
      expect(round.stops.filter(({ pan }) => pan > 98).length).toBeLessThan(2);
      expect(round.pushedMs).toBeLessThan(1_500);
      expect(Math.min(...round.stops.map(({ pan }) => pan))).toBe(-145);
    }
  });

  test("somebody behind the place that stops the head is found from there", () => {
    const people = [{ pan: 112, tilt: 0, owner: true }];
    expect(simulate({ obstacle: 97.3, people }).end).toBe("found");
  });

  test("an obstacle is noticed with late angles too", () => {
    const start = { pan: 84.6, tilt: 10 };
    const people = [{ pan: 0, tilt: 0, owner: true }];
    const found = simulate({ start, obstacle: 97.3, readbackMs: 175, people });
    expect(found.end).toBe("found");
    expect(found.pushedMs).toBeLessThan(2_000);
  });

  test("an obstacle in the moment the time runs out is not a person", () => {
    const start = { pan: -120, tilt: 0 };
    for (let ceiling = 8; ceiling <= 24; ceiling++)
      for (const readbackMs of [20, 140])
        expect(simulate({ start, zoom: 2.5, ceiling, readbackMs }).end).toBe("over");
  });

  test("a head that cannot look up does not go around twice", () => {
    const round = simulate({ ceiling: 0 });
    expect(round.end).toBe("over");
    expect(round.seconds).toBeLessThan(simulate({}).seconds - 8);
  });

  test("a person who holds the camera on its way back ends it", () => {
    for (const zoom of [1, 2.5]) {
      const free = simulate({ start: { pan: -145, tilt: 0 }, zoom });
      const heldFrom = free.seconds - 3;
      const held = simulate({ start: { pan: -145, tilt: 0 }, zoom, heldFrom });
      expect(held.end).toBe("unexpected");
      expect(held.pushedMs).toBeLessThan(1_500);
    }
  });

  test("a person who holds the camera still ends it", () => {
    for (const heldFrom of [2.5, 6, 15]) {
      const held = simulate({ heldFrom });
      expect(held.end).toBe("unexpected");
      expect(held.pushedMs).toBeLessThan(2_000);
    }
  });

  test("a narrow picture runs out of time and still comes back", () => {
    const zoomed = simulate({ zoom: 3 });
    expect(zoomed.end).toBe("over");
    expect(zoomed.seconds).toBeLessThan(60.1);
    expect(Math.abs(zoomed.head.pan)).toBeLessThan(1);
  });
});

describe("looking again for an owner who just left the picture", () => {
  // The angles of two real calls.
  const right = {
    start: { pan: 19, tilt: -17 },
    again: { seat: { pan: -5.5, tilt: -10 }, left: { pan: -1, tilt: 0 } },
  };
  const upwards = {
    start: { pan: -34, tilt: 3 },
    again: { seat: { pan: -9.6, tilt: -10 }, left: { pan: 1, tilt: 1 } },
  };

  test("finds them where they sat, also when it looked past them", () => {
    for (const { start, again } of [right, upwards]) {
      const people = [{ pan: again.seat.pan + 3, tilt: again.seat.tilt + 2, owner: true }];
      const found = simulate({ start, again, people });
      expect(found.end).toBe("found");
      expect(found.seconds).toBeLessThan(4);
    }
  });

  test("finds them further on the way they went", () => {
    const people = [{ pan: 62, tilt: -5, owner: true }];
    const again = { seat: { pan: 0, tilt: -8 }, left: { pan: 1, tilt: 0 } };
    const found = simulate({ start: { pan: 25, tilt: -8 }, again, people });
    expect(found.end).toBe("found");
    expect(found.seconds).toBeLessThan(2.5);
  });

  test("gives up after a few long seconds and waits where they sat", () => {
    for (const zoom of [1, 2]) {
      const { end, seconds, head, most } = simulate({ ...upwards, zoom });
      expect(end).toBe("over");
      expect(seconds).toBeGreaterThan(4);
      expect(seconds).toBeLessThan(zoom === 1 ? 10 : 14.1);
      expect(Math.abs(head.pan + 9.6)).toBeLessThan(1);
      expect(Math.abs(head.tilt + 10)).toBeLessThan(1);
      expect(most.pan).toBeLessThan(75);
    }
  });

  test("a zoomed picture covers the same width", () => {
    const people = [{ pan: 48, tilt: -9, owner: true }];
    const again = { seat: { pan: 0, tilt: -10 }, left: { pan: 1, tilt: 0 } };
    for (const zoom of [1, 1.5, 2])
      expect(simulate({ start: { pan: 8, tilt: -10 }, again, people, zoom }).end).toBe("found");
  });

  test("a guest who sits there does not end it, and does not hold it up for long", () => {
    const people = [{ pan: -8, tilt: -9, owner: false }];
    const { end, seconds } = simulate({ ...upwards, people });
    expect(end).toBe("over");
    expect(seconds).toBeLessThan(14.1);
  });

  test("a hand that holds the camera ends it, also for a moment on the first way back", () => {
    expect(simulate({ ...upwards, heldFrom: 0.5 }).end).toBe("unexpected");
    // The head was at the seat before, so nothing but a person can be in the way there.
    const { start } = right;
    const again = { ...right.again, left: { pan: 1, tilt: 0 } };
    for (const heldFrom of [1.7, 1.9, 2.1])
      expect(simulate({ start, again, heldFrom, heldUntil: heldFrom + 1.3 }).end).toBe(
        "unexpected",
      );
  });

  test("goes back to a seat close to where it began before it looks further away", () => {
    const people = [{ pan: 0, tilt: -10, owner: true }];
    const again = { seat: { pan: 0, tilt: -10 }, left: { pan: 1, tilt: 0 } };
    const found = simulate({ start: { pan: 2, tilt: -10 }, again, people, zoom: 3 });
    expect(found.end).toBe("found");
    expect(found.seconds).toBeLessThan(3);
  });

  test("goes back to a seat beside the end of the range too", () => {
    const people = [{ pan: 143, tilt: 0, owner: true }];
    const again = { seat: { pan: 143, tilt: 0 }, left: { pan: 1, tilt: 0 } };
    expect(simulate({ start: { pan: 145, tilt: 0 }, again, people, zoom: 3 }).end).toBe("found");
  });

  test("an obstacle right behind the seat is not a hand", () => {
    // Motors settle a little short of their order, so the seat can be just beyond it.
    const again = { seat: { pan: 98, tilt: 0 }, left: { pan: -1, tilt: 0 } };
    for (const obstacle of [93.5, 97.3])
      expect(simulate({ start: { pan: 60, tilt: 0 }, again, obstacle }).end).toBe("over");
  });
});
