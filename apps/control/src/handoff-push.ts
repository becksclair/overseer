import { GoogleAuth } from "google-auth-library";
import type { HandoffPush, PhoneLineWakePush } from "./android-handoffs.ts";
import type { PhoneRefresh } from "./phone-readings.ts";
import type { PhoneFilesPush } from "./phone-files.ts";
import type { PhoneTextsPush } from "./phone-texts.ts";
import type { PhoneInboxPush } from "./phone-inbox-delivery.ts";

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

/**
 * Wakes a locked phone to fetch its private inbox notifications. The message holds only an opaque
 * ID, and Firebase keeps it for an offline phone until `ttlSeconds` passes.
 *
 * Firebase delays collapsible messages after a burst of 20 to one phone, so a wake that alerts the
 * owner is not one. It drops the messages it holds once more than 100 wait and tells the phone,
 * which then fetches everything.
 */
export function fcmPhoneInboxPush(projectId: string): PhoneInboxPush {
  const send = phonePush(projectId);
  return (token, id, wake) => send(token, "phoneInbox", id, wake);
}

/** Someone waits for the answer, so this wakes a sleeping phone. It names no person and no text. */
export function fcmPhoneTexts(projectId: string): PhoneTextsPush {
  const send = phonePush(projectId);
  return (token) =>
    send(token, "phoneTexts", crypto.randomUUID(), { ttlSeconds: 15, urgent: true });
}

/** The same for a search, a look or a save on a phone. It names none of them. */
export function fcmPhoneFiles(projectId: string): PhoneFilesPush {
  const send = phonePush(projectId);
  return (token) =>
    send(token, "phoneFiles", crypto.randomUUID(), { ttlSeconds: 20, urgent: true });
}

/**
 * A silent request, collapsible unless it is urgent. The answer travels over the paired device
 * connection, and what is asked for is only told there.
 */
export function fcmPhoneRefresh(projectId: string): PhoneRefresh {
  const send = phonePush(projectId);
  return (token, kind, urgent = false) =>
    send(token, kind === "location" ? "phoneLocation" : "phoneCalendar", crypto.randomUUID(), {
      ttlSeconds: 15,
      urgent,
    });
}

/** Wakes a phone for an appointment to save. One that is off now gets it when it is back. */
export function fcmPhoneAppointments(projectId: string) {
  const send = phonePush(projectId);
  // The longest that Firebase keeps a message for a phone.
  const ttlSeconds = 28 * 86_400;
  return (token: string) =>
    send(token, "phoneCalendar", crypto.randomUUID(), { ttlSeconds, urgent: true });
}

function phonePush(projectId: string) {
  const auth = new GoogleAuth({
    projectId,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  return async (
    token: string,
    key: string,
    wakeId: string,
    { ttlSeconds, urgent }: Parameters<PhoneInboxPush>[2],
  ) => {
    const accessToken = await auth.getAccessToken();
    if (!accessToken) throw new Error("FCM phone wake unavailable");
    const response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token,
            data: { [key]: wakeId },
            android: {
              ttl: `${ttlSeconds}s`,
              ...(urgent
                ? { priority: "HIGH" }
                : { priority: "NORMAL", collapse_key: key === "phoneInbox" ? "phone-inbox" : key }),
            },
          },
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`FCM phone wake failed (HTTP ${response.status})`);
  };
}
