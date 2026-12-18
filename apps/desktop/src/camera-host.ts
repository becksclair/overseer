/**
 * The main process's side of a camera session: it checks frames from the page, sends them to the
 * daemon one request at a time, and sends the DELETE exactly once when the session ends, whoever
 * ends it. It holds the session itself so a hung or reloaded page cannot leave the daemon's copy
 * open.
 */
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
  begin(input: unknown): { ok: true } | { ok: false; reason: string };
  frame(input: unknown): Promise<CameraFrameResult>;
  /** Forwards one compact Layer 3 affect trigger snapshot to the daemon. */
  affect(input: unknown): Promise<{ accepted: boolean }>;
  /** Reports local affect readiness/baseline state to the daemon without invoking the judge. */
  affectStatus(input: unknown): Promise<{ accepted: boolean }>;
  /** The page ended the session. Does nothing when it already ended. */
  end(cameraId: unknown): Promise<void>;
  /** Ends the session on this side and tells the page. Does nothing when none is open. */
  stop(reason: CameraHostStopReason): Promise<void>;
  /** Ends the session if its control connection is no longer the open one. */
  reconcile(): Promise<void>;
  active(): boolean;
}

interface Session {
  cameraId: string;
  connection: CameraConnection;
  sending?: { abort: AbortController; done: Promise<void> };
  affectSending?: { abort: AbortController; done: Promise<void> };
  affectStatusSending?: { abort: AbortController; done: Promise<void> };
}

const AFFECT_REQUEST_TIMEOUT_MS = 8_000;
const AFFECT_STATUS_TIMEOUT_MS = 3_000;

const sessionEndpoint = (session: Session) =>
  `/v1/sessions/${encodeURIComponent(session.connection.sessionId)}/camera`;

const affectEndpoint = (session: Session) => `${sessionEndpoint(session)}/affect`;
const affectStatusEndpoint = (session: Session) => `${affectEndpoint(session)}/status`;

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

export function createCameraHost(ports: CameraHostPorts): CameraHost {
  let session: Session | undefined;

  const close = async (closing: Session) => {
    if (session === closing) {
      session = undefined;
      ports.onActive(false);
    }
    // A frame or affect request already on its way must not reach the daemon after the DELETE.
    closing.sending?.abort.abort();
    closing.affectSending?.abort.abort();
    closing.affectStatusSending?.abort.abort();
    await Promise.all([
      closing.sending?.done,
      closing.affectSending?.done,
      closing.affectStatusSending?.done,
    ]);
    await ports
      .remove({
        endpoint: sessionEndpoint(closing),
        headers: cameraRequestHeaders(identityOf(closing)),
      })
      .catch(() => {});
  };

  const stop = async (reason: CameraHostStopReason) => {
    const current = session;
    if (!current) return;
    // The page lets go of the device first; the DELETE can take a moment.
    ports.onStopped(current.cameraId, reason);
    await close(current);
  };

  return {
    begin(input) {
      const request = input as
        | { cameraId?: unknown; sessionId?: unknown; connectionEpoch?: unknown }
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
      session = { cameraId: request.cameraId, connection: { ...connection } };
      if (previous) void close(previous);
      else ports.onActive(true);
      return { ok: true };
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
      if (current.sending) return "failed";
      const abort = new AbortController();
      const request = ports.post({
        endpoint: sessionEndpoint(current),
        headers: cameraFrameHeaders(identityOf(current), checked.frame),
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

    async affect(input) {
      const current = session;
      if (!current || !input || typeof input !== "object" || Array.isArray(input))
        return { accepted: false };
      const payload = input as { cameraId?: unknown; snapshot?: unknown };
      if (!isCameraId(payload.cameraId) || payload.cameraId !== current.cameraId)
        return { accepted: false };
      if (
        !payload.snapshot ||
        typeof payload.snapshot !== "object" ||
        Array.isArray(payload.snapshot)
      )
        return { accepted: false };
      if (!sameConnection(ports.connection(), current.connection)) return { accepted: false };
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = new TextEncoder().encode(JSON.stringify(payload.snapshot));
      } catch {
        return { accepted: false };
      }
      if (body.byteLength > 64 * 1024) return { accepted: false };
      if (current.affectSending) return { accepted: false };
      const abort = new AbortController();
      const request = ports.post({
        endpoint: affectEndpoint(current),
        headers: {
          ...cameraRequestHeaders(identityOf(current)),
          "Content-Type": "application/json",
        },
        body,
        signal: abort.signal,
        timeoutMs: AFFECT_REQUEST_TIMEOUT_MS,
      });
      const done = request.then(
        () => {},
        () => {},
      );
      current.affectSending = { abort, done };
      try {
        const outcome = await request;
        return { accepted: session === current && outcome.ok };
      } catch {
        return { accepted: false };
      } finally {
        if (current.affectSending?.abort === abort) current.affectSending = undefined;
      }
    },

    async affectStatus(input) {
      const current = session;
      if (!current || !input || typeof input !== "object" || Array.isArray(input))
        return { accepted: false };
      const payload = input as { cameraId?: unknown; status?: unknown };
      if (!isCameraId(payload.cameraId) || payload.cameraId !== current.cameraId)
        return { accepted: false };
      if (!payload.status || typeof payload.status !== "object" || Array.isArray(payload.status))
        return { accepted: false };
      if (!sameConnection(ports.connection(), current.connection)) return { accepted: false };
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = new TextEncoder().encode(JSON.stringify(payload.status));
      } catch {
        return { accepted: false };
      }
      if (body.byteLength > 4 * 1024) return { accepted: false };
      current.affectStatusSending?.abort.abort();
      const abort = new AbortController();
      const request = ports.post({
        endpoint: affectStatusEndpoint(current),
        headers: {
          ...cameraRequestHeaders(identityOf(current)),
          "Content-Type": "application/json",
        },
        body,
        signal: abort.signal,
        timeoutMs: AFFECT_STATUS_TIMEOUT_MS,
      });
      const done = request.then(
        () => {},
        () => {},
      );
      current.affectStatusSending = { abort, done };
      try {
        const outcome = await request;
        return { accepted: session === current && outcome.ok };
      } catch {
        return { accepted: false };
      } finally {
        if (current.affectStatusSending?.abort === abort) current.affectStatusSending = undefined;
      }
    },

    async end(cameraId) {
      const current = session;
      if (!current || current.cameraId !== cameraId) return;
      await close(current);
    },

    stop,

    async reconcile() {
      if (session && !sameConnection(ports.connection(), session.connection))
        await stop("connection-changed");
    },

    active: () => session !== undefined,
  };
}
