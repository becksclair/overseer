import { describe, expect, test } from "bun:test";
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
  const follow = createCameraFollow({
    now: () => now,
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
  async function pass(ms: number, look?: () => OwnerSighting | null | undefined) {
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
  return { follow, app, log, states, pass, at, open, aims, orders };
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
