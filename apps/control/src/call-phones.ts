import { createHash } from "node:crypto";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  phoneLineCallLatencyMetricsSchema,
  type PhoneLineDeviceHealth,
  phoneLineDeviceHealthSchema,
  type PhoneLineReadinessAlertEvent,
  phoneLineReadinessAlertEventSchema,
  type PhonesForCalls,
  type VoiceLocale,
} from "@overseer/protocol";
import { ownerLanguage } from "./caller-messages.ts";
import { note } from "./diagnostic-note.ts";
import type { Ledger } from "./ledger.ts";
import { canPlaceCalls, isPaired } from "./phone-pairing.ts";
import { type PhoneLineControlBridge, PhoneLineControlError } from "./phone-line-control.ts";

type Role = "full_line" | "outbound_companion";

/** What keeps a phone from placing calls, and the one thing the owner does about it. */
const MISSING = {
  en: {
    unreachable: "It cannot be reached and cannot be woken from here. Open Overseer on that phone.",
    companion_mode_off:
      "Calls for the assistant are switched off on it. Open Overseer on that phone and switch them on in the settings under Phone line.",
    call_permission_missing:
      "Overseer may not place calls on it. Open Overseer on that phone and allow it to make phone calls.",
    shizuku_not_running:
      "Shizuku is not running on it, as after every restart of the phone. Open Shizuku on that phone and start it.",
    shizuku_permission_required:
      "Overseer may not use Shizuku on it yet. Open Overseer on that phone and allow it.",
    native_audio_unavailable:
      "The assistant cannot reach the sound of calls on it. Open Overseer on that phone and look in the settings under Phone line.",
    precise_call_observer_unavailable:
      "It cannot tell when somebody picks up. Open Shizuku on that phone and check that it is running and that Overseer is allowed.",
    role_dialer_not_held:
      "Overseer is not its phone app. Make Overseer the default phone app on that phone.",
    role_conflict:
      "Overseer is its phone app, although it was chosen only for placing calls. Make the phone's own app the default phone app again.",
    vocalis_headset_disconnected: "The headset for the sound of calls is not connected to it.",
    vocalis_gateway_unhealthy: "The service for the sound of its headset is not running.",
    no_viable_audio_path: "The assistant cannot reach the sound of calls on it.",
    no_sim: "It has no SIM card or eSIM that is switched on.",
    airplane_mode: "It is in airplane mode.",
  },
  "es-ES": {
    unreachable:
      "No se puede conectar con él ni despertarlo desde aquí. Abre Overseer en ese teléfono.",
    companion_mode_off:
      "Tiene desactivadas las llamadas para la asistente. Abre Overseer en ese teléfono y actívalas en los ajustes, en Línea telefónica.",
    call_permission_missing:
      "Overseer no tiene permiso para llamar con él. Abre Overseer en ese teléfono y permítele hacer llamadas.",
    shizuku_not_running:
      "Shizuku no está en marcha, como cada vez que se reinicia el teléfono. Abre Shizuku en ese teléfono e inícialo.",
    shizuku_permission_required:
      "Overseer aún no tiene permiso para usar Shizuku en él. Abre Overseer en ese teléfono y permítelo.",
    native_audio_unavailable:
      "La asistente no tiene acceso al sonido de sus llamadas. Abre Overseer en ese teléfono y mira los ajustes, en Línea telefónica.",
    precise_call_observer_unavailable:
      "No puede saber cuándo contestan. Abre Shizuku en ese teléfono y comprueba que está en marcha y que Overseer tiene permiso.",
    role_dialer_not_held:
      "Overseer no es su aplicación de teléfono. Ponla como predeterminada en ese teléfono.",
    role_conflict:
      "Overseer es su aplicación de teléfono, aunque se eligió solo para hacer llamadas. Vuelve a poner la suya como predeterminada.",
    vocalis_headset_disconnected: "No tiene conectados los auriculares del sonido de las llamadas.",
    vocalis_gateway_unhealthy: "No está en marcha el servicio del sonido de sus auriculares.",
    no_viable_audio_path: "La asistente no tiene acceso al sonido de sus llamadas.",
    no_sim: "No tiene ninguna SIM ni eSIM activa.",
    airplane_mode: "Está en modo avión.",
  },
  "it-IT": {
    unreachable:
      "Non riesco a collegarmi al telefono né a riattivarlo da qui. Apri Overseer su quel telefono.",
    companion_mode_off:
      "Le chiamate dell’assistente sono disattivate. Apri Overseer su quel telefono e attivale nelle impostazioni della linea telefonica.",
    call_permission_missing:
      "Overseer non ha il permesso di telefonare. Apri Overseer su quel telefono e autorizza le chiamate.",
    shizuku_not_running:
      "Shizuku è fermo, come dopo ogni riavvio del telefono. Apri Shizuku su quel telefono e avvialo.",
    shizuku_permission_required:
      "Overseer non ha ancora il permesso di usare Shizuku. Apri Overseer su quel telefono e autorizzalo.",
    native_audio_unavailable:
      "L’assistente non ha accesso all’audio delle chiamate. Apri Overseer su quel telefono e controlla le impostazioni della linea telefonica.",
    precise_call_observer_unavailable:
      "Non riesco a capire quando rispondono. Apri Shizuku su quel telefono e controlla che sia in esecuzione e che Overseer abbia il permesso di usarlo.",
    role_dialer_not_held:
      "Overseer non è l’app predefinita per le chiamate. Impostala come predefinita su quel telefono.",
    role_conflict:
      "Overseer è l’app predefinita per le chiamate, anche se l’avevi scelta solo per chiamare. Ripristina l’app predefinita di quel telefono.",
    vocalis_headset_disconnected: "Le cuffie per l’audio delle chiamate non sono collegate.",
    vocalis_gateway_unhealthy: "Il servizio audio delle cuffie non è attivo.",
    no_viable_audio_path: "L’assistente non ha accesso all’audio delle chiamate.",
    no_sim: "Non ci sono SIM o eSIM attive.",
    airplane_mode: "È in modalità aereo.",
  },
} satisfies Record<VoiceLocale, Record<string, string>>;

