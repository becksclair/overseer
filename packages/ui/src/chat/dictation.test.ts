import { expect, test } from "bun:test";
import { voiceLevels } from "./record-dictation.ts";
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
  const active: boolean[] = [];
  const busy: boolean[] = [];
  const delivered: { text: string; send: boolean }[] = [];
  const control = createDictation({
    activity: (value, holdsUpdate) => {
      active.push(value);
      busy.push(holdsUpdate);
    },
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
  return { control, saved, delivered, active, busy };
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

test("silence is a successful empty transcript, with no retry or queued send", async () => {
  const { control, delivered, saved } = fixture(async () => "  ");
  await control.start();
  await control.finish(true);
  expect(control.state).toBe("silent");
  expect(control.handlesSubmit()).toBe(false);
  expect(saved).toHaveLength(0);
  expect(delivered).toHaveLength(0);
});

test("a failed recording stays available while a separate typed message is sent", async () => {
  let offline = true;
  const { control, delivered, saved, busy } = fixture(async () => {
    if (offline) throw new Error("offline");
    return "Ciao";
  });
  await control.start();
  await control.finish(true);
  expect(control.handlesSubmit()).toBe(false);
  expect(saved).toHaveLength(2);
  expect(busy).toEqual([true, true, true, false]);
  offline = false;
  await control.retry();
  expect(delivered).toEqual([{ text: "Ciao", send: false }]);
  expect(busy.slice(-2)).toEqual([true, false]);
});

test("a mobile interruption releases the screen and explains why capture ended", async () => {
  const { control, delivered, active } = fixture(async () => "Before the interruption");
  await control.start();
  expect(active).toEqual([false, true]);
  await control.interrupt();
  expect(active).toEqual([false, true, false, false]);
  expect(control.state).toBe("stopped");
  expect(delivered).toEqual([{ text: "Before the interruption", send: false }]);
});

test("speech moves only the wave for its own band, silence flattens all three", () => {
  const bins = new Float32Array(512).fill(-Infinity);
  expect(voiceLevels(bins, 50)).toEqual([0, 0, 0]);
  bins[3] = -48;
  expect(voiceLevels(bins, 50)).toEqual([0.5, 0, 0]);
  bins[20] = -28;
  bins[90] = -38;
  expect(voiceLevels(bins, 50)).toEqual([0.5, 1, 0.75]);
});
