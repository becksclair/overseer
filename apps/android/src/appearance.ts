import type { Appearance } from "@overseer/ui";

const preferenceKey = "overseer.appearance";

/** Rose on black is the default. The page starts there, so a launch never flashes ivory. */
export function initialAppearance(): Appearance {
  try {
    if (localStorage.getItem(preferenceKey) === "light") return "light";
  } catch {
    // The WebView can disable device storage.
  }
  return "dark";
}

export function currentAppearance(): Appearance {
  return document.documentElement.dataset.appearance === "light" ? "light" : "dark";
}

export function chooseAppearance(next: Appearance) {
  document.documentElement.dataset.appearance = next;
  try {
    localStorage.setItem(preferenceKey, next);
  } catch {}
  document.dispatchEvent(new Event("overseer-appearance-change"));
}
