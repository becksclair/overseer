/**
 * Keeps the owner in view on a shared PIXY. The page says where its verified owner's face is.
 * Everything that can move the camera stays here: the share, the lease and the angles.
 *
 * Cam Kontrol is the last word on who holds the motors. A lease that ends there is never taken
 * back without a new match, and a person who takes over ends following for the rest of the call.
 */
import {
  createOwnerFollow,
  createOwnerSearch,
  type HeadAngles,
  type OwnerFaceBox,
} from "@overseer/camera-vision";

/**
 * `ready` waits for the owner's face. `searching` turns the camera to find it, and the page sends
 * no picture out meanwhile. `unfound` is `ready` after a search without a match. `paused` waits for
 * the owner to press Follow again.
 */
export type CameraFollowState =
  | "unavailable"
  | "ready"
  | "searching"
  | "unfound"
  | "following"
  | "paused";

/** Where the owner's face was. Times are epoch milliseconds. */
export interface OwnerSighting {
  box: OwnerFaceBox;
  capturedAtMs: number;
  verifiedAtMs: number;
  /** The last match that was good enough to give someone the mark. */
  strongAtMs?: number;
}

/** One picture was checked for faces, whoever they are. */
export interface CameraLook {
  capturedAtMs: number;
  faces: readonly OwnerFaceBox[];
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
  /** Where the head last saw the owner. Kept on this computer for the next search. */
  place?: { read(): Promise<HeadAngles | undefined>; write(angles: HeadAngles): void };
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
/** Nobody was in view for this long at the start of a call, so the camera looks around. */
const SEARCH_AFTER_MS = 1_000;
/** A face in view gets more time to match first. */
const SEARCH_AFTER_FACE_MS = 3_000;
/** The owner left the picture during the call. The head has finished their move by then. */
const AGAIN_AFTER_MS = 1_000;
const AGAIN_AFTER_FACE_MS = 2_500;
/** A face from this long ago may still be there. */
const FACE_TTL_MS = 300;
/** Where the head rests this long with the owner in sight is where they sit. */
const SEAT_AFTER_MS = 3_000;

interface Lease {
  id: string;
  share: string;
  /** Steers until the owner is found. */
  search?: ReturnType<typeof createOwnerSearch>;
  /** That search is for an owner who was followed before. */
  again?: boolean;
  control: ReturnType<typeof createOwnerFollow>;
  magnification: number;
  aimed: HeadAngles;
  movedAt: number;
  /** Where the head was when it last saw the owner. */
  place?: HeadAngles;
  /** Where it last rested with the owner in sight, and since when they have been without a break. */
  seat: HeadAngles;
  seenSince?: number;
  /** The owner went out of the picture this way, and since when nobody has seen them. */
  left?: { way: HeadAngles; since?: number };
  faceAt?: number;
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
  /** Nobody has matched yet since the call or Follow began. The first look of that wait. */
  waiting?: { since?: number; faceAt?: number; faces?: readonly OwnerFaceBox[] };
  starting?: Promise<void>;
  /** Turning following off takes this away, so a takeover already on its way is given back. */
  attempt?: symbol;
  /** The face profile is gone. The page can still report matches with it for a moment. */
  forgotten?: boolean;
  ended?: CameraFollowEnd;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const endReason = (reply: Reply) => text(reply.error).replace(/^follow ended: /, "");
/** Cam Kontrol answers the last one while it makes sure the motors have stopped. */
const byHand = (reason: string) =>
  reason === "local control" || reason === "stopped" || reason.startsWith("stop not confirmed");

/** Whether the owner left the picture and is not coming back by themselves. */
function gone({ left, faceAt }: Lease, now: number) {
  if (left?.since === undefined) return false;
  const face = faceAt !== undefined && now - faceAt < FACE_TTL_MS;
  return now - left.since >= (face ? AGAIN_AFTER_FACE_MS : AGAIN_AFTER_MS);
}

export function createCameraFollow(ports: CameraFollowPorts) {
  let run: Run | undefined;
  let enabled = true;
  /** The call in which the owner stopped following or took the camera. */
  let pausedCall: string | undefined;
  /** The call in which the owner was seen or searched for. A camera that restarts does not search. */
  let searchedCall: string | undefined;
  /** Pictures from until then were taken during a search. */
  let heldUntil = -Infinity;

  const show = (current: Run, state: CameraFollowState, takenOver = false) => {
    if (run !== current || current.state === state) return;
    if (current.forgotten && state !== "unavailable") return;
    if (current.state === "searching") heldUntil = ports.now();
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
    if (lease.place) ports.place?.write(lease.place);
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
  const active = (current: Run) =>
    run === current && !current.ended && !current.forgotten && enabled && !paused(current);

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

  /** Takes the camera to follow `sighting`, or without one to look for the owner. */
  async function start(current: Run, sighting?: OwnerSighting) {
    const share = current.share();
    if (!share) return retry(current, 500);
    if (
      paused(current) ||
      current.freeAt === undefined ||
      ports.now() - current.freeAt > CHECK_TTL_MS
    )
      return check(current, share);
    if (sighting && sighting.verifiedAtMs < current.freeAt) return;

    const attempt = Symbol("takeover");
    current.attempt = attempt;
    const last = sighting ? undefined : await ports.place?.read().catch(() => undefined);
    if (!sighting) {
      if (current.attempt !== attempt || !active(current)) return;
      // The page holds the pictures back before the camera can move.
      show(current, "searching");
    }
    const reply = await ports.request(
      { op: "follow", session: share, action: "begin" },
      MODE_TIMEOUT_MS,
    );
    if (reply.ok !== true) {
      if (byHand(endReason(reply))) return void pause(current, true);
      if (!sighting) show(current, "ready");
      return retry(current, 2_000);
    }
    const { pan, tilt } = reply;
    const angles = { pan: Number(pan), tilt: Number(tilt) };
    const lease: Lease = {
      id: text(reply.follow),
      share,
      control: createOwnerFollow(angles),
      magnification: finite(reply.magnification) ? reply.magnification : 0,
      aimed: angles,
      movedAt: ports.now(),
      seat: angles,
    };
    current.suspended = undefined;
    // The call can end, or the owner can stop following, while the camera changes mode.
    if (current.attempt !== attempt) {
      await release(current, lease, "");
      return retry(current, 0);
    }
    if (!active(current) || !finite(pan) || !finite(tilt)) {
      await release(current, lease, text(reply.mode));
      if (!sighting && active(current)) show(current, "ready");
      return retry(current, 5_000);
    }
    current.owned ??= { mode: text(reply.mode) };
    current.lease = lease;
    // They can match while the camera changes mode.
    if (sighting || !current.waiting) show(current, "following");
    else {
      const { faces = [] } = current.waiting;
      settle(current);
      lease.search = createOwnerSearch({
        start: angles,
        now: ports.now(),
        magnification: Math.max(1, lease.magnification),
        ...(last ? { last } : {}),
        faces,
      });
    }
    void steer(current, lease).catch(() => lost(current, lease, ""));
  }

  /** The owner was seen or searched for. Only the Follow button starts a search after that. */
  function settle(current: Run) {
    searchedCall = current.callId;
    current.waiting = undefined;
  }

  /**
   * The round is over without a match, and the camera is back where it was. The lease stayed in use
   * until permission was clear, so anything that ends following has also stopped this.
   */
  function unfound(current: Run, lease: Lease, tracking: boolean) {
    current.lease = undefined;
    current.owned = undefined;
    show(current, "unfound");
    const last = tracking
      ? follow(lease, "tracking", MODE_TIMEOUT_MS)
      : follow(lease, "end", AIM_TIMEOUT_MS);
    begin(
      current,
      last.then((reply) => {
        if (reply && byHand(endReason(reply))) return pause(current, true);
        retry(current, 0);
      }),
    );
  }

  function lost(current: Run, lease: Lease, reason: string) {
    if (current.lease !== lease) return;
    if (lease.place) ports.place?.write(lease.place);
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

  /** A short round near where the owner was. It ends where they sat, and following goes on there. */
  function lookAgain(current: Run, lease: Lease) {
    lease.search = createOwnerSearch({
      start: lease.aimed,
      now: ports.now(),
      magnification: Math.max(1, lease.magnification),
      again: { seat: lease.seat, left: lease.left!.way },
      reach: lease.control.reach,
    });
    lease.again = true;
    lease.left = undefined;
    show(current, "searching");
  }

  function followFrom(current: Run, lease: Lease) {
    lease.control = createOwnerFollow(lease.aimed, lease.search?.reach);
    lease.search = undefined;
    if (!lease.again) lease.seat = lease.aimed;
    lease.again = false;
    show(current, "following");
  }

  async function steer(current: Run, lease: Lease) {
    let last: { pan: number; tilt: number } | undefined;
    let checkedAt = ports.now();
    /** Whether a fruitless search may give Tracking back. */
    let tracking: boolean | undefined;
    let asked = false;
    while (current.lease === lease) {
      lease.fresh = false;
      if (!lease.search && gone(lease, ports.now())) lookAgain(current, lease);
      const control = lease.search ?? lease.control;
      const goal = control.step(ports.now());
      lease.aimed = goal;
      if (goal.pan !== last?.pan || goal.tilt !== last.tilt) lease.movedAt = ports.now();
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
      if (lease.search?.done() && lease.again) followFrom(current, lease);
      else if (lease.search?.done()) {
        if (current.owned?.mode !== "tracking") tracking = false;
        if (tracking !== undefined) return unfound(current, lease, tracking);
        if (!asked) {
          asked = true;
          void ports
            .allowed()
            .catch(() => false)
            .then((allowed) => (tracking = allowed));
        }
      }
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
      if (lease.search || now - lease.movedAt < REST_AFTER_MS) await ports.sleep(AIM_PERIOD_MS);
      else if (!lease.fresh)
        await Promise.race([
          ports.sleep(REST_PERIOD_MS),
          new Promise<void>((resolve) => (lease.wake = resolve)),
        ]);
    }
  }

  function begin(current: Run, step: Promise<void>) {
    current.starting = step
      .catch(() => {
        if (current.state === "searching") show(current, "ready");
        retry(current, 5_000);
      })
      .finally(() => {
        current.starting = undefined;
      });
  }

  return {
    open(input: { cameraId: string; callId: string; share(): string | undefined }) {
      run = { ...input, retryAt: 0 };
      if (pausedCall !== input.callId) pausedCall = undefined;
      if (searchedCall !== input.callId) run.waiting = {};
    },

    /** The camera turns to find the owner, and no picture may go out. */
    searching: (cameraId: string) => run?.cameraId === cameraId && run.state === "searching",

    /** A picture from then has to stay on this computer, also when it arrives after the search. */
    held: (capturedAtMs: number) => run?.state === "searching" || capturedAtMs <= heldUntil,

    /** Every picture that was checked, with or without a face. */
    look(cameraId: string, { capturedAtMs, faces }: CameraLook) {
      const current = run;
      if (!current || current.cameraId !== cameraId || current.forgotten) return;
      const { lease } = current;
      lease?.search?.look(capturedAtMs, faces);
      if (lease && faces.length) lease.faceAt = capturedAtMs;
      const { waiting } = current;
      if (waiting) {
        waiting.since ??= capturedAtMs;
        waiting.faces = faces;
        if (faces.length) waiting.faceAt = capturedAtMs;
      }
      if (current.lease || current.starting || !enabled || ports.now() < current.retryAt) return;
      // The Follow button has to be there before the owner is in view.
      if (!current.state || current.state === "unavailable") {
        const share = current.share();
        if (share) begin(current, check(current, share));
      } else if (
        waiting &&
        !paused(current) &&
        waiting.since !== undefined &&
        (capturedAtMs - waiting.since >= SEARCH_AFTER_FACE_MS ||
          capturedAtMs - (waiting.faceAt ?? waiting.since) >= SEARCH_AFTER_MS)
      )
        begin(current, start(current));
    },

    /**
     * Null means nothing to steer by, so the head stops. With `inSight` the owner is still there,
     * only their face is not. Without it, and if they went out of the picture, the head soon looks
     * for them nearby.
     */
    see(cameraId: string, sighting: OwnerSighting | null, inSight = false) {
      const current = run;
      if (!current || current.cameraId !== cameraId || current.forgotten) return;
      const now = ports.now();
      const { lease } = current;
      if (sighting && !lease) settle(current);
      if (lease?.search) {
        if (!sighting || !lease.search.match(sighting.strongAtMs ?? 0, sighting)) return;
        followFrom(current, lease);
      }
      if (lease) {
        if (sighting) {
          lease.place = lease.aimed;
          lease.seenSince ??= now;
          if (now - Math.max(lease.movedAt, lease.seenSince) > SEAT_AFTER_MS)
            lease.seat = lease.aimed;
          lease.left = undefined;
          if (lease.magnification > 0)
            lease.control.see(sighting.box, sighting.capturedAtMs, now, lease.magnification);
        } else {
          lease.seenSince = undefined;
          const way = lease.control.lost(now);
          if (way) lease.left = { way };
          if (lease.left) lease.left.since = inSight ? undefined : (lease.left.since ?? now);
        }
        lease.fresh = true;
        lease.wake?.();
      } else if (
        sighting &&
        enabled &&
        current.state !== "paused" &&
        !current.starting &&
        now >= current.retryAt
      )
        begin(current, start(current, sighting));
    },

    /** The Follow button. Resuming waits for a new match and starts a new period of ownership. */
    async set(cameraId: string, on: boolean) {
      const current = run;
      if (!current || current.cameraId !== cameraId) return;
      if (!on) return pause(current, false);
      if (!paused(current) && current.state !== "unfound") return;
      pausedCall = undefined;
      current.waiting = {};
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

    /** The face profile is gone, and with it the owner's last place. */
    async forget() {
      const current = run;
      if (!current) return;
      current.forgotten = true;
      current.attempt = current.waiting = undefined;
      if (current.lease) current.lease.place = undefined;
      show(current, "unavailable");
      await release(current, current.lease);
    },

    /** There is a face profile again. */
    enrolled() {
      if (run) run.forgotten = false;
    },

    async close(cameraId: string, end: CameraFollowEnd) {
      const current = run;
      if (!current || current.cameraId !== cameraId) return;
      current.ended = end;
      if (current.state === "searching") heldUntil = ports.now();
      if (end === "user") pausedCall = current.callId;
      run = undefined;
      await Promise.all([release(current, current.lease), current.starting]);
    },
  };
}

export type CameraFollow = ReturnType<typeof createCameraFollow>;
