export const key = "overseer.chatPreferences";
export type Preference = "copy" | "timestamps" | "thinking";
export type Preferences = Record<Preference, boolean>;

export function read(): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(key, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(key, notify);
  };
}

export function parse(raw: string | null): Preferences {
  let value;
  try {
    value = JSON.parse(raw ?? "{}");
  } catch {
    value = {};
  }
  return {
    copy: value?.copy !== false,
    timestamps: value?.timestamps !== false,
    thinking: value?.thinking !== false,
  };
}

/**
 * The stored choices, for surfaces outside the timeline such as the call stage. Changes fire an
 * `overseer.chatPreferences` event on `window`, and `storage` in other windows.
 */
export function readChatPreferences(): Preferences {
  return parse(read());
}
