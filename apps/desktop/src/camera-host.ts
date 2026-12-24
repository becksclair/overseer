/**
 * The main process's side of a camera session: it checks frames from the page, sends them to the
 * daemon one request at a time, and sends the DELETE exactly once when the session ends, whoever
 * ends it. It holds the session itself so a hung or reloaded page cannot leave the daemon's copy
 * open.
 */
import type { OwnerFaceBox } from "@overseer/camera-vision";
import { cameraStream } from "./cam-kontrol-stream.ts";
import { activeShare } from "./cam-kontrol.ts";
import type { CameraFollow, CameraFollowEnd } from "./camera-follow.ts";
import {
  cameraFrameBody,
  cameraFrameHeaders,
  cameraRequestHeaders,
  isCameraId,
  parseCameraFrame,
  type CameraRequestIdentity,
} from "./camera-frame.ts";

/** The control connection a camera session belongs to. */
export interface CameraConnection {
  sessionId: string;
  connectionEpoch: number;
  clientId: string;
}

export type CameraHostStopReason =
  | "user"
  | "connection-changed"
  | "window-closed"
  | "system"
  | "indicator-lost";

/** `ended` means this camera session is gone, so the page should stop. */
export type CameraFrameResult = "accepted" | "refused" | "failed" | "ended";

