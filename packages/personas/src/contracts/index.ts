import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import { EN_PERSONA_CONTRACTS, type PersonaContracts } from "./en.ts";
import { ES_ES_PERSONA_CONTRACTS } from "./es-ES.ts";

export type { PersonaContracts } from "./en.ts";

export const PERSONA_CONTRACTS_BY_LOCALE = defineLocaleCatalog<PersonaContracts>({
  en: EN_PERSONA_CONTRACTS,
  "es-ES": ES_ES_PERSONA_CONTRACTS,
});

export function personaContracts(locale?: VoiceLocale | null): PersonaContracts {
  return forLocale(PERSONA_CONTRACTS_BY_LOCALE, locale);
}
