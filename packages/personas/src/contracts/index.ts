import {
  defineLocaleCatalog,
  forLocale,
  type CallLanguage,
  type VoiceLocale,
} from "@overseer/protocol";
import { EN_PERSONA_CONTRACTS, type PersonaContracts } from "./en.ts";
import { ES_ES_PERSONA_CONTRACTS } from "./es-ES.ts";
import { ITALIAN_SPOKEN_CODE_RULE } from "./it-IT.ts";

export type { PersonaContracts } from "./en.ts";

export const PERSONA_CONTRACTS_BY_LOCALE = defineLocaleCatalog<PersonaContracts>({
  en: EN_PERSONA_CONTRACTS,
  "es-ES": ES_ES_PERSONA_CONTRACTS,
});

export function personaContracts(locale?: VoiceLocale | null): PersonaContracts {
  return forLocale(PERSONA_CONTRACTS_BY_LOCALE, locale);
}

/** How she says codes and numbers to someone who is writing them down. */
export function callSpokenCodeRule(language: CallLanguage): string {
  return language === "it-IT"
    ? ITALIAN_SPOKEN_CODE_RULE
    : personaContracts(language).spokenCodeRule;
}
