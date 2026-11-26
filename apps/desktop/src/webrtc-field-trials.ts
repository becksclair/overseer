const warpTrials = ["WebRTC-ForceDtls13", "WebRTC-IceHandshakeDtls", "WebRTC-Sctp-Snap"];

/** Chromium encodes field trials as name/group/ pairs. Preserve explicit choices, including Disabled. */
export function withWebRtcWarpTrials(existing: string): string {
  const fields = existing.replace(/\/$/, "").split("/");
  const configured = new Set(
    fields.filter((_, index) => index % 2 === 0).map((trial) => trial.replace(/^\*/, "")),
  );
  const missing = warpTrials.filter((trial) => !configured.has(trial));
  if (!missing.length) return existing;
  // Leave an unrecognized operator-supplied switch intact.
  if (existing && (fields.length % 2 !== 0 || fields.some((field) => !field))) return existing;
  return (
    (existing && !existing.endsWith("/") ? existing + "/" : existing) +
    missing.map((trial) => trial + "/Enabled/").join("")
  );
}
