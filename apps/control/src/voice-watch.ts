import {
  defineLocaleCatalog,
  forLocale,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  type VoiceLocale,
  type VoiceTrouble,
} from "@overseer/protocol";
import { ownerLanguage } from "./caller-messages.ts";
import type { Ledger } from "./ledger.ts";
import type { OpenAiChecks } from "./openai-checks.ts";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";

const DOWN = "voice-down";
const BACK = "voice-back";

const REASONS = defineLocaleCatalog<Record<VoiceTrouble, string>>({
  en: {
    credit: "The OpenAI account has no credit left.",
    key: "OpenAI refuses the API key.",
    outage: "OpenAI is not answering.",
  },
  "es-ES": {
    credit: "La cuenta de OpenAI se ha quedado sin saldo.",
    key: "OpenAI rechaza la clave de la API.",
    outage: "OpenAI no responde.",
  },
  "it-IT": {
    credit: "Il credito dell’account OpenAI è esaurito.",
    key: "OpenAI rifiuta la chiave API.",
    outage: "OpenAI non risponde.",
  },
});

/** Why she has no voice, in one sentence for the owner. */
export const voiceReason = (trouble: VoiceTrouble, locale?: VoiceLocale | null): string =>
  forLocale(REASONS, locale)[trouble];

const TEXTS = defineLocaleCatalog({
  en: {
    down: {
      title: "Your assistant cannot speak",
      lockScreen: "Your assistant cannot speak.",
      effect:
        "Until that is over, your assistant cannot speak. The phone line does not pick up, so whoever rings hears it ringing or gets your mailbox. No calls go out either. Those planned for later wait.",
      remedy: {
        credit: "Top up the account, and it works again.",
        key: "Give Overseer a valid key, and it works again.",
        outage: "It works again once OpenAI does.",
      },
    },
    back: {
      title: "Your assistant can speak again",
      summary: "The phone line picks up again, and calls that were waiting go out.",
      lockScreen: "Your assistant can speak again.",
    },
  },
  "es-ES": {
    down: {
      title: "Tu asistente no puede hablar",
      lockScreen: "Tu asistente no puede hablar.",
      effect:
        "Hasta que se arregle, tu asistente no puede hablar. La línea de teléfono no contesta, así que quien llame oirá los tonos o le saltará tu buzón. Tampoco hace llamadas. Las que estaban previstas esperan.",
      remedy: {
        credit: "Recarga la cuenta y volverá a funcionar.",
        key: "Pon una clave válida en Overseer y volverá a funcionar.",
        outage: "Volverá a funcionar cuando OpenAI responda.",
      },
    },
    back: {
      title: "Tu asistente vuelve a poder hablar",
      summary: "La línea de teléfono vuelve a contestar y saldrán las llamadas que esperaban.",
      lockScreen: "Tu asistente vuelve a poder hablar.",
    },
  },
  "it-IT": {
    down: {
      title: "La tua assistente non può parlare",
      lockScreen: "La tua assistente non può parlare.",
      effect:
        "Finché il problema persiste la tua assistente non può parlare. La linea non risponde, quindi chi chiama sentirà squillare o finirà in segreteria. Non partono nemmeno le chiamate in uscita. Quelle previste restano in attesa.",
      remedy: {
        credit: "Ricarica l’account e tornerà a funzionare.",
        key: "Inserisci una chiave valida in Overseer e tornerà a funzionare.",
        outage: "Tornerà a funzionare quando OpenAI risponderà.",
      },
    },
    back: {
      title: "La tua assistente può di nuovo parlare",
      summary: "La linea risponde di nuovo e partiranno le chiamate in attesa.",
      lockScreen: "La tua assistente può di nuovo parlare.",
    },
  },
});

/**
 * While no voice can start, the phone line lets calls ring, as if nobody were there. The owner is
 * told once why, and once that it is over.
 */
export class VoiceWatch {
  #ringing: string | undefined;
  #hasAsked = false;
  readonly #stops: ReadonlyArray<() => void>;

  constructor(
    private readonly ledger: Ledger,
    private readonly bridge: PhoneLineControlBridge,
    private readonly checks: OpenAiChecks,
  ) {
    if (checks.trouble) bridge.setPicksUp(false);
    // It can have changed while the daemon was starting, or just before an earlier run ended.
    if (checks.trouble !== checks.told) this.#tell(checks.trouble);
    this.#stops = [
      bridge.onReachChange(() => this.#lookAtLine()),
      checks.onChange((trouble) => {
        bridge.setPicksUp(!trouble);
        this.#tell(trouble);
      }),
      bridge.onCallStateChange(({ state, direction, callId }) => {
        if (state !== "ringing" || direction !== "inbound") this.#ringing = undefined;
        else if (this.checks.trouble && this.#ringing !== (callId ?? "")) {
          this.#ringing = callId ?? "";
          // The app on that phone can have set the saved delay again since.
          bridge.setPicksUp(false);
          // If the voice is back, the phone hears it in time to pick up this very call.
          void checks.recheck();
        }
      }),
    ];
    if (checks.trouble) this.#askOnce();
    else this.#lookAtLine();
  }

  close(): void {
    for (const stop of this.#stops) stop();
  }

  /**
   * The first caller should not be the one to find out that there is no voice. Without a line that
   * picks up there is no such caller, and a daemon that nobody uses for that contacts nobody.
   */
  #lookAtLine() {
    if (this.bridge.fullLineDeviceId() && this.ledger.phoneLineSettings().answerRingDelay > 0)
      this.#askOnce();
  }

  /** Whatever waits for the answer goes on meanwhile. */
  #askOnce() {
    if (this.#hasAsked) return;
    this.#hasAsked = true;
    void this.checks.ask();
  }

  #tell(trouble: VoiceTrouble | undefined) {
    const locale = ownerLanguage(this.ledger);
    const { down, back } = forLocale(TEXTS, locale);
    const inbox = this.ledger.phoneErrands;
    const expiresAt = new Date(Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString();
    for (const key of [DOWN, BACK]) inbox.reportDeviceHealth({ key, alert: null });
    const { title, lockScreen: lockScreenSummary } = trouble ? down : back;
    const summary = trouble
      ? [voiceReason(trouble, locale), down.effect, down.remedy[trouble]].join(" ")
      : back.summary;
    const alert = { title, summary, expiresAt };
    inbox.reportDeviceHealth({ key: trouble ? DOWN : BACK, alert, lockScreenSummary }, locale);
    this.checks.told = trouble;
  }
}
