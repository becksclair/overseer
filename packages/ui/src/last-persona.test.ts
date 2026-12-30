import { afterEach, expect, test } from "bun:test";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { lastPersona, rememberPersona } from "./last-persona.ts";

const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const store = new Map<string, string>();

function useStorage() {
  store.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
}

afterEach(() => {
  if (real) Object.defineProperty(globalThis, "localStorage", real);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("shows the last persona until the server answers", () => {
  useStorage();
  expect(lastPersona()).toEqual({ id: DEFAULT_VOICE_SETTINGS.persona_id });
  rememberPersona({ id: "marta", name: "Marta" });
  expect(lastPersona()).toEqual({ id: "marta", name: "Marta" });
});

test("falls back when storage holds something else", () => {
  useStorage();
  for (const value of [
    '{"id":"base","name":"Overseer"}',
    '{"id":"missing"}',
    "{",
    "null",
    '"sky"',
    '{"id":4}',
  ]) {
    store.set("overseer.persona", value);
    expect(lastPersona()).toEqual({ id: DEFAULT_VOICE_SETTINGS.persona_id });
  }
});

test("a public persona saved on the device gives way to the owner's own in its language", () => {
  useStorage();
  rememberPersona({ id: "marta-public", name: "Marta (Public)" });
  expect(lastPersona()).toEqual({ id: "marta", name: "Marta" });
  rememberPersona({ id: "kate-public", name: "Kate (Public)" });
  expect(lastPersona()).toEqual({ id: "sky", name: "Kate" });
});
