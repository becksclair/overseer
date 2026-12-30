import { defineLocaleCatalog, forLocale, type VoiceLocale } from "./locale.ts";

/** Why no voice can start: the account has no credit, its key is refused, or OpenAI does not answer. */
export const VOICE_TROUBLES = ["credit", "key", "outage"] as const;
export type VoiceTrouble = (typeof VOICE_TROUBLES)[number];

/**
 * The phone's native bridge passes on nothing but the status of a refused call. None of these is one
 * that a proxy answers with while the daemon is away, or that means a removed device.
 */
export const VOICE_TROUBLE_STATUS: Record<VoiceTrouble, number> = {
  credit: 402,
  key: 412,
  outage: 424,
};

export const voiceTroubleOfStatus = (status: number): VoiceTrouble | undefined =>
  VOICE_TROUBLES.find((trouble) => VOICE_TROUBLE_STATUS[trouble] === status);

/** Said when OpenAI refuses a call because the account has no credits left. Apps compare it. */
export const OPENAI_OUT_OF_CREDITS =
  "Calls stopped because your OpenAI account is out of credits. Top it up to call again. You can still type.";

const TEXTS = defineLocaleCatalog<Record<VoiceTrouble, string>>({
  en: {
    credit: OPENAI_OUT_OF_CREDITS,
    key: "Calls do not work because OpenAI refuses the API key. Give Overseer a valid key to call again. You can still type.",
    outage:
      "Calls do not work because OpenAI is not answering. Try again later. You can still type.",
  },
  "es-ES": {
    credit:
      "Las llamadas no funcionan porque tu cuenta de OpenAI se ha quedado sin saldo. Recárgala para volver a llamar. Puedes seguir escribiendo.",
    key: "Las llamadas no funcionan porque OpenAI rechaza la clave de la API. Pon una clave válida en Overseer para volver a llamar. Puedes seguir escribiendo.",
    outage:
      "Las llamadas no funcionan porque OpenAI no responde. Inténtalo más tarde. Puedes seguir escribiendo.",
  },
  "it-IT": {
    credit:
      "Le chiamate sono ferme perché hai esaurito il credito del tuo account OpenAI. Ricaricalo per tornare a chiamare. Puoi continuare a scrivere.",
    key: "Le chiamate sono ferme perché OpenAI rifiuta la chiave API. Inserisci una chiave valida in Overseer per tornare a chiamare. Puoi continuare a scrivere.",
    outage:
      "Le chiamate sono ferme perché OpenAI non risponde. Riprova più tardi. Puoi continuare a scrivere.",
  },
});

/** What an app shows when a call cannot start. */
export const voiceTroubleText = (trouble: VoiceTrouble, locale?: VoiceLocale | null): string =>
  forLocale(TEXTS, locale)[trouble];