/** The service knows better whether it is connected, and Android binds the call service on a call. */
const NOT_THE_PHONE = new Set([
  "daemon_disconnected",
  "daemon_stale",
  "enrollment_missing",
  "incall_service_unbound",
]);

/** Without Shizuku these are missing too. */
const FROM_SHIZUKU = new Set(["native_audio_unavailable", "precise_call_observer_unavailable"]);
/** Only the second way for the sound of calls, where the phone's own is missing as well. */
const HEADSET = new Set(["vocalis_headset_disconnected", "vocalis_gateway_unhealthy"]);

const NOTICES = {
  en: {
    lineName: "the phone with your phone line",
    ownName: "your own phone",
    skippedTitle: (phone: string) => `A call was not taken on ${phone}`,
    skipped: (phone: string) =>
      `Somebody rang ${phone}, and your assistant could not take the call.`,
    silentTitle: (phone: string) => `No sound on the call on ${phone}`,
    neverHeard: (phone: string) =>
      `The call on ${phone} was picked up, but your assistant had no sound on it, so they heard nothing. The call may still be open on that phone: speak there or hang up.`,
    soundLost: (phone: string) =>
      `Your assistant lost the sound of the call on ${phone}. The call may still be open on that phone: take it over there or hang up.`,
  },
  "es-ES": {
    lineName: "el teléfono con tu línea",
    ownName: "tu propio teléfono",
    skippedTitle: (phone: string) => `No se contestó una llamada en ${phone}`,
    skipped: (phone: string) => `Alguien llamó a ${phone} y tu asistente no pudo contestar.`,
    silentTitle: (phone: string) => `La llamada en ${phone} no tiene sonido`,
    neverHeard: (phone: string) =>
      `Contestaron la llamada en ${phone}, pero tu asistente no tenía sonido, así que no oyeron nada. Puede que la llamada siga abierta en ese teléfono: habla desde allí o cuelga.`,
    soundLost: (phone: string) =>
      `Tu asistente perdió el sonido de la llamada en ${phone}. Puede que la llamada siga abierta en ese teléfono: sigue tú desde allí o cuelga.`,
  },
  "it-IT": {
    lineName: "il telefono con la tua linea",
    ownName: "il tuo telefono",
    skippedTitle: (phone: string) => `Chiamata persa su ${phone}`,
    skipped: (phone: string) =>
      `Hanno chiamato su ${phone} e la tua assistente non ha potuto rispondere.`,
    silentTitle: (phone: string) => `Chiamata senza audio su ${phone}`,
    neverHeard: (phone: string) =>
      `La chiamata su ${phone} ha avuto risposta, ma la tua assistente era senza audio e dall’altra parte non hanno sentito niente. La linea potrebbe essere ancora aperta. Parla da quel telefono o riaggancia.`,
    soundLost: (phone: string) =>
      `La tua assistente ha perso l’audio della chiamata su ${phone}. La linea potrebbe essere ancora aperta. Continua tu da quel telefono o riaggancia.`,
  },
} satisfies Record<VoiceLocale, unknown>;

