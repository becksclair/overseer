import { expect, test } from "bun:test";
import type { VoiceLocale } from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageReader, ReadingState } from "./read-aloud.ts";
import { ReadingPill } from "./reading-pill.tsx";

const message = { rowId: "one", sessionId: "chat", text: "See you at eight." };
const translator = { id: "renata", name: "Renata", language: "it-IT" } as const;
const words = (state: ReadingState, language?: VoiceLocale) => {
  const reader = { read: () => state, subscribe: () => () => {}, language: () => language };
  const html = renderToStaticMarkup(<ReadingPill reader={reader as unknown as MessageReader} />);
  return /role="status">(.*?)<\/span>/u.exec(html)![1];
};

test("says in which language a message is read, and by whom", () => {
  const playing = { message, phase: "playing", leftOut: false } as const;
  expect(words(playing)).toBe("Reading aloud");
  const translated = { ...playing, message: { ...message, translator } };
  expect(words(translated)).toBe("Reading in Italian<small>Renata</small>");
  expect(words(translated, "es-ES")).toBe("Leyendo en italiano<small>Renata</small>");
  expect(words({ ...translated, leftOut: true })).toBe(
    "Reading in Italian<small>Renata · Some of it is only shown</small>",
  );
  const problem = "Could not translate this message.";
  expect(words({ ...translated, phase: "failed", problem })).toBe(problem);
});
