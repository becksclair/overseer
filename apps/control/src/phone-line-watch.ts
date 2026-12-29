import type { Database } from "bun:sqlite";
import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS } from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";

/** An app update, a restart of the phone and a change of network take less. */
export const STAYS_DOWN_MS = 5 * 60_000;
const DOWN = "phone-line-down";
const BACK = "phone-line-back";

/** Tells the owner once that the phone line stays down, and once that it is back. */
export class PhoneLineWatch {
  #line: string | null;
  /** The owner knows that the line is down, also after they removed the message. */
  #isTold = false;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #stops: ReadonlyArray<() => void>;

  constructor(
    private readonly database: Database,
    private readonly bridge: PhoneLineControlBridge,
    private readonly store: PhoneErrandStore,
  ) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS phone_line_phones (
        device_id TEXT PRIMARY KEY,
        has_dialer_role INTEGER NOT NULL CHECK (has_dialer_role IN (0, 1))
      ) STRICT;
    `);
    this.#line = bridge.fullLineDeviceId();
    this.#stops = [
      bridge.onReachChange(() => this.#look()),
      bridge.onCallStateChange(() => this.#rememberRole()),
    ];
    this.#look();
  }

  close(): void {
    for (const stop of this.#stops) stop();
    clearTimeout(this.#timer);
  }

  #look() {
    const line = this.bridge.fullLineDeviceId();
    if (line !== this.#line) {
      // What was said of another phone is over, and it did not come back.
      this.#line = line;
      this.#settle();
    }
    if (!line) return;
    if (this.bridge.snapshot({ kind: "device", deviceId: line }).connected) {
      if (this.#settle())
        this.#say(
          BACK,
          "Phone line back",
          "The phone with your phone line can be reached again.",
          "The phone line is back.",
        );
      return;
    }
    if (this.#isTold || this.#timer) return;
    this.#timer = setTimeout(() => this.#tell(line), STAYS_DOWN_MS);
    this.#timer.unref?.();
  }

  #tell(line: string) {
    this.#timer = undefined;
    // Only a phone with Overseer as its phone app stays connected and takes calls.
    if (!this.#hadRole(line)) return;
    this.#isTold = true;
    this.store.reportDeviceHealth({ key: BACK, alert: null });
    this.#say(
      DOWN,
      "Phone line down",
      "The phone with your phone line cannot be reached, so your assistant can neither take nor place calls on it. Check that it is on and online, and open Overseer on it.",
    );
  }

  /** What the phone last said, also to the daemon before a restart. Unknown until it says it. */
  #hadRole(line: string): boolean | undefined {
    const row = this.database
      .query<{ role: number }, [string]>(
        "SELECT has_dialer_role AS role FROM phone_line_phones WHERE device_id = ?",
      )
      .get(line);
    return row ? row.role === 1 : undefined;
  }

  #rememberRole() {
    const line = this.bridge.fullLineDeviceId();
    const hasRole = line ? this.bridge.currentCallState(line)?.hasDialerRole : undefined;
    if (!line || hasRole === undefined || hasRole === this.#hadRole(line)) return;
    this.database
      .query("INSERT OR REPLACE INTO phone_line_phones(device_id, has_dialer_role) VALUES (?, ?)")
      .run(line, hasRole ? 1 : 0);
  }

  /** Ends an outage. Returns whether the owner had been told, also by the daemon before a restart. */
  #settle(): boolean {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const wasTold = this.store.reportDeviceHealth({ key: DOWN, alert: null }) || this.#isTold;
    this.#isTold = false;
    return wasTold;
  }

  #say(key: string, title: string, summary: string, lockScreenSummary?: string) {
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    this.store.reportDeviceHealth({ key, alert: { title, summary, expiresAt }, lockScreenSummary });
  }
}
