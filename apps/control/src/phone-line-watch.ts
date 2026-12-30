import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS, type VoiceLocale } from "@overseer/protocol";
import { ownerLanguage } from "./caller-messages.ts";
import type { Ledger } from "./ledger.ts";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";

/** An app update, a restart of the phone and a change of network take less. */
export const STAYS_DOWN_MS = 5 * 60_000;
const DOWN = "phone-line-down";
const BACK = "phone-line-back";

const TEXTS = {
  en: {
    [BACK]: {
      title: "Phone line back",
      summary: "The phone with your phone line can be reached again.",
      lockScreen: "The phone line is back.",
    },
    [DOWN]: {
      title: "Phone line down",
      summary:
        "The phone with your phone line cannot be reached, so your assistant can neither take nor place calls on it. Check that it is on and online, and open Overseer on it.",
      lockScreen: undefined,
    },
  },
  "es-ES": {
    [BACK]: {
      title: "La línea de teléfono vuelve a funcionar",
      summary: "Ya se puede conectar otra vez con el móvil que tiene tu línea de teléfono.",
      lockScreen: "La línea de teléfono vuelve a funcionar.",
    },
    [DOWN]: {
      title: "La línea de teléfono no funciona",
      summary:
        "No se puede conectar con el móvil que tiene tu línea de teléfono, así que tu asistente no puede recibir ni hacer llamadas con él. Comprueba que está encendido y conectado a internet y abre Overseer en él.",
      lockScreen: undefined,
    },
  },
  "it-IT": {
    [BACK]: {
      title: "La linea telefonica funziona di nuovo",
      summary: "Il cellulare con la tua linea telefonica è di nuovo raggiungibile.",
      lockScreen: "La linea telefonica funziona di nuovo.",
    },
    [DOWN]: {
      title: "La linea telefonica non funziona",
      summary:
        "Il cellulare con la tua linea telefonica non è raggiungibile. La tua assistente non può usarlo per ricevere o fare chiamate. Controlla che sia acceso e collegato a Internet e apri Overseer sul telefono.",
      lockScreen: undefined,
    },
  },
} satisfies Record<VoiceLocale, unknown>;

/** Tells the owner once that the phone line stays down, and once that it is back. */
export class PhoneLineWatch {
  #line: string | null;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #stops: ReadonlyArray<() => void>;

  constructor(
    private readonly ledger: Ledger,
    private readonly bridge: PhoneLineControlBridge,
  ) {
    // What has to outlast a restart: whether the phone last had Overseer as its phone app, and
    // whether the owner knows that it is away.
    ledger.database.exec(`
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
    this.ledger.database.query("DELETE FROM phone_line_phones WHERE device_id = ?").run(deviceId);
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
    const back = this.#noticeOf(BACK);
    this.#setTold(line, 0);
    this.ledger.phoneErrands.reportDeviceHealth({ key: DOWN, alert: null });
    this.ledger.phoneErrands.reportDeviceHealth(...back);
  }

  #tell(line: string) {
    this.#timer = undefined;
    // Only a phone with Overseer as its phone app stays connected and takes calls.
    if (!this.#phone(line)?.has_dialer_role) return;
    const down = this.#noticeOf(DOWN);
    this.#setTold(line, 1);
    this.ledger.phoneErrands.reportDeviceHealth({ key: BACK, alert: null });
    this.ledger.phoneErrands.reportDeviceHealth(...down);
  }

  /** This phone is not the line any more, so nothing that was said of it holds. */
  #drop(line: string) {
    this.#stopWaiting();
    this.#setTold(line, 0);
    for (const key of [DOWN, BACK])
      this.ledger.phoneErrands.reportDeviceHealth({ key, alert: null });
  }

  #stopWaiting() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #phone(line: string) {
    return this.ledger.database
      .query<{ has_dialer_role: 0 | 1; is_told: 0 | 1 }, [string]>(
        "SELECT has_dialer_role, is_told FROM phone_line_phones WHERE device_id = ?",
      )
      .get(line);
  }

  #setTold(line: string, isTold: 0 | 1) {
    this.ledger.database
      .query("UPDATE phone_line_phones SET is_told = ? WHERE device_id = ?")
      .run(isTold, line);
  }

  #rememberRole() {
    const line = this.bridge.fullLineDeviceId();
    const state = line && this.bridge.currentCallState(line);
    if (!state) return;
    const hasRole = state.hasDialerRole ? 1 : 0;
    if (this.#phone(line)?.has_dialer_role === hasRole) return;
    this.ledger.database
      .query(
        `INSERT INTO phone_line_phones(device_id, has_dialer_role) VALUES (?, ?)
         ON CONFLICT(device_id) DO UPDATE SET has_dialer_role = excluded.has_dialer_role`,
      )
      .run(line, hasRole);
  }

  /** Made before it counts as told, so that they are told if it cannot be made. */
  #noticeOf(key: typeof DOWN | typeof BACK) {
    const locale = ownerLanguage(this.ledger);
    const { title, summary, lockScreen: lockScreenSummary } = TEXTS[locale][key];
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    return [{ key, alert: { title, summary, expiresAt }, lockScreenSummary }, locale] as const;
  }
}
