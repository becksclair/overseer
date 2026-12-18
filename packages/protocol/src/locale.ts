import { z } from "zod";

export const SUPPORTED_VOICE_LOCALES = ["en", "es-ES"] as const;
export type VoiceLocale = (typeof SUPPORTED_VOICE_LOCALES)[number];
export const DEFAULT_VOICE_LOCALE: VoiceLocale = "en";

export const voiceLocaleSchema = z.enum(SUPPORTED_VOICE_LOCALES);

/** Normalizes an optional BCP-47 tag into a supported Overseer voice locale. */
export function resolveVoiceLocale(locale?: string | null): VoiceLocale {
  if (!locale) return DEFAULT_VOICE_LOCALE;
  const normalized = locale.trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "es-es" || normalized === "es") return "es-ES";
  return DEFAULT_VOICE_LOCALE;
}

export type LocaleCatalog<T> = Readonly<Record<VoiceLocale, T>>;

/**
 * Declares a compile-time exhaustive catalog across every supported Overseer voice locale.
 * Adding a key or a new locale causes `tsc` to fail anywhere a locale entry is missing.
 */
export function defineLocaleCatalog<T>(catalog: LocaleCatalog<T>): LocaleCatalog<T> {
  return Object.freeze(catalog);
}

export function forLocale<T>(catalog: LocaleCatalog<T>, locale?: VoiceLocale | null): T {
  return catalog[locale ?? DEFAULT_VOICE_LOCALE] ?? catalog[DEFAULT_VOICE_LOCALE];
}
