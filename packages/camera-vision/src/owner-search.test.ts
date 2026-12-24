import { describe, expect, test } from "bun:test";
import type { HeadAngles } from "./owner-follow.ts";
import { type Again, createOwnerSearch, cutOffFace } from "./owner-search.ts";

interface Person extends HeadAngles {
  /** Matches when compared. A guest never does. */
  owner: boolean;
  /** How many comparisons match by chance or luck. */
  matches?: number;
  /** Matches while the head turns past them too. */
  onTheWay?: boolean;
  /** Too little of the face is in a picture taken at rest, but on the way it was seen cut off. */
  glimpsed?: boolean;
  /** Comes in this many seconds after the round began. */
  from?: number;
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
  /** No face is found in a picture that was taken while the head turns. */
  blurred?: boolean;
  /** A face was in the picture when the round began, as `box` shows it. */
  sawAtStart?: boolean;
}) {
  const { start = { pan: 0, tilt: 0 }, zoom = 1, readbackMs = 20 } = options;
  const everybody = options.people ?? [];
  const began = 1_000_000;
  const box = ({ pan, tilt }: HeadAngles, from: HeadAngles) => {
    const [x, y] = [
      0.5 - ((pan - from.pan) * zoom) / 51.2,
      0.5 - ((tilt - from.tilt) * zoom) / 40.2,
    ];
    return {
      xMin: x - 0.06,
      xMax: x + 0.06,
      yMin: Math.max(0, y - 0.1),
      yMax: Math.min(1, y + 0.1),
    };
  };
  const present = (now: number) => everybody.filter(({ from = 0 }) => now >= began + from * 1000);
  const atStart = present(began).map((person) => box(person, start));
  const search = createOwnerSearch({
    start,
    now: began,
    magnification: zoom,
    ...(options.last ? { last: options.last } : {}),
    ...(options.again ? { again: options.again } : {}),
    ...(options.sawAtStart ? { faces: atStart } : {}),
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
  /** The first match in seconds, also on the way. */
  let matchedAt: number | undefined;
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
      const people = present(now);
      // A whole face has to be in the picture.
      const seen = people.filter(
        ({ pan, tilt }) =>
          Math.abs(pan - from.pan) < 23 / zoom && Math.abs(tilt - from.tilt) < 16 / zoom,
      );
      // The top or bottom edge can cut a face off. Then it is seen, but it never matches.
      const some = people.filter(
        ({ pan, tilt }) =>
          Math.abs(pan - from.pan) < 23 / zoom && Math.abs(tilt - from.tilt) < 20 / zoom,
      );
      const still = Math.hypot(head.pan - before.pan, head.tilt - before.tilt) < 0.005;
      const found = some.filter((person) => !still || !person.glimpsed || seen.includes(person));
      const moved = heads.at(-150) ?? start;
      const blurred =
        options.blurred && Math.hypot(from.pan - moved.pan, from.tilt - moved.tilt) > 1;
      search.look(now - 90, blurred ? [] : found.map((person) => box(person, from)));
      const compared = seen.filter(({ onTheWay }) => still || onTheWay);
      if (compared.length && now - comparedAt >= 500) {
        comparedAt = now;
        for (const person of compared) {
          const count = (counts.get(person) ?? 0) + 1;
          counts.set(person, count);
          const matches = person.owner && count <= (person.matches ?? Infinity);
          const sighting = { box: box(person, from), capturedAtMs: now - 90 };
          if (matches) matchedAt ??= (now - began) / 1000;
          if (matches && search.match(now - 90, sighting)) end = "found";
        }
      }
    }
    if (now % 30 === 0 && !end) {
      const goal = search.step(now);
      sent.push({ at: now, ...goal });
      most.speed = Math.max(most.speed, (Math.abs(goal.pan - command.pan) * 1000) / 30);
      // It stops where the head comes to rest, not where it only passes.
      const [last, ago] = [stops.at(-1), heads.at(-120) ?? start];
      const rests = Math.hypot(head.pan - ago.pan, head.tilt - ago.tilt) < 1;
      if (
        rests &&
        goal.pan === command.pan &&
        goal.tilt === command.tilt &&
        Math.hypot(head.pan - goal.pan, head.tilt - goal.tilt) < 2 &&
        (last?.pan !== goal.pan || last.tilt !== goal.tilt)
      )
        stops.push(goal);
      command = goal;
      if (search.unexpected()) end = "unexpected";
      else if (search.done()) end = "over";
    }
  }
  return { end, seconds: (now - began) / 1000, matchedAt, head, heads, stops, most, pushedMs };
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
        expect(round.seconds).toBeLessThan(60);
        expect(Math.abs(round.head.pan - start.pan)).toBeLessThan(1);
        expect(Math.abs(round.head.tilt - start.tilt)).toBeLessThan(1);
        expect(round.most.pan).toBeLessThanOrEqual(145);
        expect(round.most.tilt).toBeLessThanOrEqual(35);
        expect(round.most.speed).toBeLessThanOrEqual(60.01);
        // It passes everything first, without a stop.
        const passed = round.heads.slice(0, 27_000).filter((_, i) => i % 67 === 0);
        for (let pan = -160; pan <= 160; pan += 5)
          for (const tilt of [-5, 0, 10, 20, 30])
            expect(
              passed.filter(
                (head) => Math.abs(head.pan - pan) <= 23 && Math.abs(head.tilt - tilt) <= 16,
              ).length,
            ).toBeGreaterThan(0);
        // Then it stops all around the room at the height of a sitting person.
        // Far from the start, the time can run out before the last view at the very end.
        for (let pan = -140; pan <= 140; pan += 5)
          expect(
            [start, ...round.stops].some(
              (stop) => Math.abs(stop.pan - pan) <= 23 && Math.abs(stop.tilt) <= 16,
            ),
          ).toBe(true);
      }
  });

  test("looks up and down in front before it goes around the room", () => {
    for (const zoom of [1, 1.5])
      for (const last of [undefined, { pan: -6, tilt: -7 }]) {
        const { heads } = simulate({
          start: { pan: 50, tilt: -2 },
          zoom,
          ...(last ? { last } : {}),
        });
        const middle = last?.pan ?? 0;
        const there = heads.findIndex(({ pan }) => Math.abs(pan - middle) < 10);
        const beyond = heads.findIndex(({ pan }, i) => i > there && Math.abs(pan - middle) > 55);
        const front = heads.slice(there, beyond).filter((_, i) => i % 67 === 0);
        for (const pan of [middle - 40, middle, middle + 40])
          for (const tilt of [-10, 0, 10, 20, 30])
            expect(
              front.some(
                (stop) =>
                  Math.abs(stop.pan - pan) * zoom <= 23 && Math.abs(stop.tilt - tilt) * zoom <= 16,
              ),
            ).toBe(true);
      }
  });

  test("finds someone standing in front of a head that looks away", () => {
    // From a real round. It took 23 s, first around the room at the height of a sitting person.
    const people = [{ pan: -16, tilt: 18, owner: true }];
    const start = { pan: 50, tilt: -2 };
    for (const last of [undefined, { pan: -6, tilt: -7 }]) {
      const found = simulate({ start, people, ...(last ? { last } : {}) });
      expect(found.end).toBe("found");
      expect(found.seconds).toBeLessThan(6);
    }
  });

  test("looks up at a cut-off face that it only saw on the way", () => {
    const person = { pan: 100, tilt: 12, owner: true, glimpsed: true };
    const found = simulate({ people: [person] });
    expect(found.end).toBe("found");
    const next = found.stops.at(-1)!;
    expect(Math.abs(next.pan - person.pan)).toBeLessThan(23);
    // It goes there next, not in the row above, which comes after the other side of the room.
    expect(found.stops.some(({ pan }) => pan < -45)).toBe(false);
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
    for (const [pan, tilt] of [
      [52, 6],
      [-90, 0],
      [18, 20],
      [130, 22],
    ] as const) {
      const guest = simulate({ people: [{ pan, tilt, owner: false }] });
      expect(guest.end).toBe("over");
      // It stops only where it would look in an empty room too.
      expect(guest.stops.length).toBeGreaterThan(5);
      for (const stop of guest.stops.slice(0, -1)) {
        expect([-145, -120, -80, -40, 0, 40, 80, 120, 145]).toContain(stop.pan);
        expect([-5, 20]).toContain(stop.tilt);
      }
      expect(guest.seconds).toBeLessThan(60);
    }
  });

  test("looks once at a guest it passes", () => {
    const guests = [];
    for (let pan = -120; pan <= 120; pan += 12)
      for (const tilt of [-4, 4, 10, 16, 24]) {
        const { stops } = simulate({ people: [{ pan, tilt, owner: false }] });
        const again = stops.filter((stop, i) => {
          const same = (other: HeadAngles) =>
            Math.abs(other.pan - stop.pan) < 5 && Math.abs(other.tilt - stop.tilt) < 5;
          return stops.slice(0, i).some(same) && (stop.pan !== 0 || stop.tilt !== 0);
        });
        if (again.length) guests.push({ pan, tilt, again });
      }
    expect(guests).toEqual([]);
  });

  test("gives a guest at the last view it passes one look, not two in a row", () => {
    const { heads } = simulate({ people: [{ pan: 140, tilt: 20, owner: false }] });
    let since = 0;
    const looks = heads.map((head, i) => {
      const from = heads[since]!;
      if (Math.max(Math.abs(head.pan - from.pan), Math.abs(head.tilt - from.tilt)) > 1) since = i;
      return i - since;
    });
    expect(Math.max(...looks)).toBeLessThan(2500);
  });

  test("finds a face that a turning camera does not see", () => {
    for (const pan of [-110, -40, 30, 90])
      expect(simulate({ blurred: true, people: [{ pan, tilt: 5, owner: true }] }).end).toBe(
        "found",
      );
  });

  test("one match by chance is not enough", () => {
    const people = [{ pan: 52, tilt: 6, owner: true, matches: 1 }];
    expect(simulate({ people }).end).toBe("over");
  });

  test("the same picture reported twice is one match", () => {
    const search = createOwnerSearch({ start: { pan: 0, tilt: 0 }, now: 0, magnification: 1 });
    let now = 0;
    for (; now < 1_500; now += 30) {
      search.look(now, [{ xMin: 0.4, xMax: 0.6, yMin: 0.3, yMax: 0.5 }]);
      const goal = search.step(now);
      search.measured("pan", now, goal.pan);
      search.measured("tilt", now, goal.tilt);
    }
    // The page turns its clock into wall time for every report, which is not exact.
    const match = (at: number) =>
      search.match(at, {
        box: { xMin: 0.4, xMax: 0.6, yMin: 0.3, yMax: 0.5 },
        capturedAtMs: at,
      });
    expect(match(now)).toBe(false);
    expect(match(now + 0.4)).toBe(false);
    expect(match(now + 480)).toBe(true);
  });

  test("looks up at a face that the edge of the picture cuts off", () => {
    // Seen on a real PIXY: it began at -10, and the owner stood in front of it.
    const people = [{ pan: -5, tilt: 8, owner: true }];
    const found = simulate({ start: { pan: 0, tilt: -10 }, people, sawAtStart: true });
    expect(found.end).toBe("found");
    expect(found.seconds).toBeLessThan(2);

    const further = simulate({
      start: { pan: 0, tilt: -10 },
      people: [{ pan: 85, tilt: 8, owner: true }],
    });
    expect(further.end).toBe("found");
    expect(further.seconds).toBeLessThan(simulate({ start: { pan: 0, tilt: -10 } }).seconds / 2);
  });

  test("turns back to an owner who matched while it turned past them", () => {
    const missed: unknown[] = [];
    for (let pan = -140; pan <= 140; pan += 7)
      for (const tilt of [-4, 8])
        for (const readbackMs of [20, 140]) {
          const people = [{ pan, tilt, owner: true, onTheWay: true }];
          const found = simulate({ people, readbackMs });
          if (found.end !== "found" || Math.abs(found.head.pan - pan) > 23)
            missed.push({ pan, tilt, readbackMs, end: found.end, at: found.head.pan });
        }
    expect(missed).toEqual([]);
  });

  test("chance matches on the way delay it only once for each place", () => {
    const guest = { pan: 27, tilt: 0, owner: true, matches: 1, onTheWay: true };
    const people = [guest, { pan: -120, tilt: 0, owner: true }];
    const found = simulate({ people });
    expect(found.end).toBe("found");
    expect(found.head.pan).toBeLessThan(-97);
    const round = simulate({ people: [guest] });
    expect(round.end).toBe("over");
    const near = round.stops.filter(({ pan }) => Math.abs(pan - guest.pan) < 10);
    expect(near.length).toBeLessThan(2);
  });

  test("a hand that holds the camera while it turns back to a match ends it", () => {
    const people = [{ pan: -20, tilt: 0, owner: true, onTheWay: true, from: 1.5 }];
    expect(simulate({ people }).end).toBe("found");
    for (const heldFrom of [1.8, 2.1])
      for (const readbackMs of [20, 140])
        expect(simulate({ people, heldFrom, readbackMs }).end).toBe("unexpected");
  });

  test("a whole face right below the edge is not cut off", () => {
    const face = { xMin: 0.4, xMax: 0.5, yMin: 0.0144, yMax: 0.2 };
    expect(cutOffFace([face])).toBeUndefined();
    expect(cutOffFace([{ ...face, yMin: 0.7, yMax: 0.986 }])).toBeUndefined();
    expect(cutOffFace([{ ...face, yMin: 0 }])).toBeDefined();
    expect(cutOffFace([{ ...face, yMin: 0.7, yMax: 1 }])).toBeDefined();
  });

  test("a cut-off guest waits until the whole face beside them is compared", () => {
    const people = [
      { pan: -35, tilt: 0, owner: true, onTheWay: true },
      { pan: -55, tilt: 15, owner: false },
    ];
    for (const readbackMs of [20, 140]) {
      const found = simulate({ people, readbackMs });
      expect(found.end).toBe("found");
      expect(found.seconds).toBeLessThan(5);
    }
  });

  test("a face cut off at the bottom does not take it below the views of a round", () => {
    const people = [{ pan: 0, tilt: -28, owner: false }];
    for (const tilt of [-10, 0])
      for (const stop of simulate({ start: { pan: 0, tilt }, people, sawAtStart: true }).stops)
        expect(stop.tilt).toBeGreaterThanOrEqual(-10);
  });

  test("does not drive past a match in the last moments", () => {
    const missed: unknown[] = [];
    let late = 0;
    for (const zoom of [1.5, 2])
      for (const again of [undefined, { seat: { pan: 0, tilt: 0 }, left: { pan: 1, tilt: 0 } }])
        for (const pan of [-40, 25, 60])
          for (let from = again ? 8 : 52; from < (again ? 11 : 56); from += 0.5) {
            const people = [{ pan, tilt: 0, owner: true, onTheWay: true, from }];
            const start = { pan: again ? 20 : 0, tilt: 0 };
            const round = simulate({ people, start, zoom, ...(again ? { again } : {}) });
            expect(round.seconds).toBeLessThanOrEqual(again ? 14.1 : 60.1);
            late += Number(round.matchedAt! > (again ? 10 : 54));
            const inView = Math.abs(round.head.pan - pan) < 23 / zoom;
            // Going there, looking and coming back has to fit into the time that is left.
            if (again && round.matchedAt! > 10.4) continue;
            if (round.matchedAt && round.end !== "found" && !inView)
              missed.push({
                zoom,
                again: !!again,
                pan,
                from,
                at: round.matchedAt,
                end: round.seconds,
              });
          }
    expect(missed).toEqual([]);
    expect(late).toBeGreaterThan(5);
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
    // It is pushed after 5 s, faster than its motors can turn it.
    for (const push of [20, -20]) {
      const pushed = simulate({ push });
      expect(pushed.end).toBe("unexpected");
      expect(pushed.seconds).toBeLessThan(5.5);
    }
    // A small push in the same moment only shows once the head rests.
    expect(simulate({ push: 9 }).end).toBe("unexpected");
    for (const heldFrom of [0.5, 2, 5, 9, 13]) {
      const held = simulate({ heldFrom });
      expect(held.end).toBe("unexpected");
      expect(held.seconds - heldFrom).toBeLessThan(4);
    }
  });

  test("a hand that holds the head for a moment on a way it knows ends it", () => {
    for (const heldFrom of [8, 9.5, 12.5, 14, 15.5]) {
      const held = simulate({ heldFrom, heldUntil: heldFrom + 1.3 });
      expect(held.end).toBe("unexpected");
      expect(held.seconds - heldFrom).toBeLessThan(1.3);
    }
  });

  test("stops once for a guest between two views, also with late angles", () => {
    const owner = { pan: -110, tilt: 0, owner: true };
    for (const readbackMs of [20, 140])
      for (const pan of [57, 60, 63]) {
        const people = [{ pan, tilt: 5, owner: false }, owner];
        const found = simulate({ readbackMs, people });
        expect(found.end).toBe("found");
        expect(found.stops.filter((stop) => stop.pan > 0).length).toBe(1);
      }
  });

  test("finds a face near the edge of what it passes", () => {
    for (const [options, owner, seconds] of [
      // Zoomed in, the view that shows them is not the one that would centre them.
      [{ zoom: 3, start: { pan: -60, tilt: -10 }, last: { pan: 0, tilt: 11 } }, [0, 7], 5],
      [{ zoom: 3, start: { pan: -60, tilt: -10 }, last: { pan: 0, tilt: 12 } }, [0, 6], 5],
      // Only the top of the face is in the lowest view.
      [{ start: { pan: 50, tilt: -10 } }, [0, -22], 5],
      [{ zoom: 1.1, start: { pan: 50, tilt: -10 } }, [0, -22], 5],
      [{ zoom: 1.3, start: { pan: 50, tilt: -10 } }, [0, -22], 5],
      // High up in front, before it goes around the room.
      [{ zoom: 1.5 }, [0, 35], 6],
      [{ zoom: 1.1 }, [0, 35], 6],
    ] as const) {
      const people = [{ pan: owner[0], tilt: owner[1], owner: true }];
      const found = simulate({ ...options, people });
      expect(found.end).toBe("found");
      expect(found.seconds).toBeLessThan(seconds);
    }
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
      expect(round.seconds).toBeLessThan(59);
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

  test("a head that cannot look up still finds everybody it can see", () => {
    for (const ceiling of [0, 5, 8])
      for (const blurred of [false, true])
        for (const pan of [-90, -40, 30, 75]) {
          const people = [{ pan, tilt: ceiling + 13, owner: true }];
          const last = { pan: -6, tilt: -7 };
          const start = { pan: 50, tilt: -2 };
          expect(simulate({ start, last, ceiling, blurred, people }).end).toBe("found");
        }
    const round = simulate({ ceiling: 0 });
    expect(round.end).toBe("over");
    expect(round.pushedMs).toBeLessThan(1_500);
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

  test("still looks beside the seat after it looked at a cut-off guest", () => {
    const again = { seat: { pan: 0, tilt: -8 }, left: { pan: 0, tilt: 1 } };
    const guest = { pan: 38, tilt: -8, owner: false };
    const people = [guest, { pan: 55, tilt: -8, owner: true, from: 5 }];
    expect(simulate({ start: { pan: 21, tilt: -4 }, again, people }).end).toBe("found");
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
