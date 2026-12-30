import { DEFAULT_VOICE_LOCALE, type LocaleCatalog, type VoiceLocale } from "@overseer/protocol";

const isGroup = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function* sameTexts(text: unknown, own: unknown, path: string): Generator<string> {
  if (isGroup(text) && isGroup(own)) {
    for (const [key, value] of Object.entries(text))
      yield* sameTexts(value, own[key], path ? `${path}.${key}` : key);
  } else if (typeof text === "function" ? text === own : Bun.deepEquals(text, own)) yield path;
}

/**
 * The texts that a language has from English as they are, by their keys. A spread of the English
 * catalog compiles, so the types alone do not show them.
 */
export const untranslated = <T>(
  catalog: LocaleCatalog<T>,
): Partial<Record<VoiceLocale, string[]>> =>
  Object.fromEntries(
    Object.entries<T>(catalog)
      .filter(([locale]) => locale !== DEFAULT_VOICE_LOCALE)
      .map(([locale, own]) => [locale, [...sameTexts(catalog[DEFAULT_VOICE_LOCALE], own, "")]]),
  );