/** A phone that can place calls, as the assistant reads it. */
export type CallPhone = {
  /** What to give as `targetDeviceRole` to call from it. */
  targetDeviceRole: Role;
  name?: string;
  whose: string;
  /** Whether calls go out from it if nothing else was asked for. */
  isUsual: boolean;
  /** Of its SIM, as an ISO code. */
  simCountry?: string;
  readiness: "ready" | "asleep" | "not_ready" | "not_known";
  meaning?: string;
  missing?: string[];
  /** When the phone last said how it is. */
  reportedAt?: string;
};

const WHOSE: Record<Role, string> = {
  full_line:
    "The phone with the assistant's phone line. It takes the calls that come in, and stays where the owner set it up.",
  outbound_companion: "The owner's own phone, which they carry. It only places calls.",
};
const MEANING = {
  asleep: "Not connected right now, as between calls. It is woken when a call is placed.",
  not_known: "It has not said whether it is ready. It says so when a call is placed.",
};

export type CallNews = { deviceId: string; callId?: string | null | undefined } & (
  | { soundLost: "from_the_start" | "on_the_way" }
  /** Null if nothing was ever played into the call. */
  | { firstSoundMs: number | null }
);

type Report = { health: PhoneLineDeviceHealth; at: string };

/** The phones that place calls: which there are, and what they last said of themselves. */
export class CallPhones {
  readonly #listeners = new Set<(news: CallNews) => void>();

