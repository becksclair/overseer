import type { mountPausedReminders } from "@overseer/ui";

type ResumeResult = Awaited<ReturnType<Parameters<typeof mountPausedReminders>[1]["resume"]>>;

/** The native bridge call that re-enables exactly one shown revision. */
export type NativeResume = (options: { reminderId: string; revision: number }) => Promise<unknown>;

/**
 * Sends one resume through the native bridge and reports what is known about it. A refusal before
 * sending or an HTTP status is definite; any other failure may have reached the daemon, so it is
 * reported as unknown and never retried.
 */
export async function resumeThroughBridge(
  resume: NativeResume,
  connected: boolean,
  reminderId: string,
  revision: number,
): Promise<ResumeResult> {
  if (!connected) return { ok: false, status: 503, message: "this phone isn't connected" };
  try {
    await resume({ reminderId, revision });
    return { ok: true };
  } catch (error) {
    const code = String((error as { code?: unknown }).code);
    // The shared panel recognises the daemon's own words for a one-off whose time has passed.
    if (code === "REMINDER_EXPIRED")
      return { ok: false, status: 400, message: "dueAt has passed; create a new reminder instead" };
    if (code === "INVALID_ARGUMENT")
      return { ok: false, status: 400, message: "its ID or revision is invalid" };
    const status = /^HTTP_(\d{3})$/.exec(code)?.[1];
    if (status) return { ok: false, status: Number(status), message: "Overseer refused it" };
    return { ok: false, message: "the request failed" };
  }
}
