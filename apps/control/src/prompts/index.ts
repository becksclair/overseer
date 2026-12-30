import { IT_CONTROL_PROMPTS } from "./it-IT.ts";
import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import { EN_CONTROL_PROMPTS, type ControlPrompts } from "./en.ts";
import { ES_ES_CONTROL_PROMPTS } from "./es-ES.ts";

export type { ControlPrompts } from "./en.ts";

export const CONTROL_PROMPTS_BY_LOCALE = defineLocaleCatalog<ControlPrompts>({
  en: EN_CONTROL_PROMPTS,
  "es-ES": ES_ES_CONTROL_PROMPTS,
  "it-IT": IT_CONTROL_PROMPTS,
});

export function controlPrompts(locale?: VoiceLocale | null): ControlPrompts {
  return forLocale(CONTROL_PROMPTS_BY_LOCALE, locale);
}
