export function untilCallEnds<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Chromium may report granted while macOS is still showing its native prompt. */
export async function waitForMicrophoneAccess(
  nativeAccess: Promise<{ granted: true } | { granted: false; reason: string }>,
  browserPermission: Promise<Pick<PermissionStatus, "state"> | undefined>,
  capture: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  const [access, permission] = await untilCallEnds(
    Promise.all([nativeAccess, browserPermission]),
    signal,
  );
  if (!access.granted) throw new Error(access.reason);
  if (permission?.state !== "granted") await untilCallEnds(capture, signal);
}

/**
 * Checks whether inbound audio has actually started arriving or playing on a peer connection
 * (real RTP `inbound-rtp` audio bytes/packets > 0 or non-silent analyser energy, never `ontrack`).
 */
export async function hasInboundAudioStarted(input: {
  peer: Pick<RTCPeerConnection, "getStats"> | undefined;
  isAudible?: () => boolean;
}): Promise<boolean> {
  if (input.isAudible?.()) return true;
  if (!input.peer || typeof input.peer.getStats !== "function") return false;
  try {
    const stats = await input.peer.getStats();
    let started = false;
    stats.forEach((report) => {
      if (started || !report || typeof report !== "object") return;
      const entry = report as {
        type?: unknown;
        kind?: unknown;
        mediaType?: unknown;
        bytesReceived?: unknown;
        packetsReceived?: unknown;
      };
      if (entry.type !== "inbound-rtp") return;
      const kind = entry.kind ?? entry.mediaType;
      if (kind !== "audio") return;
      if (
        (typeof entry.bytesReceived === "number" && entry.bytesReceived > 0) ||
        (typeof entry.packetsReceived === "number" && entry.packetsReceived > 0)
      ) {
        started = true;
      }
    });
    return started;
  } catch {
    return false;
  }
}
