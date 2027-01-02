import type { ServerWebSocket } from "bun";
import { z } from "zod";
import { PHONE_COMMAND_SETUP, type PhoneCommandSetup } from "./phone-commands.ts";
import { isCoordinates } from "./phone-places.ts";
import { isPhotoKind, photoAnswer } from "./photo-wire.ts";
import {
  isIntentCandidateId,
  shortText,
  type AcceptedIntent,
  type CallMotion,
  type IntentCandidate,
  type MotionActivity,
  type PhoneAction,
  type PhoneResult,
} from "./device-tools.ts";

type WireSocket = Pick<ServerWebSocket, "send">;
type Pending = {
  socket: WireSocket;
  sessionId: string;
  epoch: number;
  kind: PhoneAction["kind"];
  finish(result: PhoneResult): void;
};
const uncertain = (): PhoneResult => ({
  status: "unavailable",
  message: "The device did not confirm the result. Check its state before retrying.",
  uncertain: true,
});
const notSent: PhoneResult = {
  status: "unavailable",
  message: "The device is not connected any more.",
};
const motionActivities: ReadonlySet<MotionActivity> = new Set([
  "walking",
  "running",
  "cycling",
  "in_vehicle",
  "still",
]);
const movingActivities: ReadonlySet<MotionActivity> = new Set([
  "walking",
  "running",
  "cycling",
  "in_vehicle",
]);
const MAX_FUTURE_OBSERVATION_MS = 5 * 60_000;
const MAX_STALE_OBSERVATION_MS = 30 * 60_000;
const MAX_MOTION_CLOCK_SKEW_MS = 60_000;
const MAX_MOVING_DURATION_MS = 6 * 60 * 60_000;
const MAX_STILL_DURATION_MS = 24 * 60 * 60_000;

export function parseCallMotion(value: unknown, now = Date.now()): CallMotion | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const record = value as Record<string, unknown>;
  const activity = record.activity;
  if (typeof activity !== "string" || !motionActivities.has(activity as MotionActivity)) return;
  if (typeof record.since !== "string" || typeof record.observedAt !== "string") return;
  const sinceMs = Date.parse(record.since);
  const observedAtMs = Date.parse(record.observedAt);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(observedAtMs)) return;
  if (observedAtMs > now + MAX_FUTURE_OBSERVATION_MS) return;
  if (now - observedAtMs > MAX_STALE_OBSERVATION_MS) return;
  if (sinceMs > observedAtMs + MAX_MOTION_CLOCK_SKEW_MS) return;
  const clampedSinceMs = Math.min(sinceMs, observedAtMs);
  const maxDurationMs = movingActivities.has(activity as MotionActivity)
    ? MAX_MOVING_DURATION_MS
    : MAX_STILL_DURATION_MS;
  if (observedAtMs - clampedSinceMs > maxDurationMs) return;
  return {
    activity: activity as MotionActivity,
    since: new Date(clampedSinceMs).toISOString(),
    observedAt: new Date(observedAtMs).toISOString(),
  };
}

const isApps = (value: unknown): value is NonNullable<PhoneResult["apps"]> =>
  z.array(z.strictObject({ app: z.string(), label: z.string() })).safeParse(value).success;
const texts = z.array(z.string());
const accepted = z.strictObject({
  actions: texts,
  schemes: texts.optional(),
  hosts: texts.optional(),
  paths: texts.optional(),
  types: texts.optional(),
});
const isAccepted = (value: unknown): value is AcceptedIntent[] =>
  z.array(accepted).safeParse(value).success;

const isSetup = (value: unknown): value is PhoneCommandSetup =>
  typeof value === "string" && Object.hasOwn(PHONE_COMMAND_SETUP, value);

