/**
 * Simple front-window commands the host can run without a Brain turn. The turn judge names one
 * from what the caller asked for; nothing here reads their words. The idea comes from freefall's
 * instant commands:
 * https://github.com/walidboulanouar/freefall/blob/9f629e4/src/freefall/instant.py (MIT).
 */
export type DesktopPhrase =
  | { kind: "scroll"; direction: "up" | "down"; amount: "step" | "half" | "page" }
  /** The scroll that came right before. */
  | { kind: "again" }
  | { kind: "key"; command: "next_tab" | "previous_tab" | "back" | "forward" | "reload" };

/** Each command the judge may name, with what it means to the caller. */
export const DESKTOP_PHRASES = {
  scroll_down: {
    phrase: { kind: "scroll", direction: "down", amount: "step" },
    description: "Scroll the front window down a little",
  },
  scroll_down_half_page: {
    phrase: { kind: "scroll", direction: "down", amount: "half" },
    description: "Scroll down half a page",
  },
  scroll_down_page: {
    phrase: { kind: "scroll", direction: "down", amount: "page" },
    description: "Scroll down a page",
  },
  scroll_up: {
    phrase: { kind: "scroll", direction: "up", amount: "step" },
    description: "Scroll the front window up a little",
  },
  scroll_up_half_page: {
    phrase: { kind: "scroll", direction: "up", amount: "half" },
    description: "Scroll up half a page",
  },
  scroll_up_page: {
    phrase: { kind: "scroll", direction: "up", amount: "page" },
    description: "Scroll up a page",
  },
  scroll_again: {
    phrase: { kind: "again" },
    description: "Repeat the scroll the caller asked for just before",
  },
  next_tab: {
    phrase: { kind: "key", command: "next_tab" },
    description: "Move to the next tab",
  },
  previous_tab: {
    phrase: { kind: "key", command: "previous_tab" },
    description: "Move to the previous tab",
  },
  back: {
    phrase: { kind: "key", command: "back" },
    description: "Go back a page in the front window",
  },
  forward: {
    phrase: { kind: "key", command: "forward" },
    description: "Go forward a page in the front window",
  },
  reload: {
    phrase: { kind: "key", command: "reload" },
    description: "Reload the page in the front window",
  },
} as const satisfies Record<string, { phrase: DesktopPhrase; description: string }>;

export type DesktopPhraseName = keyof typeof DESKTOP_PHRASES;

export function isDesktopPhraseName(value: string): value is DesktopPhraseName {
  return Object.hasOwn(DESKTOP_PHRASES, value);
}
