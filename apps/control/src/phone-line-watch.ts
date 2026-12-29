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
  #timer?: ReturnType<typeof setTimeout>;
  readonly #stops: ReadonlyArray<() => void>;

  constructor(
    private readonly database: Database,
    private readonly bridge: PhoneLineControlBridge,
    private readonly store: PhoneErrandStore,
  ) {
    // What has to outlast a restart: whether the phone last had Overseer as its phone app, and
    // whether the owner knows that it is away.
    database.exec(`
      CREATE TABLE IF NOT EXISTS phone_line_phones (
        device_id TEXT PRIMARY KEY,
        has_dialer_role INTEGER NOT NULL CHECK (has_dialer_role IN (0, 1)),
        is_told INTEGER NOT NULL DEFAULT 0 CHECK (is_told IN (0, 1))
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
    this.#stopWaiting();
  }

  /** The owner removed this phone. */
  forget(deviceId: string): void {
    if (deviceId === this.#line) this.#drop(deviceId);
    this.database.query("DELETE FROM phone_line_phones WHERE device_id = ?").run(deviceId);
  }

  #look() {
    const line = this.bridge.fullLineDeviceId();
    if (line !== this.#line) {
      if (this.#line) this.#drop(this.#line);
      this.#line = line;
    }
    if (!line) return;
    const isTold = this.#phone(line)?.is_told === 1;
    if (!this.bridge.snapshot({ kind: "device", deviceId: line }).connected) {
      if (isTold || this.#timer) return;
      this.#timer = setTimeout(() => this.#tell(line), STAYS_DOWN_MS);
      this.#timer.unref?.();
      return;
    }
    this.#stopWaiting();
    if (!isTold) return;
    this.#setTold(line, 0);
    this.store.reportDeviceHealth({ key: DOWN, alert: null });
    this.#say(
      BACK,
      "Phone line back",
      "The phone with your phone line can be reached again.",
      "The phone line is back.",
    );
  }

  #tell(line: string) {
    this.#timer = undefined;
    // Only a phone with Overseer as its phone app stays connected and takes calls.
    if (!this.#phone(line)?.has_dialer_role) return;
    this.#setTold(line, 1);
    this.store.reportDeviceHealth({ key: BACK, alert: null });
    this.#say(
      DOWN,
      "Phone line down",
      "The phone with your phone line cannot be reached, so your assistant can neither take nor place calls on it. Check that it is on and online, and open Overseer on it.",
    );
  }

  /** This phone is not the line any more, so nothing that was said of it holds. */
  #drop(line: string) {
    this.#stopWaiting();
    this.#setTold(line, 0);
    for (const key of [DOWN, BACK]) this.store.reportDeviceHealth({ key, alert: null });
  }

  #stopWaiting() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #phone(line: string) {
    return this.database
      .query<{ has_dialer_role: 0 | 1; is_told: 0 | 1 }, [string]>(
        "SELECT has_dialer_role, is_told FROM phone_line_phones WHERE device_id = ?",
      )
      .get(line);
  }

  #setTold(line: string, isTold: 0 | 1) {
    this.database
      .query("UPDATE phone_line_phones SET is_told = ? WHERE device_id = ?")
      .run(isTold, line);
  }

  #rememberRole() {
    const line = this.bridge.fullLineDeviceId();
    const state = line && this.bridge.currentCallState(line);
    if (!state) return;
    const hasRole = state.hasDialerRole ? 1 : 0;
    if (this.#phone(line)?.has_dialer_role === hasRole) return;
    this.database
      .query(
        `INSERT INTO phone_line_phones(device_id, has_dialer_role) VALUES (?, ?)
         ON CONFLICT(device_id) DO UPDATE SET has_dialer_role = excluded.has_dialer_role`,
      )
      .run(line, hasRole);
  }

  #say(key: string, title: string, summary: string, lockScreenSummary?: string) {
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    this.store.reportDeviceHealth({ key, alert: { title, summary, expiresAt }, lockScreenSummary });
  }
}
