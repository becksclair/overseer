import { DEFAULT_VOICE_SETTINGS, OWNER_PERSONA_FOR } from "@overseer/protocol";

const preferenceKey = "overseer.persona";

export type LastPersona = { id: string; name?: string };

/** Who to show before the server answers: the last default persona seen on this device. */
export function lastPersona(): LastPersona {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? "null");
    if (
      saved &&
      typeof saved === "object" &&
      "id" in saved &&
      typeof saved.id === "string" &&
      (Object.hasOwn(OWNER_PERSONA_FOR, saved.id) ||
        Object.values(OWNER_PERSONA_FOR).some((owner) => owner?.id === saved.id))
    )
      return (
        OWNER_PERSONA_FOR[saved.id] ?? {
          id: saved.id,
          ...("name" in saved && typeof saved.name === "string" ? { name: saved.name } : {}),
        }
      );
  } catch {
    // Storage can be off, or hold something else.
  }
  return { id: DEFAULT_VOICE_SETTINGS.persona_id };
}

export function rememberPersona(persona: LastPersona) {
  try {
    localStorage.setItem(preferenceKey, JSON.stringify(persona));
  } catch {}
}
