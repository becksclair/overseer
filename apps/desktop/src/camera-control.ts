/**
 * The camera's life during a voice call: turning it on, keeping one frame at a time on its way to
 * the daemon, and turning it off for every reason. It knows nothing of the page. The device, the
 * capture, the daemon and the clock come in as ports, so the rules can be tested with fakes.
 *
 * The camera is off at the start of every call and only `toggle()` turns it on. Frames stay in
 * memory and are never logged.
 */
import type { FrameCandidate } from "@overseer/camera-vision";
import type { CameraAccess } from "./camera-access.ts";
import type { CameraFrame } from "./camera-frame.ts";

export type { CameraFrame } from "./camera-frame.ts";

export type CameraStopReason =
  | "user"
  | "call-ended"
  | "call-failed"
  | "standby"
  | "connection-changed"
  | "window-closed"
  | "track-ended"
  | "system"
  | "indicator-lost"
  | "refused"
  | "connection-lost"
  | "start-failed";

/** Maximum silence from the camera or daemon before the camera is turned off. */
export const CAMERA_SILENCE_LIMIT_MS = 5_000;
const MOTION_CHECK_INTERVAL_MS = 1_000;

export interface CameraIdentity {
  sessionId: string;
  connectionEpoch: number;
}

/** The call as the page sees it. */
export interface CameraCall {
  running: boolean;
  provider: "openai" | "gemini";
  /** Absent until the control connection has said which session this is. */
  identity: CameraIdentity | undefined;
  standby: boolean;
  /** The voice bubble is there to show that the camera is on. */
  indicator: boolean;
}

/** A frame was accepted, refused for good (4xx), not delivered, or its session is gone. */
export type CameraFrameOutcome = "accepted" | "refused" | "failed" | "ended";

/** The open camera. `stop` releases every track and may be called any number of times. */
export interface CameraSource {
  start(handlers: {
    cameraId?: string;
    onFrame(frame: CameraFrame): void;
    /** A decoded preview during motion, without a sample for analysis. */
    onMovingFrame(atMs: number): void;
    onEnded(): void;
  }): void;
  stop(): void;
}

