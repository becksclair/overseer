import { describe, expect, test } from "bun:test";
import type { HeadAngles } from "@overseer/camera-vision";
import { createCameraFollow, type OwnerSighting } from "./camera-follow.ts";

const CAMERA = "camera-1";
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

/** A Cam Kontrol with a PIXY behind it, on a clock the test moves. */
function fixture() {
  let now = 1_000_000;
  let sleeping: { at: number; done: () => void }[] = [];
  const log: string[] = [];
  const states: string[] = [];
  const app = {
    allowed: true,
    allowedMs: 0,
    sharing: true,
    session: "share-1",
    canFollow: true,
    inspecting: false,
    moving: false,
    mode: "tracking",
    lease: undefined as string | undefined,
    ended: "stopped",
    leases: 0,
    pan: 0,
    tilt: 0,
    beginMs: 0,
    refuseBegin: undefined as string | undefined,
    silent: false,
    stopping: false,
    lose(reason: string) {
      app.lease = undefined;
      app.ended = reason;
    },
  };
  const sleep = (ms: number) => new Promise<void>((done) => sleeping.push({ at: now + ms, done }));
  const angles = () => ({
    pan: app.pan,
    pan_age_ms: 10,
    tilt: app.tilt,
    tilt_age_ms: 10,
    magnification: 1,
  });
  const places: HeadAngles[] = [];
  const follow = createCameraFollow({
    now: () => now,
    place: { read: async () => places.at(-1), write: (place) => void places.push(place) },
    sleep,
    async allowed() {
      if (app.allowedMs) await sleep(app.allowedMs);
      return app.allowed;
    },
    onState: (_id, state, takenOver) => {
      states.push(takenOver ? `${state} by hand` : state);
    },
    async request(body) {
      if (body.op !== "status" && body.action !== "aim") log.push(body.action!);
      if (app.silent) throw Error("silent");
      if (body.op === "status")
        return {
          ok: true,
          sharing: app.sharing,
          session: app.session,
          can_follow: app.canFollow,
          inspecting: app.inspecting,
          moving: app.moving,
        };
      if (app.stopping)
        return { ok: false, error: "stop not confirmed; retry stop or use local controls" };
      if (body.session !== app.session) return { ok: false, error: "session mismatch" };
      if (body.action === "begin") {
        if (app.beginMs) await sleep(app.beginMs);
        if (app.refuseBegin) return { ok: false, error: app.refuseBegin };
        const { mode } = app;
        app.mode = "standard";
        app.lease = `lease-${++app.leases}`;
        return { ok: true, mode, follow: app.lease, ...angles() };
      }
      if (body.follow !== app.lease || !app.lease)
        return { ok: false, error: `follow ended: ${app.ended}` };
      if (body.action === "aim") {
        if (body.pan === undefined) return { ok: true, ...angles() };
        log.push("aim");
        app.pan = Number(body.pan);
        app.tilt = Number(body.tilt);
        return { ok: true, ...angles() };
      }
      app.lose("stopped");
      if (body.action === "tracking") app.mode = "tracking";
      return { ok: true };
    },
  });
  async function pass(
    ms: number,
    look?: () => OwnerSighting | null | undefined,
    faces?: () => number | OwnerSighting["box"][],
  ) {
    const end = now + ms;
    while (now < end) {
      now += 10;
      const due = sleeping.filter(({ at }) => at <= now);
      sleeping = sleeping.filter(({ at }) => at > now);
      for (const { done } of due) done();
      await flush();
      if (look && now % 70 === 0) {
        const seen = look();
        if (seen !== undefined) follow.see(CAMERA, seen);
        await flush();
      }
      if (faces && now % 70 === 0) {
        const seen = faces();
        const middle = { xMin: 0.43, xMax: 0.57, yMin: 0.3, yMax: 0.55 };
        const boxes = typeof seen === "number" ? Array.from({ length: seen }, () => middle) : seen;
        follow.look(CAMERA, { capturedAtMs: now - 80, faces: boxes });
        await flush();
      }
    }
  }
  const at = (x: number) => () => ({
    box: { xMin: x - 0.07, xMax: x + 0.07, yMin: 0.3, yMax: 0.55 },
    capturedAtMs: now - 80,
    verifiedAtMs: now - 80,
  });
  const open = (callId = "call-1") =>
    follow.open({ cameraId: CAMERA, callId, share: () => (app.sharing ? "share-1" : undefined) });
  const aims = () => log.filter((entry) => entry === "aim").length;
  const orders = () => log.filter((entry) => entry !== "aim");
  return { follow, app, log, states, places, pass, at, open, aims, orders };
}

