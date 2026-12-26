import { expect, test } from "bun:test";
import { createKnownOverseers } from "./known-overseers.ts";

const HOME = "ws://127.0.0.1:8787/v1/control";
const MOVED = "wss://home.example/v1/control";
const CABIN = "wss://cabin.example/v1/control";

function start() {
  const texts = new Map<string, string>();
  return createKnownOverseers({
    getItem: (key) => texts.get(key) ?? null,
    setItem: (key, text) => void texts.set(key, text),
  });
}
const conversation = (...legs: string[]) => {
  const parts = legs.map((sessionId) => ({ sessionId }));
  return { leg: parts[0]!, events: parts };
};

test("the first Overseer is known before it is reached", () => {
  const known = start();
  expect(known.at(HOME)).toBe(HOME);
  expect(known.recognise(HOME, conversation("mac"))).toBe(HOME);
  expect(known.at(HOME)).toBe(HOME);
});

test("an Overseer with a new address is the same one, and another one is not", () => {
  const known = start();
  known.recognise(HOME, conversation("mac", "phone"));
  // Only its conversation can tell who is there.
  expect(known.at(MOVED)).toBeUndefined();
  expect(known.at(CABIN)).toBeUndefined();
  expect(known.recognise(CABIN, conversation("cabin-mac"))).toBe(CABIN);
  expect(known.recognise(MOVED, conversation("mac-with-a-new-voice", "phone"))).toBe(HOME);
  expect([HOME, MOVED, CABIN].map(known.at)).toEqual([HOME, HOME, CABIN]);
});
