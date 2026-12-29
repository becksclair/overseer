import type { Database } from "bun:sqlite";
import type { PhoneAction } from "./device-tools.ts";

export const HANDOFF_TTL_MS = 10 * 60_000;
export const PHONE_LINE_WAKE_TTL_SECONDS = 60;
type WalkAction = Extract<PhoneAction, { kind: "walk_to" }>;
type HandoffResult = { status: "queued" | "awaiting_tap" | "unavailable"; message: string };
export type HandoffPush = (token: string, id: string, expiresAt: number) => Promise<void>;
export type PhoneLineWakePush = (
  token: string,
  wakeId: string,
  ttlSeconds?: number,
) => Promise<void>;

export class AndroidHandoffs {
  readonly #receipts = new Map<string, () => void>();

  constructor(
    private readonly database: Database,
    private readonly push?: HandoffPush,
    private readonly phoneLineWakePush?: PhoneLineWakePush,
  ) {
    this.purgeExpired();
  }

  private purgeExpired() {
    this.database.query("DELETE FROM android_handoffs WHERE expires_at <= ?").run(Date.now());
  }

  active(deviceId: string) {
    return !!this.database
      .query("SELECT 1 FROM android_devices WHERE device_id = ? AND status = 'active'")
      .get(deviceId);
  }

  tokenForDevice(deviceId: string): string | null {
    const row = this.database
      .query<{ token: string }, [string]>(
        `SELECT t.token
           FROM android_handoff_tokens t
           JOIN android_devices d USING (device_id)
          WHERE t.device_id = ? AND d.status = 'active'`,
      )
      .get(deviceId);
    return row?.token ?? null;
  }

  /**
   * Sends a zero-PII high-priority FCM data-only wake push (`{ phoneLineWake: "<uuid>" }`)
   * to nudge a Doze-sleeping phone-line device to reconnect its SSE command stream.
   */
  async sendPhoneLineWake(deviceId: string): Promise<boolean> {
    if (!this.phoneLineWakePush) return false;
    const token = this.tokenForDevice(deviceId);
    if (!token) return false;
    const wakeId = crypto.randomUUID();
    await this.phoneLineWakePush(token, wakeId, PHONE_LINE_WAKE_TTL_SECONDS);
    return true;
  }

  /** Every push needs a token. Only walking directions also need a phone that can show them. */
  register(deviceId: string, token: string | null, walkingDirections = true) {
    if (!this.active(deviceId)) return false;
    if (token === null)
      this.database.query("DELETE FROM android_handoff_tokens WHERE device_id = ?").run(deviceId);
    else
      // Re-enrollment can rotate the credential while retaining the same FCM installation token.
      this.database
        .query(
          "INSERT OR REPLACE INTO android_handoff_tokens(device_id, token, walking_directions) VALUES (?, ?, ?)",
        )
        .run(deviceId, token, walkingDirections ? 1 : 0);
    return true;
  }

  pending(deviceId: string) {
    this.purgeExpired();
    return this.database
      .query<{ id: string }, [string]>(
        "SELECT id FROM android_handoffs WHERE device_id = ? AND acknowledged = 0 ORDER BY rowid",
      )
      .all(deviceId)
      .map(({ id }) => id);
  }

  get(deviceId: string, id: string) {
    const row = this.database
      .query<{ action_json: string; expires_at: number }, [string, string, number]>(
        `SELECT action_json, expires_at FROM android_handoffs
          WHERE device_id = ? AND id = ? AND expires_at > ? AND acknowledged = 0`,
      )
      .get(deviceId, id, Date.now());
    return row && { action: JSON.parse(row.action_json) as WalkAction, expiresAt: row.expires_at };
  }

  acknowledge(deviceId: string, id: string) {
    const { changes } = this.database
      .query(
        `UPDATE android_handoffs SET acknowledged = 1, action_json = '{}'
          WHERE device_id = ? AND id = ? AND expires_at > ?`,
      )
      .run(deviceId, id, Date.now());
    if (changes) this.#receipts.get(id)?.();
    return changes > 0;
  }

  async send(
    { kind, label, latitude, longitude }: WalkAction,
    eligible: (deviceId: string) => boolean = () => true,
  ): Promise<HandoffResult> {
    this.purgeExpired();
    const targets = this.database
      .query<{ device_id: string; token: string }, []>(
        `SELECT device_id, token FROM android_handoff_tokens JOIN android_devices USING (device_id)
          WHERE status = 'active' AND walking_directions = 1`,
      )
      .all()
      .filter(({ device_id }) => eligible(device_id));
    if (targets.length !== 1)
      return {
        status: "unavailable",
        message: targets.length
          ? "Multiple enrolled phones can receive directions. A single phone is required."
          : "No enrolled Android phone has registered for directions notifications.",
      };
    const target = targets[0]!;
    const id = crypto.randomUUID();
    const expiresAt = Date.now() + HANDOFF_TTL_MS;
    this.database
      .query(
        "INSERT INTO android_handoffs(id, device_id, action_json, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, target.device_id, JSON.stringify({ kind, label, latitude, longitude }), expiresAt);

    const queued: HandoffResult = {
      status: "queued",
      message:
        "Directions are queued for up to ten minutes. If the notification hasn’t appeared, open Overseer on the phone to collect them.",
    };
    if (!this.push) return queued;
    const receipt = Promise.withResolvers<HandoffResult>();
    this.#receipts.set(id, () =>
      receipt.resolve({
        status: "awaiting_tap",
        message: "The phone posted the directions notification. Tap it to open walking directions.",
      }),
    );
    const timeout = setTimeout(() => receipt.resolve(queued), 2500);
    try {
      // FCM acceptance only wakes the app. A device-authenticated acknowledgement confirms posting.
      void this.push(target.token, id, expiresAt).catch(() => receipt.resolve(queued));
      return await receipt.promise;
    } finally {
      clearTimeout(timeout);
      this.#receipts.delete(id);
    }
  }
}
