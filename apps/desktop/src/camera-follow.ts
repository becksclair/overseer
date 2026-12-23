/**
 * Keeps the owner in view on a shared PIXY. The page says where its verified owner's face is.
 * Everything that can move the camera stays here: the share, the lease and the angles.
 *
 * Cam Kontrol is the last word on who holds the motors. A lease that ends there is never taken
 * back without a new match, and a person who takes over ends following for the rest of the call.
 */
import { createOwnerFollow, type OwnerFaceBox } from "@overseer/camera-vision";

/** `ready` waits for the owner's face. `paused` waits for the owner to press Follow again. */
export type CameraFollowState = "unavailable" | "ready" | "following" | "paused";

/** Where the owner's face was. Times are epoch milliseconds. */
export interface OwnerSighting {
  box: OwnerFaceBox;
  capturedAtMs: number;
  verifiedAtMs: number;
}

/** Only `call-ended` may turn the camera's own Tracking back on. */
export type CameraFollowEnd = "call-ended" | "user" | "interrupted";

type Reply = Record<string, unknown>;

export interface CameraFollowPorts {
  /** One request to Cam Kontrol. Rejects when it is gone or silent. */
  request(body: { op: string } & Record<string, string>, timeoutMs: number): Promise<Reply>;
  /** Whether the owner already lets Overseer move this camera. */
  allowed(): Promise<boolean>;
  onState(cameraId: string, state: CameraFollowState, takenOver: boolean): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const AIM_TIMEOUT_MS = 1_000;
const MODE_TIMEOUT_MS = 17_000;
/** Fast enough for smooth motion. At rest, a new face position wakes the loop. */
const AIM_PERIOD_MS = 30;
const REST_PERIOD_MS = 250;
const REST_AFTER_MS = 1_000;
const PERMISSION_PERIOD_MS = 10_000;
/** A check of the camera is good this long. */
const CHECK_TTL_MS = 2_000;

interface Lease {
  id: string;
  share: string;
  control: ReturnType<typeof createOwnerFollow>;
  magnification: number;
  /** A new face position arrived since the last aim. */
  fresh?: boolean;
  wake?: () => void;
}

interface Run {
  cameraId: string;
  callId: string;
  share(): string | undefined;
  state?: CameraFollowState;
  lease?: Lease;
  /** Set from the first takeover until ownership is lost. Holds the mode to give back. */
  owned?: { mode: string };
  /** The lease an inspection took. Cam Kontrol still knows if a person stepped in since. */
  suspended?: string;
  /** The camera was free then. Only a match from after that counts. */
  freeAt?: number;
  retryAt: number;
  starting?: Promise<void>;
  /** Turning following off takes this away, so a takeover already on its way is given back. */
  attempt?: symbol;
  ended?: CameraFollowEnd;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const endReason = (reply: Reply) => text(reply.error).replace(/^follow ended: /, "");
/** Cam Kontrol answers the last one while it makes sure the motors have stopped. */
const byHand = (reason: string) =>
  reason === "local control" || reason === "stopped" || reason.startsWith("stop not confirmed");

export function createCameraFollow(ports: CameraFollowPorts) {
  let run: Run | undefined;
  let enabled = true;
  /** The call in which the owner stopped following or took the camera. */
  let pausedCall: string | undefined;

  const show = (current: Run, state: CameraFollowState, takenOver = false) => {
    if (run !== current || current.state === state) return;
    current.state = state;
    ports.onState(current.cameraId, state, takenOver);
  };

  const follow = (lease: Pick<Lease, "id" | "share">, action: string, timeoutMs: number) =>
    ports
      .request({ op: "follow", session: lease.share, follow: lease.id, action }, timeoutMs)
      .catch(() => undefined);

  /** Lets go of the motors. Tracking comes back only after a normal end that nothing interrupted. */
  async function release(current: Run, lease: Lease | undefined, mode = current.owned?.mode) {
    current.lease = undefined;
    current.owned = undefined;
    if (!lease) return;
    lease.wake?.();
    if (
      current.ended === "call-ended" &&
      mode === "tracking" &&
      (await ports.allowed().catch(() => false))
    )
      await follow(lease, "tracking", MODE_TIMEOUT_MS);
    else await follow(lease, "end", AIM_TIMEOUT_MS);
  }

  function pause(current: Run, takenOver: boolean) {
    pausedCall = current.callId;
    current.suspended = undefined;
    current.attempt = undefined;
    show(current, "paused", takenOver);
    return release(current, current.lease);
  }

  const paused = (current: Run) => pausedCall === current.callId;
  const active = (current: Run) => run === current && !current.ended && enabled && !paused(current);

  function retry(current: Run, ms: number) {
    current.freeAt = undefined;
    current.retryAt = ports.now() + ms;
  }

  function unavailable(current: Run, ms: number) {
    current.owned = undefined;
    show(current, "unavailable");
    retry(current, ms);
  }

  /** Whether the camera is free and Overseer may move it. */
  async function check(current: Run, share: string) {
    if (!(await ports.allowed())) return unavailable(current, PERMISSION_PERIOD_MS);
    const status = await ports.request({ op: "status" }, AIM_TIMEOUT_MS);
    if (status.sharing !== true || status.session !== share || status.can_follow !== true)
      return unavailable(current, 5_000);
    if (current.suspended) {
      const last = await ports.request(
        { op: "follow", session: share, follow: current.suspended, action: "aim" },
        AIM_TIMEOUT_MS,
      );
      if (byHand(endReason(last))) return void pause(current, true);
    }
    if (!enabled) return;
    if (paused(current)) return show(current, "paused");
    if (!active(current)) return;
    show(current, "ready");
    if (status.inspecting === true || status.moving === true) return retry(current, 500);
    current.freeAt = ports.now();
  }

  async function start(current: Run, sighting: OwnerSighting) {
    const share = current.share();
    if (!share) return retry(current, 500);
    if (
      paused(current) ||
      current.freeAt === undefined ||
      ports.now() - current.freeAt > CHECK_TTL_MS
    )
      return check(current, share);
    if (sighting.verifiedAtMs < current.freeAt) return;

    const attempt = Symbol("takeover");
    current.attempt = attempt;
    const reply = await ports.request(
      { op: "follow", session: share, action: "begin" },
      MODE_TIMEOUT_MS,
    );
    if (reply.ok !== true) {
      if (byHand(endReason(reply))) return void pause(current, true);
      return retry(current, 2_000);
    }
    const { pan, tilt } = reply;
    const lease: Lease = {
      id: text(reply.follow),
      share,
      control: createOwnerFollow({ pan: Number(pan), tilt: Number(tilt) }),
      magnification: finite(reply.magnification) ? reply.magnification : 0,
    };
    current.suspended = undefined;
    // The call can end, or the owner can stop following, while the camera changes mode.
    if (current.attempt !== attempt) {
      await release(current, lease, "");
      return retry(current, 0);
    }
    if (!active(current) || !finite(pan) || !finite(tilt)) {
      await release(current, lease, text(reply.mode));
      return retry(current, 5_000);
    }
    current.owned ??= { mode: text(reply.mode) };
    current.lease = lease;
    show(current, "following");
    void steer(current, lease).catch(() => lost(current, lease, ""));
  }

  function lost(current: Run, lease: Lease, reason: string) {
    if (current.lease !== lease) return;
    current.lease = undefined;
    if (byHand(reason)) return void pause(current, true);
    if (reason === "inspection") {
      current.suspended = lease.id;
      retry(current, 500);
    } else {
      current.owned = undefined;
      retry(current, 3_000);
    }
    show(current, "ready");
  }

  async function steer(current: Run, lease: Lease) {
    const { control } = lease;
    let last: { pan: number; tilt: number } | undefined;
    let movedAt = ports.now();
    let checkedAt = ports.now();
    while (current.lease === lease) {
      lease.fresh = false;
      const goal = control.step(ports.now());
      if (goal.pan !== last?.pan || goal.tilt !== last.tilt) movedAt = ports.now();
      last = goal;
      const reply = await ports.request(
        {
          op: "follow",
          session: lease.share,
          follow: lease.id,
          action: "aim",
          pan: goal.pan.toFixed(3),
          tilt: goal.tilt.toFixed(3),
        },
        AIM_TIMEOUT_MS,
      );
      if (current.lease !== lease) return;
      if (reply.ok !== true) return lost(current, lease, endReason(reply));
      if (current.share() !== lease.share) {
        lost(current, lease, "");
        return void follow(lease, "end", AIM_TIMEOUT_MS);
      }
      const now = ports.now();
      if (finite(reply.pan) && finite(reply.pan_age_ms))
        control.measured("pan", now - reply.pan_age_ms, reply.pan);
      if (finite(reply.tilt) && finite(reply.tilt_age_ms))
        control.measured("tilt", now - reply.tilt_age_ms, reply.tilt);
      if (finite(reply.magnification)) lease.magnification = reply.magnification;
      if (control.unexpected(now)) return void pause(current, true);
      if (now - checkedAt > PERMISSION_PERIOD_MS) {
        checkedAt = now;
        void ports
          .allowed()
          .catch(() => false)
          .then((allowed) => {
            if (allowed || current.lease !== lease) return;
            void release(current, lease);
            unavailable(current, PERMISSION_PERIOD_MS);
          });
      }
      if (now - movedAt < REST_AFTER_MS) await ports.sleep(AIM_PERIOD_MS);
      else if (!lease.fresh)
        await Promise.race([
          ports.sleep(REST_PERIOD_MS),
          new Promise<void>((resolve) => (lease.wake = resolve)),
        ]);
    }
  }

  return {
    open(input: { cameraId: string; callId: string; share(): string | undefined }) {
      run = { ...input, retryAt: 0 };
      if (pausedCall !== input.callId) pausedCall = undefined;
    },

    /** Null means the match is gone. The head then holds its position. */
    see(cameraId: string, sighting: OwnerSighting | null) {
      const current = run;
      if (!current || current.cameraId !== cameraId) return;
      const now = ports.now();
      const { lease } = current;
      if (lease) {
        if (!sighting) lease.control.lost(now);
        else if (lease.magnification > 0)
          lease.control.see(sighting.box, sighting.capturedAtMs, now, lease.magnification);
        lease.fresh = true;
        lease.wake?.();
      } else if (
        sighting &&
        enabled &&
        current.state !== "paused" &&
        !current.starting &&
        now >= current.retryAt
      )
        current.starting = start(current, sighting)
          .catch(() => retry(current, 5_000))
          .finally(() => {
            current.starting = undefined;
          });
    },

    /** The Follow button. Resuming waits for a new match and starts a new period of ownership. */
    async set(cameraId: string, on: boolean) {
      const current = run;
      if (!current || current.cameraId !== cameraId) return;
      if (!on) return pause(current, false);
      if (!paused(current)) return;
      pausedCall = undefined;
      retry(current, 0);
      show(current, "ready");
    },

    /** The Settings switch. */
    async enable(on: boolean) {
      if (enabled === on) return;
      enabled = on;
      const current = run;
      if (!current) return;
      if (on) return retry(current, 0);
      current.attempt = undefined;
      show(current, "unavailable");
      await release(current, current.lease);
    },

    async close(cameraId: string, end: CameraFollowEnd) {
      const current = run;
      if (!current || current.cameraId !== cameraId) return;
      current.ended = end;
      if (end === "user") pausedCall = current.callId;
      run = undefined;
      await Promise.all([release(current, current.lease), current.starting]);
    },
  };
}

export type CameraFollow = ReturnType<typeof createCameraFollow>;
