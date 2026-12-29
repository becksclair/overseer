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
  readonly #stop: () => void;

  constructor(
    private readonly bridge: PhoneLineControlBridge,
    private readonly store: PhoneErrandStore,
  ) {
    this.#line = bridge.fullLineDeviceId();
    this.#stop = bridge.onReachChange(() => this.#look());
    this.#look();
  }

  close(): void {
    this.#stop();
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
          "The phone can be reached again. Your assistant takes and places calls as before.",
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
    // Overseer is not the phone app there, so the phone does not stay connected and takes no calls.
    if (this.bridge.currentCallState(line)?.hasDialerRole === false) return;
    this.#isTold = true;
    this.store.reportDeviceHealth({ key: BACK, alert: null });
    this.#say(
      DOWN,
      "Phone line down",
      "The phone cannot be reached, so your assistant takes and places no calls. Check that the phone is on and online, and open Overseer on it.",
    );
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