async function following(set = fixture()) {
  set.open();
  await set.pass(1_000, set.at(0.5));
  expect(set.states.at(-1)).toBe("following");
  return set;
}

describe("taking over", () => {
  test("waits for a match, then follows and gives Tracking back at the end of the call", async () => {
    const f = fixture();
    f.open();
    await f.pass(2_000);
    expect(f.orders()).toEqual([]);
    expect(f.app.mode).toBe("tracking");
    await f.pass(1_500, f.at(0.75));
    expect(f.states).toEqual(["ready", "following"]);
    expect(f.app.pan).toBeLessThan(-5);
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "tracking"]);
    expect(f.app.mode).toBe("tracking");
    const sent = f.aims();
    await f.pass(1_000, f.at(0.9));
    expect(f.aims()).toBe(sent);
  });

  test("leaves a camera that was in Standard in Standard", async () => {
    const f = fixture();
    f.app.mode = "standard";
    await following(f);
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "end"]);
  });

  test("never starts without permission, the feature or the same live share", async () => {
    for (const change of [
      { allowed: false },
      { canFollow: false },
      { session: "share-2" },
      { sharing: false },
      { inspecting: true },
      { moving: true },
    ]) {
      const f = fixture();
      Object.assign(f.app, change);
      f.open();
      await f.pass(3_000, f.at(0.7));
      expect(f.orders(), JSON.stringify(change)).toEqual([]);
    }
  });

  test("a match from before the camera was free does not count", async () => {
    const f = fixture();
    const old = f.at(0.5)();
    f.open();
    await f.pass(1_000, () => old);
    expect(f.orders()).toEqual([]);
  });
});

describe("holding still", () => {
  test("a lost match keeps the lease and stops the head", async () => {
    const f = await following();
    await f.pass(300, f.at(0.7));
    const lost = f.app.pan;
    f.follow.see(CAMERA, null);
    // They were on their way out. The head finishes that within 0.9 s and 20 degrees.
    await f.pass(1_000);
    const { pan } = f.app;
    expect(Math.abs(pan - lost)).toBeLessThan(20);
    await f.pass(3_000);
    expect(f.app.pan).toBe(pan);
    expect(f.states.at(-1)).toBe("following");
    await f.pass(1_000, f.at(0.8));
    expect(f.app.pan).toBeLessThan(pan - 3);
  });

  test("a silent page stops the head too", async () => {
    const f = await following();
    await f.pass(200, f.at(0.8));
    await f.pass(400);
    const { pan } = f.app;
    await f.pass(2_000);
    expect(f.app.pan).toBe(pan);
  });
});

