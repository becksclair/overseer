export type Appearance = "light" | "dark";
const preferenceKey = "overseer.appearance";

/** Leave Android on its native palette until the owner picks an appearance. */
export function initialAppearance(iPad: boolean): Appearance | undefined {
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // The WebView can disable device storage.
  }
  return iPad ? "dark" : undefined;
}

export function chooseAppearance(next: Appearance) {
  document.documentElement.dataset.appearance = next;
  try {
    localStorage.setItem(preferenceKey, next);
  } catch {
    // The selection still applies to this window.
  }
  document.dispatchEvent(new Event("overseer-appearance-change"));
}
