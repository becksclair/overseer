import { GoogleAuth } from "google-auth-library";
import type { HandoffPush, PhoneLineWakePush } from "./android-handoffs.ts";

export function fcmHandoffPush(projectId: string): HandoffPush {
  const auth = new GoogleAuth({
    projectId,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  return async (token, handoffId, expiresAt) => {
    const accessToken = await auth.getAccessToken();
    const ttlSeconds = Math.floor((expiresAt - Date.now()) / 1000);
    if (!accessToken || ttlSeconds <= 0) throw new Error("FCM handoff unavailable");
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token,
            data: { handoffId },
            android: { priority: "HIGH", ttl: `${ttlSeconds}s` },
          },
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`FCM handoff failed (HTTP ${response.status})`);
  };
}

/**
 * Zero-PII FCM high-priority Doze wake push for phone-line devices.
 * Sends strictly `{ phoneLineWake: "<opaque-uuid>" }` with no phone numbers or call details.
 */
export function fcmPhoneLineWakePush(projectId: string): PhoneLineWakePush {
  const auth = new GoogleAuth({
    projectId,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  return async (token, wakeId, ttlSeconds = 60) => {
    const accessToken = await auth.getAccessToken();
    const boundedTtl = Math.max(10, Math.min(300, Math.floor(ttlSeconds)));
    if (!accessToken) throw new Error("FCM phone-line wake unavailable");
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token,
            data: { phoneLineWake: wakeId },
            android: { priority: "HIGH", ttl: `${boundedTtl}s` },
          },
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`FCM phone-line wake failed (HTTP ${response.status})`);
  };
}
