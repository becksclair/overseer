import { expect, test } from "bun:test";
import { createDictation, insertDictation, type Piece } from "./dictation.ts";

test("dictation inserts at the caret without swallowing typed text or punctuation", () => {
  expect(insertDictation("Meet Ana!", 5, "  con Giulia  ")).toEqual({
    text: "Meet con Giulia Ana!",
    caret: 15,
  });
  expect(insertDictation("¿?", 1, "Cuándo")).toEqual({ text: "¿Cuándo?", caret: 7 });
  expect(insertDictation("Ciao", 4, "Marco")).toEqual({ text: "Ciao Marco", caret: 10 });
});

function fixture(transcribe: (audio: Blob) => Promise<string>) {
  const saved: Piece[] = [];
  const delivered: { text: string; send: boolean }[] = [];
  const control = createDictation({
    record: async (append) => {
      append({ file: 0, data: new Blob(["first"]), seconds: 1 });
      return async () => {
        append({ file: 0, data: new Blob(["last"]), seconds: 1 });
      };
    },
    save: (piece) => {
      saved.push(piece);
    },
    clear: () => {
      saved.length = 0;
    },
    transcribe,
    deliver: (text, send) => delivered.push({ text, send }),
    changed: () => {},
  });
  return { control, saved, delivered };
}
test("Send waits for the last audio and submits the completed message once", async () => {
  const { control, delivered, saved } = fixture(async (audio) => audio.text());
  await control.start();
  await Promise.all([control.finish(true), control.finish(true)]);
  expect(delivered).toEqual([{ text: "firstlast", send: true }]);
  expect(saved).toHaveLength(0);
});
test("retry keeps the entire interrupted recording through a failed upload and a reload", async () => {
  const { control, saved, delivered } = fixture(async () => {
    throw new Error("offline");
  });
  await control.start();
  await control.finish(false);
  expect(control.state).toBe("failed");
  expect(saved).toHaveLength(2);
  expect(delivered).toEqual([]);
  const restored = fixture(async (audio) => audio.text());
  restored.control.restore(saved);
  await restored.control.retry();
  expect(restored.delivered).toEqual([{ text: "firstlast", send: false }]);
});
test("cancel while transcribing discards the audio and ignores a late reply", async () => {
  const answer = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const { control, saved, delivered } = fixture(() => {
    started.resolve();
    return answer.promise;
  });
  await control.start();
  const finished = control.finish(true);
  await started.promise;
  expect(saved).toHaveLength(2);
  control.cancel();
  answer.resolve("late");
  await finished;
  expect(delivered).toEqual([]);
  expect(saved).toHaveLength(0);
});