export interface CameraHostPorts {
  /** The control connection that is open now. */
  connection(): CameraConnection | undefined;
  /** `status` is absent when the request never got an answer. */
  post(request: {
    endpoint: string;
    headers: Record<string, string>;
    body: Uint8Array<ArrayBuffer>;
    signal: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; status?: number }>;
  remove(request: { endpoint: string; headers: Record<string, string> }): Promise<void>;
  /** Whether the voice bubble can show that the camera is on. Without it there is no camera. */
  canShowCamera(): boolean;
  /** Called when a session starts or ends, for the voice bubble. */
  onActive(active: boolean): void;
  /** Tells the page its camera was stopped here, so it releases the device. */
  onStopped(cameraId: string, reason: CameraHostStopReason): void;
}

export interface CameraHost {
  prepareShared(cameraId: unknown): Promise<boolean>;
  begin(input: unknown): { ok: true } | { ok: false; reason: string };
  frame(input: unknown): Promise<CameraFrameResult>;
  /** Forwards a coarse identity transition to the daemon. */
  identityHint(input: unknown): Promise<{ accepted: boolean }>;
  /** The page says where its verified owner is on a shared camera, or null when it lost them. */
  followSighting(input: unknown): void;
  /** The page checked one picture for faces. */
  followLook(input: unknown): void;
  /**
   * While the camera looks for its owner no picture goes out. This tells the daemon to keep the
   * session open. Undefined when there is no search.
   */
  searching(): Promise<boolean> | undefined;
  /** The Follow button. */
  followSet(cameraId: unknown, on: unknown): Promise<void>;
  /** The page ended the session. Does nothing when it already ended. */
  end(cameraId: unknown, reason?: unknown): Promise<void>;
  /** Ends the session on this side and tells the page. Does nothing when none is open. */
  stop(reason: CameraHostStopReason): Promise<void>;
  /** Ends the session if its control connection is no longer the open one. */
  reconcile(): Promise<void>;
  active(): boolean;
  sharedView(cameraId: unknown): ReturnType<ReturnType<typeof cameraStream>["read"]>;
}

interface Session {
  stream?: ReturnType<typeof cameraStream>;
  cameraId: string;
  connection: CameraConnection;
  sending?: { abort: AbortController; done: Promise<void> };
  identityHintSending?: { abort: AbortController; done: Promise<void> };
}

const IDENTITY_HINT_TIMEOUT_MS = 3_000;
/** The page only sends a hint about a picture younger than 250 ms. The rest is for the way here. */
const IDENTITY_HINT_AGE_MS = 500;

const followEnd = (reason: unknown): CameraFollowEnd =>
  reason === "call-ended" || reason === "user" ? reason : "interrupted";

/** A followed head can be partly past the edge of the picture. */
function faceBox(input: unknown): OwnerFaceBox | undefined {
  const { xMin, yMin, xMax, yMax } = (input ?? {}) as Record<string, unknown>;
  const box = [xMin, yMin, xMax, yMax];
  if (!box.every((side) => typeof side === "number" && side >= -1 && side <= 2)) return undefined;
  return { xMin, yMin, xMax, yMax } as OwnerFaceBox;
}

const sessionEndpoint = (session: Session) =>
  `/v1/sessions/${encodeURIComponent(session.connection.sessionId)}/camera`;

const identityHintEndpoint = (session: Session) => `${sessionEndpoint(session)}/identity-hint`;

const identityOf = (session: Session): CameraRequestIdentity => ({
  clientId: session.connection.clientId,
  connectionEpoch: session.connection.connectionEpoch,
  cameraId: session.cameraId,
});

function sameConnection(left: CameraConnection | undefined, right: CameraConnection) {
  return (
    left !== undefined &&
    left.sessionId === right.sessionId &&
    left.connectionEpoch === right.connectionEpoch &&
    left.clientId === right.clientId
  );
}

export function createCameraHost(
  ports: CameraHostPorts,
  probe = activeShare,
  openStream = cameraStream,
  follow?: CameraFollow,
): CameraHost {
  let session: Session | undefined;
  let prepared: { cameraId: string; nativeSession: string } | undefined;
  let preparing = 0;

  const close = async (closing: Session, end: CameraFollowEnd) => {
    if (session === closing) {
      session = undefined;
      ports.onActive(false);
    }
    // Lets go of the motors before the share is closed here.
    const released = follow?.close(closing.cameraId, end);
    // A frame or identity hint already on its way must not reach the daemon after the DELETE.
    closing.stream?.close();
    closing.sending?.abort.abort();
    closing.identityHintSending?.abort.abort();
    await Promise.all([closing.sending?.done, closing.identityHintSending?.done]);
    await ports
      .remove({
        endpoint: sessionEndpoint(closing),
        headers: cameraRequestHeaders(identityOf(closing)),
      })
      .catch(() => {});
    await released;
  };

  const stop = async (reason: CameraHostStopReason) => {
    preparing++;
    prepared = undefined;
    const current = session;
    if (!current) return;
    // The page lets go of the device first; the DELETE can take a moment.
    ports.onStopped(current.cameraId, reason);
    await close(current, followEnd(reason));
  };

  return {
    async prepareShared(cameraId) {
      const connection = ports.connection();
      if (!connection || !ports.canShowCamera() || !isCameraId(cameraId))
        throw Error("No active camera call.");
      prepared = undefined;
      const attempt = ++preparing;
      const nativeSession = await probe();
      if (
        attempt !== preparing ||
        !sameConnection(ports.connection(), connection) ||
        !ports.canShowCamera()
      )
        throw Error("The camera call has ended.");
      if (!nativeSession) return false;
      // Pin the first frame to the native opt-in we just checked. Never pass its ID to the page.
      prepared = { cameraId, nativeSession };
      return true;
    },
    begin(input) {
      const request = input as
        | {
            shared?: unknown;
            cameraId?: unknown;
            callId?: unknown;
            sessionId?: unknown;
            connectionEpoch?: unknown;
          }
        | null
        | undefined;
      if (
        !request ||
        typeof request !== "object" ||
        !isCameraId(request.cameraId) ||
        typeof request.sessionId !== "string" ||
        !Number.isInteger(request.connectionEpoch)
      )
        return { ok: false, reason: "The camera request is not valid" };
      const connection = ports.connection();
      if (
        !connection ||
        connection.sessionId !== request.sessionId ||
        connection.connectionEpoch !== request.connectionEpoch
      )
        return { ok: false, reason: "The voice call is not connected" };
      if (!ports.canShowCamera())
        return {
          ok: false,
          reason: "The camera needs the floating voice bubble, which is not available.",
        };
      const previous = session;
      preparing++;
      session = {
        stream:
          request.shared === true
            ? openStream(
                prepared?.cameraId === request.cameraId ? prepared.nativeSession : undefined,
              )
            : undefined,
        cameraId: request.cameraId,
        connection: { ...connection },
      };
      prepared = undefined;
      if (previous) void close(previous, "interrupted");
      else ports.onActive(true);
      const { stream } = session;
      if (stream && typeof request.callId === "string")
        follow?.open({
          cameraId: request.cameraId,
          callId: request.callId,
          share: stream.activeShare,
        });
      return { ok: true };
    },

    async sharedView(cameraId) {
      const current = session;
      const valid = () =>
        current &&
        session === current &&
        current.cameraId === cameraId &&
        ports.canShowCamera() &&
        sameConnection(ports.connection(), current.connection);
      if (!current?.stream || !valid()) return "ended";
      const image = await current.stream.read();
      if (!valid()) return "ended";
      if (typeof image === "string" || !follow?.held(image.capturedAtMs ?? Date.now()))
        return image;
      return { ...image, held: true };
    },
    async frame(input) {
      const current = session;
      if (!current) return "ended";
      const checked = parseCameraFrame(input);
      if (!checked.ok || checked.frame.cameraId !== current.cameraId) return "ended";
      if (!sameConnection(ports.connection(), current.connection)) {
        await stop("connection-changed");
        return "ended";
      }
      // One from just before a search. It goes nowhere, and the camera is still fine.
      if (follow?.searching(current.cameraId)) return "accepted";
      if (current.sending) return "failed";
      const abort = new AbortController();
      const share = current.stream?.activeShare();
      const request = ports.post({
        endpoint: sessionEndpoint(current),
        headers: {
          ...cameraFrameHeaders(identityOf(current), checked.frame),
          ...(share ? { "X-Camera-Share": share } : {}),
        },
        body: cameraFrameBody(checked.frame),
        signal: abort.signal,
      });
      const done = request.then(
        () => {},
        () => {},
      );
      current.sending = { abort, done };
      let outcome: { ok: boolean; status?: number };
      try {
        outcome = await request;
      } catch {
        outcome = { ok: false };
      } finally {
        if (current.sending?.abort === abort) current.sending = undefined;
      }
      if (session !== current) return "ended";
      if (outcome.ok) return "accepted";
      return outcome.status !== undefined && outcome.status >= 400 && outcome.status < 500
        ? "refused"
        : "failed";
    },

    async identityHint(input) {
      const current = session;
      if (
        !current ||
        !ports.canShowCamera() ||
        (current.stream && !current.stream.activeShare()) ||
        // It can be about a picture from a search that has just ended. The page tries again.
        follow?.held(Date.now() - IDENTITY_HINT_AGE_MS) ||
        !input ||
        typeof input !== "object" ||
        Array.isArray(input)
      )
        return { accepted: false };
      const payload = input as { cameraId?: unknown; hint?: unknown };
      if (!isCameraId(payload.cameraId) || payload.cameraId !== current.cameraId)
        return { accepted: false };
      if (!payload.hint || typeof payload.hint !== "object" || Array.isArray(payload.hint))
        return { accepted: false };
      if (!sameConnection(ports.connection(), current.connection)) return { accepted: false };
      let body: Uint8Array<ArrayBuffer>;
      try {
        const { faceCount, atMs, ownerFaceIndex, ownerBox, kind } = payload.hint as Record<
          string,
          unknown
        >;
        const box = ownerBox as Record<string, unknown> | undefined;
        if (
          (kind !== undefined && kind !== "match" && kind !== "lost") ||
          !Number.isSafeInteger(faceCount) ||
          !Number.isFinite(atMs) ||
          (ownerFaceIndex !== undefined && !Number.isSafeInteger(ownerFaceIndex)) ||
          (box && ![box.xMin, box.yMin, box.xMax, box.yMax].every(Number.isFinite))
        )
          return { accepted: false };
        body = new TextEncoder().encode(
          JSON.stringify({
            kind,
            faceCount,
            atMs,
            ownerFaceIndex,
            ...(box
              ? { ownerBox: { xMin: box.xMin, yMin: box.yMin, xMax: box.xMax, yMax: box.yMax } }
              : {}),
          }),
        );
      } catch {
        return { accepted: false };
      }
      if (body.byteLength > 4 * 1024) return { accepted: false };
      current.identityHintSending?.abort.abort();
      const abort = new AbortController();
      const request = ports.post({
        endpoint: identityHintEndpoint(current),
        headers: {
          ...cameraRequestHeaders(identityOf(current)),
          "Content-Type": "application/json",
        },
        body,
        signal: abort.signal,
        timeoutMs: IDENTITY_HINT_TIMEOUT_MS,
      });
      const done = request.then(
        () => {},
        () => {},
      );
      current.identityHintSending = { abort, done };
      try {
        const outcome = await request;
        return { accepted: session === current && outcome.ok };
      } catch {
        return { accepted: false };
      } finally {
        if (current.identityHintSending?.abort === abort) current.identityHintSending = undefined;
      }
    },

    followSighting(input) {
      const { cameraId, sighting, inSight } = (input ?? {}) as Record<string, unknown>;
      const current = session;
      if (!current?.stream || current.cameraId !== cameraId) return;
      if (!sameConnection(ports.connection(), current.connection)) return;
      if (sighting === null) return follow?.see(current.cameraId, null, inSight === true);
      const { box, capturedAtMs, verifiedAtMs, strongAtMs } = (sighting ?? {}) as Record<
        string,
        unknown
      >;
      const face = faceBox(box);
      if (!face || !Number.isFinite(capturedAtMs) || !Number.isFinite(verifiedAtMs)) return;
      follow?.see(current.cameraId, {
        box: face,
        capturedAtMs: capturedAtMs as number,
        verifiedAtMs: verifiedAtMs as number,
        ...(Number.isFinite(strongAtMs) ? { strongAtMs: strongAtMs as number } : {}),
      });
    },

    followLook(input) {
      const { cameraId, capturedAtMs, faces } = (input ?? {}) as Record<string, unknown>;
      const current = session;
      if (!current?.stream || current.cameraId !== cameraId) return;
      if (!sameConnection(ports.connection(), current.connection)) return;
      if (!Number.isFinite(capturedAtMs) || !Array.isArray(faces)) return;
      const boxes = faces.map(faceBox).filter((box) => box !== undefined);
      if (boxes.length !== faces.length) return;
      follow?.look(current.cameraId, {
        capturedAtMs: capturedAtMs as number,
        faces: boxes,
      });
    },

    searching() {
      const current = session;
      const looking = () => !!current && !!follow?.searching(current.cameraId);
      if (!current || !looking()) return undefined;
      const tell = async () => {
        // The daemon takes a picture that is still on its way as the end of the search.
        await current.sending?.done;
        if (session !== current || !looking()) return session === current;
        const { ok } = await ports.post({
          endpoint: `${sessionEndpoint(current)}/searching`,
          headers: cameraRequestHeaders(identityOf(current)),
          body: new Uint8Array(),
          signal: new AbortController().signal,
        });
        return ok;
      };
      return tell().catch(() => false);
    },

    async followSet(cameraId, on) {
      const current = session;
      if (current && current.cameraId === cameraId && typeof on === "boolean")
        await follow?.set(current.cameraId, on);
    },

    async end(cameraId, reason) {
      const current = session;
      if (!current || current.cameraId !== cameraId) return;
      await close(current, followEnd(reason));
    },

    stop,

    async reconcile() {
      if (session && !sameConnection(ports.connection(), session.connection))
        await stop("connection-changed");
    },

    active: () => session !== undefined,
  };
}