describe("letting go", () => {
  test("an inspection suspends following until it is over and the owner is seen again", async () => {
    const f = await following();
    f.app.lose("inspection");
    f.app.inspecting = true;
    await f.pass(3_000, f.at(0.7));
    expect(f.orders()).toEqual(["begin"]);
    expect(f.states.at(-1)).toBe("ready");
    f.app.inspecting = false;
    f.app.moving = true;
    await f.pass(1_000, f.at(0.7));
    expect(f.orders()).toEqual(["begin"]);
    f.app.moving = false;
    await f.pass(2_000, f.at(0.7));
    expect(f.states.at(-1)).toBe("following");
    // The inspection gave Standard back, but the owner's own mode was Tracking.
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "begin", "tracking"]);
  });

  test("ending the call during an inspection leaves the camera alone", async () => {
    const f = await following();
    f.app.lose("inspection");
    f.app.inspecting = true;
    await f.pass(500, f.at(0.7));
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin"]);
  });

  for (const reason of ["local control", "stopped"])
    test(`${reason} in Cam Kontrol pauses following for the whole call`, async () => {
      const f = await following();
      f.app.lose(reason);
      await f.pass(3_000, f.at(0.8));
      expect(f.states.at(-1)).toBe("paused by hand");
      await f.follow.close(CAMERA, "interrupted");
      f.open();
      await f.pass(3_000, f.at(0.8));
      expect(f.orders()).toEqual(["begin"]);
      await f.follow.close(CAMERA, "call-ended");
      expect(f.orders()).toEqual(["begin"]);
      f.open("call-2");
      await f.pass(1_000, f.at(0.5));
      expect(f.orders()).toEqual(["begin", "begin"]);
    });

  test("a person who takes over during an inspection is respected", async () => {
    const f = await following();
    f.app.lose("inspection");
    f.app.inspecting = true;
    await f.pass(1_000, f.at(0.7));
    f.app.lose("local control");
    f.app.inspecting = false;
    await f.pass(3_000, f.at(0.7));
    expect(f.orders()).toEqual(["begin"]);
    expect(f.states.at(-1)).toBe("paused by hand");
  });

  test("a Stop that Cam Kontrol is still confirming pauses following", async () => {
    const f = await following();
    f.app.stopping = true;
    await f.pass(300, f.at(0.8));
    f.app.stopping = false;
    f.app.lose("stopped");
    await f.pass(5_000, f.at(0.8));
    expect(f.orders()).toEqual(["begin"]);
    expect(f.states.at(-1)).toBe("paused by hand");
  });

  for (const [name, stop] of [
    ["Follow", (f: ReturnType<typeof fixture>) => f.follow.set(CAMERA, false)],
    ["the Settings switch", (f: ReturnType<typeof fixture>) => f.follow.enable(false)],
  ] as const)
    test(`${name} turned off while the camera changes mode drops that takeover`, async () => {
      for (const again of [false, true]) {
        const f = fixture();
        f.app.beginMs = 800;
        f.open();
        await f.pass(400, f.at(0.7));
        expect(f.orders()).toEqual(["begin"]);
        void stop(f);
        if (again) {
          await f.follow.set(CAMERA, true);
          await f.follow.enable(true);
          await f.pass(600);
          expect(f.states).not.toContain("following");
        } else void f.follow.close(CAMERA, "call-ended");
        await f.pass(1_000);
        expect(f.orders()).toEqual(["begin", "end"]);
        expect(f.app.mode).toBe("standard");
      }
    });

  test("a person who takes over while Overseer starts is respected", async () => {
    const f = fixture();
    f.app.refuseBegin = "follow ended: local control";
    f.open();
    await f.pass(3_000, f.at(0.7));
    expect(f.orders()).toEqual(["begin"]);
    expect(f.states.at(-1)).toBe("paused by hand");
  });

  test("resuming starts over from the mode the camera has now", async () => {
    const f = await following();
    await f.follow.set(CAMERA, false);
    expect(f.orders()).toEqual(["begin", "end"]);
    expect(f.states.at(-1)).toBe("paused");
    await f.pass(2_000, f.at(0.8));
    expect(f.orders()).toEqual(["begin", "end"]);
    await f.follow.set(CAMERA, true);
    expect(f.orders()).toEqual(["begin", "end"]);
    await f.pass(1_000, f.at(0.5));
    expect(f.states.at(-1)).toBe("following");
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "end", "begin", "end"]);
    expect(f.app.mode).toBe("standard");
  });

  test("turning the camera off by hand keeps following off when it comes back", async () => {
    const f = await following();
    await f.follow.close(CAMERA, "user");
    expect(f.app.mode).toBe("standard");
    f.open();
    await f.pass(2_000, f.at(0.8));
    expect(f.states.at(-1)).toBe("paused");
    expect(f.orders()).toEqual(["begin", "end"]);
  });

  test("turning the camera off before the owner was seen keeps following off too", async () => {
    const f = fixture();
    f.open();
    await f.follow.close(CAMERA, "user");
    f.open();
    await f.pass(2_000, f.at(0.8));
    expect(f.orders()).toEqual([]);
    expect(f.states).toEqual(["paused"]);

    const other = fixture();
    other.app.canFollow = false;
    other.open();
    await other.follow.close(CAMERA, "user");
    other.open();
    await other.pass(2_000, other.at(0.8));
    expect(other.states).toEqual(["unavailable"]);
  });

  test("only a normal end gives Tracking back", async () => {
    for (const reason of ["expired", "unavailable"]) {
      const f = await following();
      f.app.lose(reason);
      await f.pass(5_000, f.at(0.5));
      expect(f.states.at(-1), reason).toBe("following");
      await f.follow.close(CAMERA, "call-ended");
      expect(f.app.mode, reason).toBe("standard");
    }
    const f = await following();
    await f.follow.close(CAMERA, "interrupted");
    expect(f.app.mode).toBe("standard");
  });

  test("the end of the call while the camera changes mode still lets go", async () => {
    for (const [end, mode] of [
      ["call-ended", "tracking"],
      ["user", "standard"],
      ["interrupted", "standard"],
    ] as const) {
      const f = fixture();
      f.app.beginMs = 800;
      f.open();
      await f.pass(400, f.at(0.7));
      expect(f.orders()).toEqual(["begin"]);
      void f.follow.close(CAMERA, end);
      await f.pass(2_000, f.at(0.7));
      expect(f.app.lease, end).toBeUndefined();
      expect(f.app.mode, end).toBe(mode);
      expect(f.aims(), end).toBe(0);
    }
  });

  test("the Settings switch and a withdrawn permission stop the motors", async () => {
    const off = await following();
    await off.follow.enable(false);
    await off.pass(3_000, off.at(0.8));
    expect(off.orders()).toEqual(["begin", "end"]);
    expect(off.app.mode).toBe("standard");
    await off.follow.enable(true);
    await off.pass(1_000, off.at(0.5));
    expect(off.states.at(-1)).toBe("following");

    const revoked = await following();
    revoked.app.allowed = false;
    await revoked.pass(11_000, revoked.at(0.5));
    expect(revoked.states.at(-1)).toBe("unavailable");
    expect(revoked.app.lease).toBeUndefined();

    const ended = await following();
    ended.app.allowed = false;
    await ended.follow.close(CAMERA, "call-ended");
    expect(ended.orders()).toEqual(["begin", "end"]);
  });

  test("a slow permission check does not bring Follow back after Settings turned it off", async () => {
    const f = fixture();
    f.open();
    await f.follow.close(CAMERA, "user");
    f.app.allowedMs = 500;
    f.open();
    await f.pass(200, f.at(0.5));
    await f.follow.enable(false);
    await f.pass(2_000, f.at(0.5));
    expect(f.states).toEqual(["unavailable"]);
    await f.follow.enable(true);
    await f.pass(2_000, f.at(0.5));
    expect(f.states).toEqual(["unavailable", "paused"]);
  });

  test("a head moved by something else counts as a takeover", async () => {
    const f = await following();
    await f.pass(2_000);
    // The motors report an angle Overseer never asked for.
    Object.defineProperty(f.app, "pan", { get: () => 20, set: () => {} });
    await f.pass(2_000);
    expect(f.states.at(-1)).toBe("paused by hand");
    expect(f.orders()).toEqual(["begin", "end"]);
  });

  test("Cam Kontrol going silent ends it without a second try at the motors", async () => {
    const f = await following();
    f.app.silent = true;
    const sent = f.aims();
    await f.pass(2_000, f.at(0.8));
    expect(f.aims()).toBe(sent);
    expect(f.states.at(-1)).toBe("ready");
  });
});