/** What a phone answered, as far as it can be true for this kind of action. */
export function phoneResult(value: unknown, kind: PhoneAction["kind"]): PhoneResult {
  if (isPhotoKind(kind)) {
    const { data } = photoAnswer.safeParse(value);
    if (!data) return uncertain();
    return data.status === "unavailable" ? data : { status: "photography", photo: data };
  }
  if (value && typeof value === "object" && "status" in value) {
    const result = value as PhoneResult;
    if (
      result.status === "unavailable" ||
      (kind === "run_intent" &&
        (result.status === "requested" || result.status === "after_call")) ||
      (kind === "cancel_after_call_playback" && result.status === "cancelled") ||
      ((kind === "open_link" || kind === "walk_to" || kind === "run_intent") &&
        (result.status === "opened" || result.status === "awaiting_tap"))
    ) {
      return {
        status: result.status,
        ...(typeof result.message === "string" ? { message: result.message.slice(0, 320) } : {}),
        ...(isApps(result.apps) && { apps: result.apps }),
        ...(kind === "run_command" && {
          ...(isSetup(result.setup) && { setup: result.setup }),
          ...(result.uncertain === true && { uncertain: true }),
        }),
      };
    }
    if (kind === "run_command" && result.status === "ran" && typeof result.stdout === "string")
      return {
        status: "ran",
        stdout: result.stdout,
        ...(typeof result.termuxApi === "boolean" && { termuxApi: result.termuxApi }),
      };
    if (kind === "find_intents" && result.status === "intents") {
      if (!Array.isArray(result.candidates) || result.candidates.length > 32) return uncertain();
      const candidates: IntentCandidate[] = [];
      for (const candidate of result.candidates) {
        if (
          !candidate ||
          !isIntentCandidateId(candidate.id) ||
          !shortText(candidate.app) ||
          !shortText(candidate.label) ||
          !shortText(candidate.description, 320) ||
          !["launch", "play_from_search", "search", "view"].includes(candidate.action)
        )
          return uncertain();
        const { id, app, label, description, action } = candidate;
        candidates.push({ id, app, label, description, action });
      }
      const { accepts, acceptsNotShown } = result;
      return {
        status: "intents",
        candidates,
        ...(isAccepted(accepts) && { accepts }),
        ...(Number.isInteger(acceptsNotShown) && acceptsNotShown! > 0 && { acceptsNotShown }),
      };
    }
    if (kind === "local_context" && result.status === "local_context") {
      const rawLocality = typeof result.locality === "string" ? result.locality.trim() : "";
      const locality =
        rawLocality && rawLocality.length <= 256 && !/[\r\n]/u.test(rawLocality)
          ? rawLocality
          : undefined;
      const time = typeof result.observedAt === "string" ? Date.parse(result.observedAt) : NaN;
      const observedAt =
        typeof locality === "string" && Number.isFinite(time)
          ? new Date(time).toISOString()
          : undefined;
      const motion = parseCallMotion(result.motion);
      if (typeof locality === "string" && observedAt) {
        const center = result.weatherCenter;
        return {
          status: "local_context",
          locality,
          observedAt,
          ...(center && isCoordinates(center)
            ? {
                weatherCenter: {
                  latitude: Math.round(center.latitude * 10) / 10,
                  longitude: Math.round(center.longitude * 10) / 10,
                },
              }
            : {}),
          ...(motion ? { motion } : {}),
        };
      }
      if (motion) return { status: "local_context", motion };
    }
    if (kind === "capture_window_snapshot" && result.status === "captured") {
      const snapshotId = typeof result.snapshotId === "string" && result.snapshotId.trim();
      if (snapshotId && snapshotId.length <= 128) return { status: "captured", snapshotId };
    }
    if (kind === "read_selection" && result.status === "selected_text") {
      const text = typeof result.text === "string" ? result.text.trim() : "";
      if (text) {
        return {
          status: "selected_text",
          text: text.slice(0, 8_000).replace(/[\uD800-\uDBFF]$/u, ""),
          ...(typeof result.appName === "string" && result.appName.trim()
            ? { appName: result.appName.trim().slice(0, 160) }
            : {}),
        };
      }
    }
    if (kind === "location" && result.status === "location" && isCoordinates(result)) {
      return {
        status: "location",
        latitude: result.latitude,
        longitude: result.longitude,
        ...(typeof result.accuracyMeters === "number" &&
        Number.isFinite(result.accuracyMeters) &&
        result.accuracyMeters >= 0
          ? { accuracyMeters: result.accuracyMeters }
          : {}),
      };
    }
  }
  return uncertain();
}

/** How long a device may take before nobody waits for its answer any more. */
function patienceMs(action: PhoneAction) {
  switch (action.kind) {
    case "location":
    case "local_context":
      return 40_000;
    case "capture_window_snapshot":
      return 25_000;
    case "run_command":
      return (action.seconds + 20) * 1_000;
    case "use_camera":
      // Android can ask the owner for the camera first.
      return 45_000;
    case "take_photo":
      return (action.waitSeconds + action.settleSeconds + action.countdownSeconds + 60) * 1_000;
    case "finish_photo":
      return 40_000;
    default:
      return 10_000;
  }
}

/** Commands are delivered once, only to the current device socket. They never enter replay. */
export class PhoneActions {
  readonly #pending = new Map<string, Pending>();

  send(
    socket: WireSocket,
    sessionId: string,
    epoch: number,
    action: PhoneAction,
  ): Promise<PhoneResult> {
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result: PhoneResult) => {
        clearTimeout(timeout);
        this.#pending.delete(requestId);
        resolve(result);
      };
      const timeout = setTimeout(() => finish(uncertain()), patienceMs(action));
      this.#pending.set(requestId, { socket, sessionId, epoch, kind: action.kind, finish });
      try {
        if (
          socket.send(
            JSON.stringify({
              type: "phone.action",
              requestId,
              sessionId,
              connectionEpoch: epoch,
              action,
            }),
          ) === 0
        )
          finish(notSent);
      } catch {
        finish(notSent);
      }
    });
  }

  receive(
    socket: WireSocket,
    value: {
      requestId?: unknown;
      sessionId?: unknown;
      connectionEpoch?: unknown;
      result?: unknown;
    },
  ) {
    const pending =
      typeof value.requestId === "string" ? this.#pending.get(value.requestId) : undefined;
    if (
      pending &&
      pending.socket === socket &&
      pending.sessionId === value.sessionId &&
      pending.epoch === value.connectionEpoch
    )
      pending.finish(phoneResult(value.result, pending.kind));
  }

  disconnect(socket: WireSocket) {
    for (const pending of this.#pending.values())
      if (pending.socket === socket) pending.finish(uncertain());
  }
}
