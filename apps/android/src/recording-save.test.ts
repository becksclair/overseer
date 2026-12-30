import { expect, test } from "bun:test";
import { saveRecording } from "./recording-save.ts";

test("exports an hour of MP3 in bounded, ordered chunks", async () => {
  const source = new Blob([new Uint8Array(28_800_000).fill(91), new Uint8Array([19])]);
  let written = 0;
  let last = false;
  await saveRecording(source, async (part) => {
    if ("cancel" in part) throw new Error();
    expect(part.offset).toBe(written);
    expect(part.data.length).toBeLessThanOrEqual(32768);
    const chunk = atob(part.data);
    written += chunk.length;
    expect(chunk.charCodeAt(chunk.length - 1)).toBe(part.last ? 19 : 91);
    expect(last).toBe(false);
    last = part.last;
  });
  expect(last).toBe(true);
  expect(written).toBe(source.size);
});
test("cancels the same native export when a chunk fails", async () => {
  const ids: string[] = [];
  await expect(
    saveRecording(new Blob(["test"]), async (part) => {
      ids.push(part.id);
      if (!("cancel" in part)) throw new Error("storage full");
    }),
  ).rejects.toThrow("storage full");
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});