  constructor(
    private readonly ledger: Ledger,
    private readonly bridge: PhoneLineControlBridge,
    private readonly canWake: (deviceId: string) => boolean,
  ) {
    // It has to outlast a restart, as a phone that sleeps says nothing until it is woken.
    ledger.database.exec(`
      CREATE TABLE IF NOT EXISTS call_phone_health (
        device_id TEXT PRIMARY KEY,
        health TEXT NOT NULL CHECK (json_valid(health)),
        reported_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  /** The phone says how it is. It goes by who sent it, whatever it calls itself. */
  reported(deviceId: string, raw: unknown): void {
    const health = parsed(phoneLineDeviceHealthSchema.safeParse(raw));
    this.ledger.database
      .query(
        `INSERT INTO call_phone_health(device_id, health, reported_at) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET health = excluded.health, reported_at = excluded.reported_at`,
      )
      .run(deviceId, JSON.stringify(health), new Date().toISOString());
  }

  /** Something went wrong on the phone. The owner reads what nobody else can tell them. */
  alerted(deviceId: string, raw: unknown): void {
    const alert = parsed(phoneLineReadinessAlertEventSchema.safeParse(raw));
    const isUnheard = alert.eventType === "companion_native_audio_attach_failed";
    if (isUnheard || alert.eventType === "duplex_manual_fallback")
      this.#tell({
        deviceId,
        callId: alert.callId,
        soundLost: isUnheard ? "from_the_start" : "on_the_way",
      });

    const locale = ownerLanguage(this.ledger);
    const notice = this.#noticeOf(deviceId, alert, locale);
    if (!notice) return;
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    // The phone can say the same of one call more than once.
    const call = `${deviceId}:${alert.eventType}:${alert.callId ?? alert.timestamp}`;
    // The ids alone can be longer than a key may be.
    const key = `call-phone:${createHash("sha256").update(call).digest("hex")}`;
    this.ledger.phoneErrands.reportDeviceHealth({ key, alert: { ...notice, expiresAt } }, locale);
  }

  /** What the phone measured on a call that is over. */
  measured(deviceId: string, raw: unknown): void {
    const metrics = parsed(phoneLineCallLatencyMetricsSchema.safeParse(raw));
    note("phone_call.measured", { ...metrics });
    if (metrics.activeToFirstGreetingMs !== undefined)
      this.#tell({
        deviceId,
        callId: metrics.callId,
        firstSoundMs: metrics.activeToFirstGreetingMs,
      });
  }

  /** Told what a phone says of the sound of its call. */
  onCallNews(listener: (news: CallNews) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #tell(news: CallNews) {
    for (const listener of this.#listeners) listener(news);
  }

  forget(deviceId: string): void {
    this.ledger.database.query("DELETE FROM call_phone_health WHERE device_id = ?").run(deviceId);
  }

  /** For the settings on one of the phones, which are in English throughout. */
  forApp(deviceId: string): PhonesForCalls {
    const { revision, defaultOutboundDeviceRole: usual } = this.ledger.phoneLineSettings();
    return {
      revision,
      usual,
      canCall: canPlaceCalls(this.ledger, deviceId),
      phones: this.#phones().map(([role, id]) => {
        const { readiness, missing = [] } = this.#describe(role, id, usual);
        const isThisPhone = id === deviceId;
        const isReachable = this.#isReachable(id);
        return { role, name: this.nameOf(id), isThisPhone, isReachable, readiness, missing };
      }),
    };
  }

  list(): CallPhone[] {
    const usual = this.bridge.defaultOutboundDeviceRole();
    return this.#phones().map(([role, deviceId]) => this.#describe(role, deviceId, usual));
  }

  /** A phone that the owner removed can still have its role in the settings. */
  #phones() {
    const phones = [
      ["full_line", this.bridge.fullLineDeviceId()],
      ["outbound_companion", this.bridge.outboundCompanionDeviceId()],
    ] as const;
    return phones.flatMap(([role, deviceId]) =>
      deviceId && isPaired(this.ledger, deviceId) ? [[role, deviceId] as const] : [],
    );
  }

  /** The name that the owner gave this phone, or else what it is to them. */
  nameOf(deviceId: string, locale: VoiceLocale = "en"): string {
    const { lineName, ownName } = NOTICES[locale];
    return (
      this.#nameOf(deviceId) ??
      (this.bridge.deviceRole(deviceId) === "outbound_companion" ? ownName : lineName)
    );
  }

  #nameOf(deviceId: string) {
    return this.ledger.androidDevices().find((device) => device.deviceId === deviceId)?.displayName;
  }

  #describe(role: Role, deviceId: string, usual: string): CallPhone {
    const report = this.#reportOf(deviceId);
    const missing = this.missing(deviceId, "en", report);
    const isConnected = this.#isConnected(deviceId);
    const isKnown = report ?? this.bridge.currentCallState(deviceId)?.nativeAudio;
    const readiness = missing.length
      ? "not_ready"
      : !isConnected
        ? "asleep"
        : isKnown
          ? "ready"
          : "not_known";
    const name = this.#nameOf(deviceId);
    return {
      targetDeviceRole: role,
      ...(name && { name }),
      whose: WHOSE[role],
      isUsual: usual === role,
      ...(report?.health.simCountryIso && { simCountry: report.health.simCountryIso }),
      readiness,
      ...((readiness === "asleep" || readiness === "not_known") && { meaning: MEANING[readiness] }),
      ...(missing.length && { missing }),
      ...(report && { reportedAt: report.at }),
    };
  }

  #isConnected(deviceId: string) {
    return this.bridge.snapshot({ kind: "device", deviceId }).connected;
  }

  #isReachable(deviceId: string) {
    return this.#isConnected(deviceId) || this.canWake(deviceId);
  }

  /** What keeps this phone from placing calls, each with what the owner does about it. */
  missing(deviceId: string, locale: VoiceLocale = "en", report = this.#reportOf(deviceId)) {
    const { nativeAudio } = this.bridge.currentCallState(deviceId) ?? {};
    const texts = report
      ? causes(report.health, locale, this.#isConnected(deviceId))
      : nativeAudio?.available === false
        ? [MISSING[locale].native_audio_unavailable]
        : [];
    return this.#isReachable(deviceId) ? texts : [...texts, MISSING[locale].unreachable];
  }

  #reportOf(deviceId: string): Report | undefined {
    const row = this.ledger.database
      .query<{ health: string; at: string }, [string]>(
        "SELECT health, reported_at AS at FROM call_phone_health WHERE device_id = ?",
      )
      .get(deviceId);
    const health = row && phoneLineDeviceHealthSchema.safeParse(JSON.parse(row.health));
    return health?.success ? { health: health.data, at: row!.at } : undefined;
  }

  /** A call that was refused before it went out has its reason in the answer to the command. */
  #noticeOf(
    deviceId: string,
    alert: PhoneLineReadinessAlertEvent,
    locale: VoiceLocale,
  ): { title: string; summary: string } | undefined {
    const text = NOTICES[locale];
    const phone = this.nameOf(deviceId, locale);
    const { eventType } = alert;
    if (eventType === "auto_answer_skipped_not_ready")
      return {
        title: text.skippedTitle(phone),
        summary: [text.skipped(phone), ...causes(alert, locale)].join(" "),
      };
    if (eventType === "companion_native_audio_attach_failed")
      return { title: text.silentTitle(phone), summary: text.neverHeard(phone) };
    if (eventType === "duplex_manual_fallback")
      return { title: text.silentTitle(phone), summary: text.soundLost(phone) };
    return undefined;
  }
}

/** What the phone lacks, by its cause. The app names what follows from that as well. */
function causes(
  { role, actionableAlerts }: Pick<PhoneLineDeviceHealth, "role" | "actionableAlerts">,
  locale: VoiceLocale = "en",
  isConnected = true,
): string[] {
  const texts: Record<string, string> = MISSING[locale];
  if (role === "disabled") return [texts.companion_mode_off!];
  const alerts = actionableAlerts.filter(
    ({ code, severity }) =>
      severity !== "info" &&
      !NOT_THE_PHONE.has(code) &&
      // A phone says this before it goes, and nothing once the owner has landed.
      (isConnected || code !== "airplane_mode"),
  );
  const isShizuku = alerts.some(({ code }) => code.startsWith("shizuku_"));
  const lacksOwnSound = isShizuku || alerts.some(({ code }) => code === "native_audio_unavailable");
  return alerts
    .filter(({ code }) => {
      if (code === "no_viable_audio_path") return alerts.length === 1;
      if (HEADSET.has(code)) return !lacksOwnSound;
      return !isShizuku || !FROM_SHIZUKU.has(code);
    })
    .map(({ code, summary }) => (Object.hasOwn(texts, code) ? texts[code]! : summary));
}

function parsed<T>(
  result: { success: true; data: T } | { success: false; error: { issues: { message: string }[] } },
): T {
  if (result.success) return result.data;
  const why = result.error.issues.map(({ message }) => message).join("; ");
  throw new PhoneLineControlError("invalid_request", why || "Invalid phone report.", 400);
}
