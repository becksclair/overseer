import type { DeviceCalendar } from "./device-calendar.ts";

/** Null means the device stopped sharing. An empty event list is still a shared calendar. */
export type SharedCalendar = {
  snapshot: DeviceCalendar | null;
  timeZone?: string;
  /** Fingerprint of the calendars the snapshot covers. A new scope does not mean cancelled plans. */
  scope?: string;
};

const INTERVAL_MS = 1_000;

/** Limits how often one connection can deliver its calendar and always keeps the newest state. */
export class CallCalendarInbox {
  #pending: SharedCalendar | undefined;
  #timer: Timer | undefined;
  #delivered: "shared" | "ended" | undefined;

  constructor(private readonly deliver: (calendar: SharedCalendar) => void) {}

  receive(calendar: SharedCalendar) {
    // A withdrawal never waits behind the limit.
    if (!calendar.snapshot) {
      this.#pending = undefined;
      if (this.#delivered !== "ended") this.#send(calendar);
    } else if (this.#timer) this.#pending = calendar;
    else this.#send(calendar);
  }

  close() {
    clearTimeout(this.#timer);
    this.#timer = this.#pending = undefined;
  }

  #send(calendar: SharedCalendar) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      const next = this.#pending;
      this.#timer = this.#pending = undefined;
      if (next) this.#send(next);
    }, INTERVAL_MS);
    this.#delivered = calendar.snapshot ? "shared" : "ended";
    this.deliver(calendar);
  }
}