const nobody = () => 0;
/** The owner sits at this bearing. Comparisons are half a second apart. */
function sitting(f: ReturnType<typeof fixture>, bearing: number) {
  const near = () => Math.abs(f.app.pan - bearing) < 20;
  const at = () => f.at(0.5 - (bearing - f.app.pan) / 51.2)();
  let compared = -Infinity;
  let verified = 0;
  let looks = 0;
  return {
    see: () => {
      looks++;
      const sighting = at();
      if (!near()) {
        verified = 0;
        return undefined;
      }
      if (looks - compared > 7) {
        compared = looks;
        verified = sighting.capturedAtMs;
      }
      return verified ? { ...sighting, verifiedAtMs: verified, strongAtMs: verified } : undefined;
    },
    faces: () => (near() ? [at().box] : []),
  };
}

async function searching(set = fixture()) {
  set.open();
  await set.pass(3_500, undefined, nobody);
  expect(set.states).toEqual(["ready", "searching"]);
  expect(set.follow.searching(CAMERA)).toBe(true);
  expect(set.orders()).toEqual(["begin"]);
  expect(Math.max(Math.abs(set.app.pan), Math.abs(set.app.tilt))).toBeGreaterThan(5);
  return set;
}

describe("looking for the owner at the start of a call", () => {
  test("turns, finds them, follows with the same lease and remembers the place", async () => {
    const f = fixture();
    const owner = sitting(f, 80);
    f.open();
    await f.pass(900, undefined, nobody);
    expect(f.orders()).toEqual([]);
    await f.pass(15_000, owner.see, owner.faces);
    expect(f.states).toEqual(["ready", "searching", "following"]);
    expect(f.follow.searching(CAMERA)).toBe(false);
    expect(f.orders()).toEqual(["begin"]);
    const found = f.app.pan;
    expect(Math.abs(found - 80)).toBeLessThan(20);

    // Losing them later is no reason to look around again.
    f.follow.see(CAMERA, null);
    await f.pass(10_000, undefined, nobody);
    expect(f.app.pan).toBeCloseTo(found, 0);
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "tracking"]);
    expect(f.places.at(-1)!.pan).toBeCloseTo(found, 0);

    f.app.pan = 0;
    f.open("call-2");
    let nearest = Infinity;
    for (let i = 0; i < 38; i++) {
      await f.pass(100, undefined, nobody);
      nearest = Math.min(nearest, Math.abs(f.app.pan - found));
    }
    expect(nearest).toBeLessThan(5);
  });

  test("looks up at a face that the top of the picture cuts off", async () => {
    const f = fixture();
    f.open();
    const cut = { xMin: 0.5, xMax: 0.6, yMin: 0, yMax: 0.13 };
    for (let i = 0; i < 80 && f.app.tilt < 10; i++) {
      f.follow.look(CAMERA, { capturedAtMs: 1_000_000 + i * 70, faces: [cut] });
      await f.pass(70);
    }
    expect(f.states).toEqual(["ready", "searching"]);
    expect(f.app.tilt).toBeGreaterThan(10);
    expect(Math.abs(f.app.pan)).toBeLessThan(5);
  });

  test("looks around once, comes back and gives Tracking back", async () => {
    const f = await searching();
    await f.pass(45_000, undefined, nobody);
    expect(f.states).toEqual(["ready", "searching", "unfound"]);
    expect(f.orders()).toEqual(["begin", "tracking"]);
    expect(f.app.pan).toBeCloseTo(0, 1);
    const sent = f.aims();
    await f.pass(20_000, undefined, nobody);
    expect(f.aims()).toBe(sent);

    // A camera that restarts in the same call does not start over. Follow does.
    await f.follow.close(CAMERA, "interrupted");
    f.open();
    await f.pass(10_000, undefined, nobody);
    expect(f.aims()).toBe(sent);
  });

  test("a cable that stops the head on the way does not end it", async () => {
    const f = fixture();
    // Seen on a real PIXY: it starts at 84.6, and its head stops at 97.3.
    let pan = 84.6;
    Object.defineProperty(f.app, "pan", {
      get: () => pan,
      set: (goal: number) => {
        pan = Math.min(goal, 97.3);
      },
    });
    const owner = sitting(f, 0);
    f.open();
    await f.pass(20_000, owner.see, owner.faces);
    expect(f.states).toEqual(["ready", "searching", "following"]);
    expect(f.orders()).toEqual(["begin"]);
  });

  test("following keeps to the side that the search found free", async () => {
    const f = fixture();
    let pan = 0;
    let furthest = 0;
    Object.defineProperty(f.app, "pan", {
      get: () => pan,
      set: (goal: number) => {
        if (f.states.at(-1) === "following") furthest = Math.max(furthest, goal);
        pan = Math.min(goal, 97.3);
      },
    });
    const owner = sitting(f, 112);
    f.open();
    await f.pass(20_000, owner.see, owner.faces);
    expect(f.states.at(-1)).toBe("following");
    await f.pass(2_000, f.at(0.2));
    expect(f.states.at(-1)).toBe("following");
    expect(furthest).toBeLessThan(98);
  });

  test("one picture without the face does not start it", async () => {
    const f = fixture();
    f.open();
    await f.pass(1_100, undefined, () => 1);
    await f.pass(140, undefined, nobody);
    await f.pass(1_400, undefined, () => 1);
    expect(f.states).toEqual(["ready"]);
    await f.pass(1_300, undefined, nobody);
    expect(f.states).toEqual(["ready", "searching"]);
  });

  test("weak matches do not end it", async () => {
    const f = fixture();
    const owner = sitting(f, 80);
    f.open();
    const weak = () => {
      const sighting = owner.see();
      return sighting && { ...sighting, strongAtMs: undefined };
    };
    await f.pass(60_000, weak, owner.faces);
    expect(f.states.slice(0, 3)).toEqual(["ready", "searching", "unfound"]);
  });

  test("whatever ends following in the last moment of a round keeps Tracking off", async () => {
    for (const [stop, state] of [
      [(f) => void f.follow.set(CAMERA, false), "paused"],
      [(f) => void f.follow.enable(false), "unavailable"],
      [(f) => void f.follow.close(CAMERA, "interrupted"), "searching"],
      [(f) => f.app.lose("local control"), "paused by hand"],
    ] as [(f: ReturnType<typeof fixture>) => void, string][]) {
      const f = await searching();
      f.app.allowedMs = 5_000;
      for (let i = 0; i < 60 && Math.abs(f.app.pan) > 0.01; i++)
        await f.pass(1_000, undefined, nobody);
      while (f.aims() < 3 || Math.abs(f.app.pan) > 0.01) await f.pass(100, undefined, nobody);
      await f.pass(500, undefined, nobody);
      expect(f.states.at(-1)).toBe("searching");
      stop(f);
      await f.pass(10_000, undefined, nobody);
      expect([f.states.at(-1), f.app.mode]).toEqual([state, "standard"]);
      expect(f.orders()).not.toContain("tracking");
    }
  });

  test("a picture taken during a search stays held when it arrives later", async () => {
    const f = await searching();
    const now = () => f.at(0.5)().capturedAtMs + 80;
    const during = now();
    expect(f.follow.held(during)).toBe(true);
    await f.follow.set(CAMERA, false);
    expect(f.follow.held(during)).toBe(true);
    expect(f.follow.held(now() + 1)).toBe(false);
  });

  test("clearing the face profile ends it and forgets the place", async () => {
    const f = fixture();
    f.open();
    await f.pass(1_000, f.at(0.5));
    expect(f.states.at(-1)).toBe("following");
    await f.follow.forget();
    await f.pass(1_000);
    expect(f.places).toEqual([]);
    expect([f.states.at(-1), f.app.lease]).toEqual(["unavailable", undefined]);

    // The page reports matches with the old profile until it has loaded the change.
    const orders = f.orders();
    await f.pass(10_000, f.at(0.5), () => 1);
    expect([f.states.at(-1), f.orders()]).toEqual(["unavailable", orders]);
    f.follow.enrolled();
    await f.pass(5_000, f.at(0.5), () => 1);
    expect(f.states.at(-1)).toBe("following");
  });

  test("clearing the face profile while a takeover fails does not offer Follow", async () => {
    const f = fixture();
    f.app.beginMs = 1_000;
    f.app.refuseBegin = "camera busy";
    f.open();
    await f.pass(1_300, undefined, nobody);
    expect(f.states.at(-1)).toBe("searching");
    await f.follow.forget();
    await f.pass(5_000, undefined, nobody);
    expect(f.states.at(-1)).toBe("unavailable");
  });

  test("a camera that restarts out of sight of the owner still offers Follow", async () => {
    const f = await searching();
    await f.pass(45_000, undefined, nobody);
    await f.follow.close(CAMERA, "interrupted");
    f.states.length = 0;
    f.open();
    await f.pass(5_000, undefined, nobody);
    expect(f.states).toEqual(["ready"]);

    await f.follow.set(CAMERA, false);
    await f.follow.close(CAMERA, "interrupted");
    f.states.length = 0;
    f.open();
    await f.pass(5_000, undefined, nobody);
    expect(f.states).toEqual(["paused"]);
    await f.follow.set(CAMERA, true);
    await f.pass(4_000, undefined, nobody);
    expect(f.states).toEqual(["paused", "ready", "searching"]);
  });

  test("Follow starts another round, and a match without one still follows", async () => {
    const f = await searching();
    await f.pass(45_000, undefined, nobody);
    await f.follow.set(CAMERA, true);
    await f.pass(3_500, undefined, nobody);
    expect(f.states.slice(-2)).toEqual(["ready", "searching"]);
    await f.pass(45_000, undefined, nobody);
    expect(f.states.at(-1)).toBe("unfound");
    await f.pass(1_000, f.at(0.5));
    expect(f.states.at(-1)).toBe("following");
  });

  test("a face in view gets its time to match first", async () => {
    const f = fixture();
    f.open();
    await f.pass(2_800, undefined, () => 1);
    expect(f.orders()).toEqual([]);
    await f.pass(2_000, f.at(0.5), () => 1);
    expect(f.states).toEqual(["ready", "following"]);
    f.follow.see(CAMERA, null);
    await f.pass(5_000, undefined, nobody);
    expect(f.states).toEqual(["ready", "following"]);
  });

  test("a match while the camera changes mode follows without a search", async () => {
    const f = fixture();
    f.app.beginMs = 1_000;
    f.open();
    await f.pass(1_300, undefined, nobody);
    expect(f.states.at(-1)).toBe("searching");
    await f.pass(1_500, f.at(0.5), () => 1);
    expect(f.states.at(-1)).toBe("following");
    expect(Math.abs(f.app.pan)).toBeLessThan(2);
  });

  for (const reason of ["local control", "stopped"])
    test(`${reason} in the middle of a turn ends it for the call`, async () => {
      const f = await searching();
      f.app.lose(reason);
      await f.pass(100, undefined, nobody);
      const sent = f.aims();
      await f.pass(10_000, undefined, nobody);
      expect(f.states.at(-1)).toBe("paused by hand");
      expect(f.aims()).toBe(sent);
      expect(f.app.mode).toBe("standard");
    });

  test("an inspection, the button, Settings, the end of the call and a lost share stop it", async () => {
    for (const [stop, state, mode] of [
      [(f) => f.app.lose("inspection"), "ready", "standard"],
      [(f) => void f.follow.set(CAMERA, false), "paused", "standard"],
      [(f) => void f.follow.enable(false), "unavailable", "standard"],
      [(f) => void f.follow.close(CAMERA, "call-ended"), "searching", "tracking"],
      [(f) => void f.follow.close(CAMERA, "interrupted"), "searching", "standard"],
      [(f) => void (f.app.sharing = false), "ready", "standard"],
    ] as [(f: ReturnType<typeof fixture>) => void, string, string][]) {
      const f = await searching();
      stop(f);
      await f.pass(100, undefined, nobody);
      const { pan } = f.app;
      await f.pass(10_000, undefined, nobody);
      expect([f.states.findLast((s) => s !== "unavailable" || state === s), f.app.mode]).toEqual([
        state,
        mode,
      ]);
      expect(f.app.pan).toBe(pan);
      expect(f.follow.searching(CAMERA)).toBe(false);
    }
  });

  test("never without permission or with Follow turned off", async () => {
    const off = fixture();
    off.app.allowed = false;
    off.open();
    await off.pass(10_000, undefined, nobody);
    expect(off.orders()).toEqual([]);
    expect(off.states).toEqual(["unavailable"]);

    const f = fixture();
    await f.follow.enable(false);
    f.open();
    await f.pass(10_000, undefined, nobody);
    expect(f.orders()).toEqual([]);
  });
});