export interface CameraPorts {
  /** Whether the daemon offers the camera. A failed request counts as no. */
  checkAvailable(): Promise<boolean>;
  requestAccess(cameraId: string): Promise<CameraAccess>;
  /** Opens the camera, or throws an error whose message is fit to show. */
  openSource(access: Extract<CameraAccess, { granted: true }>): Promise<CameraSource>;
  begin(
    cameraId: string,
    identity: CameraIdentity,
    shared: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  sendFrame(cameraId: string, frame: CameraFrame): Promise<CameraFrameOutcome>;
  end(cameraId: string, reason: CameraStopReason): Promise<void>;
  newId(): string;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

export interface CameraView {
  /** The button exists only on a call that has the camera, so this is false otherwise. */
  visible: boolean;
  enabled: boolean;
  state: "off" | "starting" | "on";
  pressed: boolean;
  shared: boolean;
  label: string;
  /** Why the camera is off, when the person might not expect it. */
  notice: string | undefined;
  announcement: string;
}

export const CAMERA_NOTICES: Partial<Record<CameraStopReason, string>> = {
  standby: "Camera turned off for standby.",
  "connection-changed": "Camera turned off. The call connection changed.",
  "track-ended": "Camera turned off. The camera stopped sending video.",
  system: "Camera turned off because the Mac slept or locked.",
  "indicator-lost": "Camera turned off. The floating voice bubble closed.",
  refused: "Camera turned off. Overseer closed the camera session.",
  "connection-lost": "Camera turned off. The connection was lost.",
};

interface Run {
  identity: CameraIdentity;
  stopped: boolean;
  cameraId?: string;
  source?: CameraSource;
  shared?: boolean;
  waiting?: CameraFrame;
  sending: boolean;
  watchdog?: unknown;
  motionCheck?: { nextMs: number; pending?: boolean };
}

const sameIdentity = (left: CameraIdentity | undefined, right: CameraIdentity | undefined) =>
  left !== undefined &&
  right !== undefined &&
  left.sessionId === right.sessionId &&
  left.connectionEpoch === right.connectionEpoch;

/** What the scene watcher's capture hands over, as the frame the daemon takes. */
export function cameraFrameFromCandidate(candidate: FrameCandidate): CameraFrame {
  return {
    atMs: candidate.frame.atMs,
    width: candidate.frame.width,
    height: candidate.frame.height,
    lumaWidth: candidate.luma.width,
    lumaHeight: candidate.luma.height,
    luma: candidate.luma.data,
    jpeg: candidate.frame.bytes,
  };
}

export function createCameraController(ports: CameraPorts, onView: (view: CameraView) => void) {
  let call: CameraCall = {
    running: false,
    provider: "openai",
    identity: undefined,
    standby: false,
    indicator: false,
  };
  let availability: boolean | undefined;
  let checking = 0;
  let current: Run | undefined;
  let phase: CameraView["state"] = "off";
  let notice: string | undefined;
  let announcement = "";

  const ready = () => call.identity !== undefined && !call.standby && call.indicator;
  const eligible = () => call.running && call.provider === "openai";

  const view = (): CameraView => {
    const visible = eligible() && availability === true;
    const label =
      phase === "on" ? "Camera: On" : phase === "starting" ? "Camera: Starting" : "Camera: Off";
    return {
      visible,
      enabled: visible && (phase !== "off" || ready()),
      state: phase,
      pressed: phase === "on",
      shared: current?.shared === true,
      label,
      notice,
      announcement,
    };
  };
  const render = () => onView(view());

  const armWatchdog = (run: Run) => {
    if (run.watchdog !== undefined) ports.clearTimer(run.watchdog);
    run.watchdog = ports.setTimer(() => {
      if (current === run) void stop("connection-lost");
    }, CAMERA_SILENCE_LIMIT_MS);
  };

  // A long pan intentionally has no uploads. Require both fresh preview frames and a
  // reachable daemon during that gap. Never let a probe hide a stuck or failed upload.
  const checkMotion = async (run: Run, atMs: number) => {
    const check = run.motionCheck;
    if (run.stopped || !check || check.pending || atMs < check.nextMs) return;
    check.pending = true;
    check.nextMs = atMs + MOTION_CHECK_INTERVAL_MS;
    const available = await ports.checkAvailable().catch(() => false);
    check.pending = false;
    if (available && !run.stopped && run.motionCheck === check) armWatchdog(run);
  };

  const pump = async (run: Run) => {
    while (!run.stopped && !run.sending && run.waiting && run.cameraId) {
      const frame = run.waiting;
      run.waiting = undefined;
      run.sending = true;
      run.motionCheck = undefined;
      let outcome: CameraFrameOutcome;
      try {
        outcome = await ports.sendFrame(run.cameraId, frame);
      } catch {
        outcome = "failed";
      }
      run.sending = false;
      if (run.stopped) return;
      if (outcome === "accepted") {
        if (run.shared) run.motionCheck = { nextMs: frame.atMs + MOTION_CHECK_INTERVAL_MS };
        armWatchdog(run);
      } else if (outcome === "refused") return void stop("refused");
      else if (outcome === "ended") return void stop("connection-changed");
    }
  };

  /**
   * Turns the camera off: every track stopped, the waiting frame dropped and the DELETE sent. The
   * part before the first `await` is synchronous, so nothing taken before this call can be sent
   * after it.
   */
  async function stop(reason: CameraStopReason, message?: string) {
    const run = current;
    if (!run) return;
    current = undefined;
    run.stopped = true;
    run.waiting = undefined;
    if (run.watchdog !== undefined) ports.clearTimer(run.watchdog);
    run.source?.stop();
    phase = "off";
    notice = message ?? CAMERA_NOTICES[reason];
    announcement = notice ?? "Camera off";
    render();
    if (run.cameraId) await ports.end(run.cameraId, reason).catch(() => {});
  }

  async function start() {
    if (phase !== "off" || !eligible() || availability !== true) return;
    const identity = call.identity;
    if (!identity || !ready()) return;
    const run: Run = { identity, stopped: false, sending: false };
    current = run;
    phase = "starting";
    notice = undefined;
    announcement = "Starting camera";
    render();
    try {
      const cameraId = ports.newId();
      const access = await ports.requestAccess(cameraId);
      if (run.stopped) return;
      if (!access.granted) return void stop("start-failed", access.reason);
      const source = await ports.openSource(access);
      // A late answer after the call ended must not leave the camera running.
      if (run.stopped) return void source.stop();
      run.source = source;
      run.shared = access.shared === true;
      run.cameraId = cameraId;
      const begun = await ports.begin(cameraId, identity, run.shared);
      if (run.stopped) return;
      if (!begun.ok) {
        // The daemon never took the session, so there is nothing to delete.
        run.cameraId = undefined;
        return void stop("start-failed", begun.reason);
      }
      phase = "on";
      announcement = "Camera on";
      if (run.shared) run.motionCheck = { nextMs: MOTION_CHECK_INTERVAL_MS };
      armWatchdog(run);
      render();
      source.start({
        cameraId,
        onMovingFrame: (atMs) => void checkMotion(run, atMs),
        onFrame: (frame) => {
          if (run.stopped) return;
          // Only the newest waiting frame is kept.
          run.waiting = frame;
          void pump(run);
        },
        onEnded: () => {
          if (current === run) void stop("track-ended");
        },
      });
    } catch (error) {
      if (current === run)
        await stop(
          "start-failed",
          error instanceof Error ? error.message : "The camera could not be started.",
        );
    }
  }

  const check = () => {
    const round = ++checking;
    availability = undefined;
    ports.checkAvailable().then(
      (available) => {
        if (round !== checking) return;
        availability = available === true;
        if (!availability && current) void stop("user");
        render();
      },
      () => {
        if (round !== checking) return;
        availability = false;
        if (current) void stop("user");
        render();
      },
    );
  };

  return {
    view,

    /** Tells the controller the call changed. Turns the camera off if it no longer allows it. */
    update(next: CameraCall) {
      const wasEligible = eligible();
      call = next;
      if (eligible() && !wasEligible) check();
      else if (!eligible() && wasEligible) {
        checking += 1;
        availability = undefined;
      }
      if (current) {
        if (!next.running || next.provider !== "openai") void stop("call-ended");
        else if (next.standby) void stop("standby");
        else if (!sameIdentity(current.identity, next.identity)) void stop("connection-changed");
      }
      if (!current) notice = eligible() ? notice : undefined;
      render();
    },

    toggle: async () => {
      if (phase === "off") await start();
      else await stop("user");
    },

    stop: (reason: CameraStopReason) => stop(reason),

    /** The main process turned this camera off. */
    stopped(cameraId: string, reason: CameraStopReason) {
      if (current?.cameraId === cameraId) return stop(reason);
    },

    /** Synchronously applies a known daemon availability state (e.g. from `/v1/settings/camera`). */
    setAvailable(available: boolean) {
      checking += 1;
      availability = available;
      if (!available && current) void stop("user");
      render();
    },

    /** Re-queries daemon camera availability when the caller does not already hold CameraSettings. */
    refreshAvailability() {
      if (eligible()) check();
    },

    active: () => current !== undefined,
  };
}

export type CameraController = ReturnType<typeof createCameraController>;
