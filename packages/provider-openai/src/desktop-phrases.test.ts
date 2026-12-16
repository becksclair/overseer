import { expect, test } from "bun:test";
import { desktopPhrase, type DesktopPhrase } from "./desktop-phrases.ts";

const scroll = (direction: "up" | "down", amount: "step" | "half" | "page"): DesktopPhrase => ({
  kind: "scroll",
  direction,
  amount,
});
const key = (command: Extract<DesktopPhrase, { kind: "key" }>["command"]): DesktopPhrase => ({
  kind: "key",
  command,
});

/** Every accepted phrase. Adding one to the matcher has to add it here. */
const accepted: [string, DesktopPhrase][] = [
  ...(["up", "down"] as const).flatMap((direction): [string, DesktopPhrase][] => [
    [`scroll ${direction}`, scroll(direction, "step")],
    [`scroll ${direction} a page`, scroll(direction, "page")],
    [`scroll ${direction} one page`, scroll(direction, "page")],
    [`scroll ${direction} by a page`, scroll(direction, "page")],
    [`scroll ${direction} by one page`, scroll(direction, "page")],
    [`scroll ${direction} half a page`, scroll(direction, "half")],
    [`scroll ${direction} by half a page`, scroll(direction, "half")],
  ]),
  ["next tab", key("next_tab")],
  ["previous tab", key("previous_tab")],
  ["back", key("back")],
  ["go back", key("back")],
  ["forward", key("forward")],
  ["go forward", key("forward")],
  ["reload", key("reload")],
  ["reload the page", key("reload")],
  ["again", { kind: "again" }],
];

test.each(accepted)("%j is accepted, however it is addressed", (text, phrase) => {
  const spoken = text[0]!.toUpperCase() + text.slice(1);
  for (const said of [
    text,
    text.toUpperCase(),
    `  ${spoken}.  `,
    `${spoken}!`,
    `Kate, ${text}.`,
    `Please ${text}.`,
    `${spoken}, please.`,
    `${spoken}, Kate.`,
    `Kate, please ${text}.`,
    `${spoken}, please, Kate!`,
    `Kate… ${text} please`,
    text.replaceAll(" ", "\n "),
  ])
    expect(desktopPhrase(said)).toEqual(phrase);
});

test.each([
  "",
  "   ",
  "...",
  "Kate",
  "Please, Kate.",
  // Longer requests still have something to decide.
  "Go back to the inbox",
  "Scroll down and open the second one",
  "Scroll down to the comments",
  "Scroll down a little",
  "Scroll down two pages",
  "Scroll down a page and a half",
  "Scroll down again",
  "Scroll down, scroll down",
  "Scroll",
  "Scroll left",
  "Down",
  "Next",
  "Tab",
  "Next tab over",
  "Open the next tab",
  "Next tab, then reload",
  "Previous",
  "I'm back",
  "Back up",
  "Take it back",
  "Going forward",
  "Reload the app",
  "Don't scroll down",
  "No, back",
  "Say that again",
  "Again and again",
  "Not again",
  // Anything that clicks, types, closes or submits stays out.
  "Undo",
  "Close tab",
  "New tab",
  "Click",
  "Enter",
  "Submit",
  // Only an address or a courtesy is dropped, and only at the ends.
  "Scroll please down",
  "Scroll Kate down",
  "Okay, scroll down",
  "Katie, scroll down",
  "Joe, scroll down",
  "toString",
  "__proto__",
])("%j goes to the Brain", (text) => {
  expect(desktopPhrase(text)).toBeUndefined();
});

test("another assistant answers to their own name", () => {
  expect(desktopPhrase("Nova, scroll down", "Nova")).toEqual(scroll("down", "step"));
  expect(desktopPhrase("Kate, scroll down", "Nova")).toBeUndefined();
});