/** They sit still, then go out of the picture on the side where the pan angle grows. */
async function left(inSight = false) {
  const f = await following();
  await f.pass(4_000, f.at(0.5));
  const seat = f.app.pan;
  let x = 0.5;
  await f.pass(500, () => f.at((x = Math.max(0.06, x - 0.09)))());
  f.follow.see(CAMERA, null, inSight);
  return { f, seat };
}

describe("an owner who leaves the picture during the call", () => {
  test("is looked for nearby, with the pictures held back, and followed again", async () => {
    const { f, seat } = await left();
    await f.pass(800, () => null, nobody);
    expect(f.follow.searching(CAMERA)).toBe(false);
    const owner = sitting(f, seat);
    const away = f.app.pan;
    expect(away - seat).toBeGreaterThan(5);
    let held = false;
    await f.pass(
      5_000,
      () => {
        held ||= f.follow.searching(CAMERA);
        return owner.see();
      },
      owner.faces,
    );
    expect(held).toBe(true);
    expect(f.states).toEqual(["ready", "following", "searching", "following"]);
    expect(f.orders()).toEqual(["begin"]);
    await f.follow.close(CAMERA, "call-ended");
    expect(f.orders()).toEqual(["begin", "tracking"]);
  });

  test("is not looked for forever: the camera goes back to their seat and waits", async () => {
    const { f, seat } = await left();
    await f.pass(12_000, () => null, nobody);
    expect(f.states).toEqual(["ready", "following", "searching", "following"]);
    expect(f.app.pan).toBeCloseTo(seat, 0);
    await f.pass(20_000, () => null, nobody);
    expect(f.states).toHaveLength(4);
    expect(f.app.pan).toBeCloseTo(seat, 0);
    await f.pass(2_000, f.at(0.3));
    expect(f.app.pan).toBeGreaterThan(seat + 5);
  });

  test("is not looked for while they are only covered, or out of sight in the middle", async () => {
    const { f } = await left(true);
    const { pan } = f.app;
    await f.pass(5_000, () => {
      f.follow.see(CAMERA, null, true);
      return undefined;
    });
    expect(f.states).toEqual(["ready", "following"]);
    expect(Math.abs(f.app.pan - pan)).toBeLessThan(12);

    const still = await following();
    await still.pass(5_000, () => null, nobody);
    expect(still.states).toEqual(["ready", "following"]);
  });

  test("the seat is where the first search found them, not where the camera began", async () => {
    const f = await searching();
    const owner = sitting(f, 80);
    while (f.states.at(-1) !== "following") await f.pass(500, owner.see, owner.faces);
    const found = f.app.pan;
    f.follow.see(CAMERA, { ...f.at(0.05)(), strongAtMs: 0 });
    await f.pass(12_000, () => null, nobody);
    expect(f.states.slice(-2)).toEqual(["searching", "following"]);
    expect(Math.abs(f.app.pan - found)).toBeLessThan(3);
  });

  test("a head that rested without them there does not make a new seat", async () => {
    const f = await following();
    await f.pass(4_000, f.at(0.5));
    const seat = f.app.pan;
    await f.pass(1_200, () => f.at(f.app.pan < seat + 30 ? 0.2 : 0.5)());
    expect(f.app.pan).toBeGreaterThan(seat + 15);
    f.follow.see(CAMERA, null);
    await f.pass(3_500, () => null);
    await f.pass(200, f.at(0.5));
    f.follow.see(CAMERA, f.at(0.05)());
    await f.pass(14_000, () => null, nobody);
    expect(f.states.at(-1)).toBe("following");
    expect(Math.abs(f.app.pan - seat)).toBeLessThan(3);
  });

  test("a face at the edge gets time to match first", async () => {
    const { f } = await left();
    await f.pass(
      2_200,
      () => null,
      () => 1,
    );
    expect(f.states.at(-1)).toBe("following");
    await f.pass(
      600,
      () => null,
      () => 1,
    );
    expect(f.states.at(-1)).toBe("searching");
  });

  test("Stop, a hand, Settings and the end of the call stop the round", async () => {
    for (const stop of [
      (f: Awaited<ReturnType<typeof left>>["f"]) => f.follow.set(CAMERA, false),
      (f) => f.app.lose("local control"),
      (f) => f.follow.enable(false),
      (f) => f.follow.close(CAMERA, "user"),
    ] as ((f: Awaited<ReturnType<typeof left>>["f"]) => unknown)[]) {
      const { f } = await left();
      await f.pass(1_300, () => null, nobody);
      expect(f.follow.searching(CAMERA)).toBe(true);
      void stop(f);
      await f.pass(100, undefined, nobody);
      const { pan } = f.app;
      await f.pass(5_000, undefined, nobody);
      expect(f.app.pan).toBe(pan);
      expect(f.app.mode).toBe("standard");
    }
  });
});
